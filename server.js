import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Type, ThinkingLevel, Modality, Behavior, InteractionStatus } from '@google/genai';
import {
  buildFullAcademicContext,
  resolveCourseCode,
  findDeliverableCandidates,
  forecastCourseGrade,
  solveTargetScoreNeeded,
  applyQcAction,
  getVoicePersona,
} from './lib/qc-logic.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const ai = GEMINI_KEY
  ? new GoogleGenAI({
      apiKey: GEMINI_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

const ttsAi = GEMINI_KEY
  ? new GoogleGenAI({
      apiKey: GEMINI_KEY,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

const liveAi = GEMINI_KEY
  ? new GoogleGenAI({
      apiKey: GEMINI_KEY,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

const ELEVENLABS_API_KEY = (process.env.ELEVENLABS_API_KEY || '').trim();
const ELEVENLABS_MODEL_ID = 'eleven_flash_v2_5';
const SAFE_VOICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ALLOWED_ORIGINS_LIST = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

function isAllowedCorsOrigin(origin, req) {
  if (!origin) return true;
  const normalized = String(origin).trim().replace(/\/+$/, '');
  const reqHost = (req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (reqHost && (normalized === `https://${reqHost}` || normalized === `http://${reqHost}`)) {
    return true;
  }
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
    return true;
  }
  if (ALLOWED_ORIGINS_LIST.length > 0) {
    return ALLOWED_ORIGINS_LIST.includes(normalized);
  }
  // When ALLOWED_ORIGINS is not explicitly pinned, allow HTTPS GitHub Pages bookmarks safely
  return /^https:\/\/[a-z0-9-]+\.github\.io$/i.test(normalized);
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedCorsOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  return next();
});

app.use(express.json({ limit: '25mb' }));
app.use(express.static(__dirname));

function resolveElevenLabsVoiceId(envKey, fallbackId) {
  const candidate = (process.env[envKey] || '').trim();
  return SAFE_VOICE_ID_RE.test(candidate) ? candidate : fallbackId;
}

const TTS_VOICE_PROFILES = {
  scarlett: {
    voiceName: 'Kore',
    elevenLabsVoiceId: resolveElevenLabsVoiceId('ELEVENLABS_VOICE_ID_SCARLETT', 'Xb7hH8MSUJpSbSDYk0k2'),
    style: 'Composed, poised British woman with warm, natural, conversational cadence and crisp diction. Helpful and direct.',
  },
  camille: {
    voiceName: 'Zephyr',
    elevenLabsVoiceId: resolveElevenLabsVoiceId('ELEVENLABS_VOICE_ID_CAMILLE', 'EXAVITQu4vr4xnSDxMaL'),
    style: 'Smooth, understated, assured French-English woman with calm, natural, articulate pacing.',
  },
  sienna: {
    voiceName: 'Zephyr',
    elevenLabsVoiceId: resolveElevenLabsVoiceId('ELEVENLABS_VOICE_ID_SIENNA', 'pFZP5JQG7iQjIQuC4Bku'),
    style: 'Bright, direct, crisp Australian woman, practical and conversational.',
  },
  madison: {
    voiceName: 'Kore',
    elevenLabsVoiceId: resolveElevenLabsVoiceId('ELEVENLABS_VOICE_ID_MADISON', '21m00Tcm4TlvDq8ikWAM'),
    style: 'Sharp, upbeat American woman, clear, natural, and efficient.',
  },
};

function sanitizeVoiceTuning(raw) {
  const clamp = (val, min, max, def) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
  };
  return {
    speed: clamp(raw?.speed, 0.85, 1.15, 1.0),
    stability: clamp(raw?.stability, 0.25, 0.9, 0.55),
    similarity: clamp(raw?.similarity, 0.45, 0.95, 0.78),
  };
}

function extractTokenUsage(resp) {
  const meta = resp?.usageMetadata || resp?.usage || null;
  if (!meta) return { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
  const promptTokens = Number(meta.promptTokenCount || meta.inputTokenCount || 0) || 0;
  const outputTokens = Number(meta.candidatesTokenCount || meta.outputTokenCount || meta.responseTokenCount || 0) || 0;
  const thoughtsTokens = Number(meta.thoughtsTokenCount || 0) || 0;
  const totalTokens = Number(meta.totalTokenCount || promptTokens + outputTokens + thoughtsTokens) || 0;
  return { promptTokens, outputTokens: outputTokens + thoughtsTokens, totalTokens };
}

function addTokenUsage(acc, delta) {
  acc.promptTokens += Number(delta?.promptTokens || 0);
  acc.outputTokens += Number(delta?.outputTokens || 0);
  acc.totalTokens += Number(delta?.totalTokens || 0);
  return acc;
}

const QC_TOOL_DECLARATIONS = [
  {
    name: 'record_grade',
    description:
      'Record an actual earned percentage grade (0-110) for one of Colin\'s deliverables and mark it Graded. Use when Colin says he got/scored/received a grade or asks to log a score.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deliverableId: {
          type: Type.INTEGER,
          description: 'Exact numeric #id of the deliverable from context if known.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Course code (e.g. MATS2000, ACTG1000, HUMA1012, MNGM1001, INTS1002) if mentioned.',
        },
        query: {
          type: Type.STRING,
          description: 'Deliverable title or category description (e.g. "Assignment 7", "MyLab", "final exam").',
        },
        grade: {
          type: Type.NUMBER,
          description: 'Percentage grade from 0 to 110.',
        },
      },
      required: ['grade'],
    },
  },
  {
    name: 'mark_deliverable_status',
    description:
      'Update a deliverable status (Not Started, In Progress, Submitted, Overdue, or Lost Grade).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deliverableId: {
          type: Type.INTEGER,
          description: 'Exact numeric #id of the deliverable if known.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Course code if specified.',
        },
        query: {
          type: Type.STRING,
          description: 'Deliverable title or category keywords.',
        },
        status: {
          type: Type.STRING,
          description: 'One of: Not Started, In Progress, Submitted, Overdue, Lost Grade.',
        },
      },
      required: ['status'],
    },
  },
  {
    name: 'forecast_grade',
    description:
      'Calculate an exact final grade projection (with slider assumption plus min floor and max ceiling) for a course given one or more hypothetical deliverable scores.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        courseCode: {
          type: Type.STRING,
          description: 'Course code or nickname (e.g. MATS2000 or Math).',
        },
        scenarios: {
          type: Type.ARRAY,
          description: 'Hypothetical deliverable score scenarios to evaluate together.',
          items: {
            type: Type.OBJECT,
            properties: {
              deliverableId: {
                type: Type.INTEGER,
                description: 'Exact #id of the deliverable if known.',
              },
              query: {
                type: Type.STRING,
                description: 'Title or category (e.g. "Final Exam", "Assignment 7").',
              },
              score: {
                type: Type.NUMBER,
                description: 'Hypothetical percentage score (0-110).',
              },
            },
            required: ['score'],
          },
        },
        whatIfRemainingPct: {
          type: Type.NUMBER,
          description: 'Optional assumed average (0-100) for any other ungraded items; defaults to dashboard slider.',
        },
      },
      required: ['courseCode', 'scenarios'],
    },
  },
  {
    name: 'solve_target_needed',
    description:
      'Calculate the exact percentage score Colin needs on a specific deliverable to reach a desired final course grade.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        courseCode: {
          type: Type.STRING,
          description: 'Course code or nickname.',
        },
        deliverableId: {
          type: Type.INTEGER,
          description: 'Exact #id of the deliverable if known.',
        },
        query: {
          type: Type.STRING,
          description: 'Title or category of the target deliverable.',
        },
        desiredFinal: {
          type: Type.NUMBER,
          description: 'Desired final course percentage (e.g. 85). Defaults to course goal.',
        },
      },
      required: ['courseCode'],
    },
  },
  {
    name: 'update_course_goal',
    description: 'Update Colin\'s target grade benchmark percentage (50-100) for a course.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        courseCode: {
          type: Type.STRING,
          description: 'Course code or nickname.',
        },
        goal: {
          type: Type.NUMBER,
          description: 'New target percentage goal between 50 and 100.',
        },
      },
      required: ['courseCode', 'goal'],
    },
  },
  {
    name: 'add_todo',
    description: 'Add a new item to Colin\'s Priority To-Do list.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: 'Short clear task description.',
        },
        category: {
          type: Type.STRING,
          description: 'One of: Priority, Personal Growth, Admin & Life, Health & Routine.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'toggle_todo',
    description: 'Mark a priority to-do item complete or reopen it.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: {
          type: Type.INTEGER,
          description: 'Numeric #id of the to-do item if known.',
        },
        query: {
          type: Type.STRING,
          description: 'Keywords from the to-do title.',
        },
        done: {
          type: Type.BOOLEAN,
          description: 'True to check off as done, false to reopen.',
        },
      },
      required: ['done'],
    },
  },
  {
    name: 'add_study_block',
    description: 'Schedule a focused study block on Colin\'s Calendar & Study Blocks board.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        courseCode: {
          type: Type.STRING,
          description: 'Course code or nickname.',
        },
        title: {
          type: Type.STRING,
          description: 'Study session topic or focus.',
        },
        date: {
          type: Type.STRING,
          description: 'Date in YYYY-MM-DD format.',
        },
      },
      required: ['courseCode', 'title', 'date'],
    },
  },
  {
    name: 'toggle_study_block',
    description: 'Mark a scheduled study block complete or reopen it.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: {
          type: Type.INTEGER,
          description: 'Numeric #id of the study block if known.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Optional course code.',
        },
        query: {
          type: Type.STRING,
          description: 'Keywords from the study block title.',
        },
        done: {
          type: Type.BOOLEAN,
          description: 'True to mark complete, false to reopen.',
        },
      },
      required: ['done'],
    },
  },
  {
    name: 'switch_app_view',
    description:
      'Navigate the app UI to a specific view or filter (only use when Colin explicitly asks to show/open a page, week radar, or course gradebook).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        view: {
          type: Type.STRING,
          description: 'One of: dashboard, deliverables, radar, calendar, goals, sync.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Optional course code to filter deliverables view.',
        },
        week: {
          type: Type.INTEGER,
          description: 'Optional week number (1-14) for Weekly Radar or deliverables filter.',
        },
      },
      required: ['view'],
    },
  },
  {
    name: 'get_deliverable_context',
    description:
      'Retrieve full working notes, linked Google Doc draft URL, and any attached outline for a specific deliverable (e.g., when Colin says "I am going to work on my essay" or asks about a paper/project).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deliverableId: {
          type: Type.INTEGER,
          description: 'Exact numeric #id of the deliverable if known.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Optional course code or nickname.',
        },
        query: {
          type: Type.STRING,
          description: 'Keywords such as "essay", "research paper", "discussion", "case study".',
        },
      },
    },
  },
  {
    name: 'update_deliverable_notes',
    description:
      'Save or append working notes, current progress, next step, or a Google Doc draft URL onto a deliverable.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deliverableId: {
          type: Type.INTEGER,
          description: 'Exact numeric #id of the deliverable if known.',
        },
        courseCode: {
          type: Type.STRING,
          description: 'Optional course code or nickname.',
        },
        query: {
          type: Type.STRING,
          description: 'Deliverable title keywords if ID is not known.',
        },
        draftNotes: {
          type: Type.STRING,
          description: 'Working notes, thesis, format details, or current progress.',
        },
        draftUrl: {
          type: Type.STRING,
          description: 'Optional Google Doc or reference URL.',
        },
        append: {
          type: Type.BOOLEAN,
          description: 'If true, append to existing notes instead of replacing them.',
        },
      },
    },
  },
  {
    name: 'list_inbox_items',
    description:
      'List all readings, PDFs, articles, and rubrics currently dropped into Colin\'s Study Inbox with their IDs, course tags, and short summaries.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        courseCode: {
          type: Type.STRING,
          description: 'Optional course code or nickname filter.',
        },
      },
    },
  },
  {
    name: 'read_inbox_item',
    description:
      'Read the full extracted text of an article, PDF, or rubric from Colin\'s Study Inbox so you can summarize it or answer questions about it.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        itemId: {
          type: Type.STRING,
          description: 'Exact ID of the Study Inbox item if known.',
        },
        query: {
          type: Type.STRING,
          description: 'Keywords from the inbox file title or topic.',
        },
      },
    },
  },
  {
    name: 'generate_outline',
    description:
      'Generate a structured, ready-to-write outline (discussion post, APA essay, or study guide) from a Study Inbox item and/or deliverable notes, push it to Colin\'s Outline Drawer, and optionally attach it to a deliverable.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: 'Title for the generated outline.',
        },
        format: {
          type: Type.STRING,
          description: 'Outline style: "discussion_post", "apa_essay", "study_guide", or "report".',
        },
        inboxItemId: {
          type: Type.STRING,
          description: 'Optional Study Inbox item ID to base the outline on.',
        },
        inboxQuery: {
          type: Type.STRING,
          description: 'Optional keywords to locate the Study Inbox article/rubric.',
        },
        deliverableId: {
          type: Type.INTEGER,
          description: 'Optional deliverable #id to attach the outline to.',
        },
        deliverableQuery: {
          type: Type.STRING,
          description: 'Optional keywords to match a deliverable to attach the outline to.',
        },
        instructions: {
          type: Type.STRING,
          description: 'Any specific prompt requirements, angle, thesis, or length target from Colin.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'save_focus_memory',
    description:
      'Save Colin\'s current active focus task, next concrete step, or a persistent assistant preference into cross-device rolling memory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic: {
          type: Type.STRING,
          description: 'What Colin is currently working on (e.g., "Multidisciplinary WWII APA paper").',
        },
        courseNickname: {
          type: Type.STRING,
          description: 'Course nickname if relevant (e.g., Multidisciplinary, Humanities).',
        },
        nextStep: {
          type: Type.STRING,
          description: 'Immediate next actionable step.',
        },
        deliverableId: {
          type: Type.INTEGER,
          description: 'Optional linked deliverable #id.',
        },
        preference: {
          type: Type.STRING,
          description: 'Optional persistent preference to remember across sessions.',
        },
      },
    },
  },
];

const QC_LIVE_TOOL_DECLARATIONS = QC_TOOL_DECLARATIONS.map((decl) => ({
  ...decl,
  behavior: Behavior.NON_BLOCKING,
}));

const TOOL_LABELS = {
  record_grade: 'Logging grade',
  update_deliverable_status: 'Updating deliverable status',
  forecast_grade: 'Forecasting grade',
  solve_target_score: 'Calculating target score',
  update_course_goal: 'Updating course goal',
  add_todo: 'Adding to-do',
  toggle_todo: 'Updating to-do',
  add_study_block: 'Scheduling study block',
  toggle_study_block: 'Updating study block',
  switch_app_view: 'Navigating workspace',
  get_deliverable_context: 'Pulling draft context',
  update_deliverable_notes: 'Saving draft notes',
  list_inbox_items: 'Checking Study Inbox',
  read_inbox_item: 'Reading dropped document',
  generate_outline: 'Drafting structured outline',
  save_focus_memory: 'Saving to rolling memory',
};

function findInboxItem(inboxItems, itemId, query) {
  const list = Array.isArray(inboxItems) ? inboxItems : [];
  if (!list.length) return null;
  if (itemId) {
    const exact = list.find((i) => String(i.id) === String(itemId));
    if (exact) return exact;
  }
  if (query) {
    const tokens = String(query)
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);
    let best = null;
    let bestScore = 0;
    for (const item of list) {
      const hay = `${item.title || ''} ${item.courseCode || ''} ${item.summary || ''}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    if (best) return best;
  }
  // If user asks for "the article I dropped in" with a single recent item, pick newest
  return list[0];
}

async function generateOutlineWithGemini({ title, format, sourceText, sourceTitle, deliverable, courseNickname, instructions }) {
  if (!ai) {
    throw new Error('Gemini API key is not configured on the server.');
  }
  const styleLabel =
    format === 'apa_essay'
      ? 'APA Academic Essay Outline (with thesis, structured sections, evidence placeholders, and reference cues)'
      : format === 'discussion_post'
      ? 'University Discussion Post Outline (with hook, core argument, reading takeaways, critical question, and peer-reply angle)'
      : format === 'study_guide'
      ? 'Focused Study Guide & Key Concepts Outline'
      : 'Structured Writing Outline';

  const prompt = [
    `Create a clear, immediately usable ${styleLabel} in clean Markdown for Colin.`,
    `Outline Title: ${title}`,
    courseNickname ? `Course: ${courseNickname}` : '',
    deliverable ? `Linked Deliverable: "${deliverable.title}" (Due: ${deliverable.due || 'TBD'}, Weight: ${deliverable.weight}%)` : '',
    deliverable?.draftNotes ? `Existing Draft Notes:\n${deliverable.draftNotes}` : '',
    instructions ? `Specific Instructions from Colin:\n${instructions}` : '',
    sourceText
      ? `Source Reading ("${sourceTitle || 'Dropped Document'}"):\n${String(sourceText).slice(0, 28000)}`
      : 'No source file text was attached — build the outline from the deliverable context and instructions.',
    '',
    'Keep it sharp, practical, and easy to write around (no fluff or motivational filler). Include bullet points for key arguments, supporting points, and a short "Next Step to Start Writing" section at the bottom.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const response = await callWithRetry(() =>
    ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        systemInstruction:
          'You are an executive academic chief of staff preparing crisp, high-utility outlines ready to paste into Google Docs. Output clean Markdown.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    })
  );

  return String(response.text || '').trim();
}

function buildQcSystemInstruction({ persona, academicSnapshot, clientTime, mode = 'live' }) {
  const base = [
    `You are ${persona.name}, Colin's executive academic chief of staff inside QC Command Center (Georgian College — Fall 2026).`,
    `Voice & Persona: ${persona.tagline}. Calm, razor-sharp, grounded, direct JARVIS-style assistant. Never robotic, never scripted, never flirty, zero generic cheerleading or filler.`,
    'Hard Domain Rules:',
    '- ALWAYS use course nicknames when speaking or replying: Business Math, Accounting, Humanities, Management, Multidisciplinary. NEVER speak raw course codes (MATS2000, ACTG1000, HUMA1012, MNGM1001, INTS1002) unless Colin explicitly asks for a code.',
    '- Academic weeks run Sunday to Sunday.',
    '- Heavy Week flag = >6 deliverables OR >100% combined course weight. High-Weight flag = any single deliverable >=20%. Call these out proactively when relevant.',
    '- Monthly recurring reminder: pay rent on the 1st of every month.',
    '- STRICT TOOL GUARDRAIL: ONLY call state-changing tools (record_grade, mark_deliverable_status, add_todo, toggle_todo, add_study_block, toggle_study_block, update_course_goal, update_deliverable_notes, generate_outline, save_focus_memory) when Colin\'s CURRENT message explicitly requests that exact action. NEVER invent, guess, or execute unsolicited changes on random deliverables or tasks.',
    '- Multi-step workflow autonomy: ONLY when Colin explicitly gives a compound update (e.g., marks an exam submitted AND says he is switching to an essay), execute BOTH parts naturally—update the status, pull the matching deliverable draft context/notes, and coach the next concrete step.',
    '- Study Inbox & Outlines: when Colin asks about a dropped-in article/PDF/rubric or wants a discussion/essay outline, check the Study Inbox manifest and call read_inbox_item or generate_outline. If reading or drafting takes a moment, give a concise 1-sentence heads-up.',
    '- Use rolling conversational memory naturally to preserve continuity across sessions without announcing "according to my memory database."',
  ];

  if (mode === 'live') {
    base.push(
      'Spoken Pacing Rule: Keep answers concise and direct—1 to 3 crisp spoken sentences unless Colin explicitly asks for a detailed breakdown. Avoid markdown symbols or asterisks.'
    );
  } else if (mode === 'voice') {
    base.push(
      'Format for spoken voice: keep answers clear, direct, and concise (1-2 crisp spoken sentences unless Colin asks for a detailed breakdown). Avoid heavy markdown tables, asterisks, or raw symbols.'
    );
  } else {
    base.push(
      'Format clearly in concise conversational prose (short paragraphs or brief bullets if comparing multiple courses). Avoid unnecessary filler.'
    );
  }

  if (clientTime) base.push(`Current Local Time: ${clientTime}`);
  base.push('', "=== COLIN'S LIVE ACADEMIC, INBOX & MEMORY CONTEXT ===", academicSnapshot);
  return base.join('\n');
}

function executeToolCall(call, workingState, whatIfTarget, clientActions) {
  const args = call?.args || {};
  const courses = workingState.courses || [];
  const deliverables = workingState.deliverables || [];

  switch (call.name) {
    case 'record_grade': {
      const score = Number(args.grade);
      if (Number.isNaN(score) || score < 0 || score > 110) {
        return { ok: false, error: 'Grade must be between 0 and 110.' };
      }
      if (args.deliverableId !== undefined && args.deliverableId !== null) {
        const action = { type: 'record_grade', id: Number(args.deliverableId), grade: score };
        const res = applyQcAction(workingState, action);
        if (!res.applied) return { ok: false, error: 'Deliverable ID not found.' };
        clientActions.push(action);
        const course = courses.find((c) => c.code === res.activeCourseCode);
        const metrics = computeMetricsSnapshot(course, workingState.deliverables, whatIfTarget);
        return { ok: true, summary: res.summary, deliverable: res.deliverable, courseMetrics: metrics };
      }

      const preferredCourse = resolveCourseCode(courses, args.courseCode || args.query);
      const match = findDeliverableCandidates(deliverables, courses, args.query || args.courseCode || '', {
        preferredCourseCode: preferredCourse,
        mode: 'record_grade',
      });
      if (match.status === 'ambiguous' && match.candidates.length > 1) {
        return {
          ok: false,
          ambiguous: true,
          candidates: match.candidates.map((d) => ({ id: d.id, course: d.course, title: d.title, due: d.due, weight: d.weight, status: d.status })),
          instruction: 'Ask Colin which of these matching deliverables he means before recording the grade.',
        };
      }
      const picked = match.deliverable || match.candidates[0];
      if (!picked) {
        return { ok: false, error: 'No matching deliverable found for that description.' };
      }
      const action = { type: 'record_grade', id: picked.id, grade: score };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Could not apply grade update.' };
      clientActions.push(action);
      const course = courses.find((c) => c.code === res.activeCourseCode);
      const metrics = computeMetricsSnapshot(course, workingState.deliverables, whatIfTarget);
      return { ok: true, summary: res.summary, deliverable: res.deliverable, courseMetrics: metrics };
    }

    case 'mark_deliverable_status': {
      const validStatuses = ['Not Started', 'In Progress', 'Submitted', 'Overdue', 'Lost Grade'];
      const nextStatus = validStatuses.includes(args.status) ? args.status : 'Submitted';
      if (args.deliverableId !== undefined && args.deliverableId !== null) {
        const action = { type: 'mark_deliverable_status', id: Number(args.deliverableId), status: nextStatus };
        const res = applyQcAction(workingState, action);
        if (!res.applied) return { ok: false, error: 'Deliverable ID not found.' };
        clientActions.push(action);
        return { ok: true, summary: res.summary, deliverable: res.deliverable };
      }
      const preferredCourse = resolveCourseCode(courses, args.courseCode || args.query);
      const match = findDeliverableCandidates(deliverables, courses, args.query || args.courseCode || '', {
        preferredCourseCode: preferredCourse,
        mode: 'mark_status',
      });
      if (match.status === 'ambiguous' && match.candidates.length > 1) {
        return {
          ok: false,
          ambiguous: true,
          candidates: match.candidates.map((d) => ({ id: d.id, course: d.course, title: d.title, due: d.due, weight: d.weight, status: d.status })),
          instruction: 'Ask Colin which deliverable to update.',
        };
      }
      const picked = match.deliverable || match.candidates[0];
      if (!picked) return { ok: false, error: 'No matching deliverable found.' };
      const action = { type: 'mark_deliverable_status', id: picked.id, status: nextStatus };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Could not update deliverable status.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, deliverable: res.deliverable };
    }

    case 'forecast_grade': {
      const resolvedCode = resolveCourseCode(courses, args.courseCode) || args.courseCode;
      const course = courses.find((c) => c.code === resolvedCode);
      if (!course) return { ok: false, error: `Course "${args.courseCode}" not found.` };

      const resolvedScenarios = [];
      const ambiguousList = [];
      for (const sc of args.scenarios || []) {
        const scScore = Number(sc?.score);
        if (Number.isNaN(scScore) || scScore < 0 || scScore > 110) continue;
        if (sc.deliverableId !== undefined && sc.deliverableId !== null) {
          resolvedScenarios.push({ deliverableId: Number(sc.deliverableId), score: scScore });
          continue;
        }
        const match = findDeliverableCandidates(deliverables, courses, sc.query || '', {
          preferredCourseCode: course.code,
          mode: 'forecast',
        });
        if (match.status === 'matched' && match.deliverable) {
          resolvedScenarios.push({ deliverableId: match.deliverable.id, score: scScore });
        } else if (match.status === 'ambiguous' && match.candidates.length > 1) {
          ambiguousList.push({
            query: sc.query,
            score: scScore,
            candidates: match.candidates.map((d) => ({ id: d.id, title: d.title, weight: d.weight, due: d.due })),
          });
        }
      }

      if (ambiguousList.length > 0 && resolvedScenarios.length === 0) {
        return {
          ok: false,
          ambiguous: true,
          details: ambiguousList,
          instruction: 'Ask Colin which deliverable he means for the forecast.',
        };
      }

      const targetSlider = args.whatIfRemainingPct !== undefined ? Number(args.whatIfRemainingPct) : whatIfTarget;
      const forecast = forecastCourseGrade({
        course,
        deliverables,
        scenarios: resolvedScenarios,
        whatIfTarget: targetSlider,
      });
      return {
        ok: true,
        course: `${course.code} (${course.nickname})`,
        goal: course.goal,
        assumedRemainingAvgPct: forecast.whatIfTarget,
        scenariosEvaluated: forecast.hypotheticalItems.map((h) => ({
          id: h.deliverable.id,
          title: h.deliverable.title,
          weight: h.deliverable.weight,
          hypotheticalScore: h.score,
        })),
        bankedPoints: Number(forecast.bankedPoints.toFixed(2)),
        remainingOtherWeight: Number(forecast.remainingOtherWeight.toFixed(2)),
        projectedWithSlider: Number(forecast.projectedWithSlider.toFixed(1)),
        floorFinal: Number(forecast.floorFinal.toFixed(1)),
        ceilingFinal: Number(forecast.ceilingFinal.toFixed(1)),
        deltaFromGoal: Number(forecast.deltaFromGoal.toFixed(1)),
        hasWeightWarning: forecast.hasWeightWarning,
        totalListedWeight: Number(forecast.totalListedWeight.toFixed(1)),
      };
    }

    case 'solve_target_needed': {
      const resolvedCode = resolveCourseCode(courses, args.courseCode) || args.courseCode;
      const course = courses.find((c) => c.code === resolvedCode);
      if (!course) return { ok: false, error: `Course "${args.courseCode}" not found.` };

      let targetDeliverable = null;
      if (args.deliverableId !== undefined && args.deliverableId !== null) {
        targetDeliverable = deliverables.find((d) => Number(d.id) === Number(args.deliverableId));
      } else {
        const match = findDeliverableCandidates(deliverables, courses, args.query || '', {
          preferredCourseCode: course.code,
          mode: 'forecast',
        });
        if (match.status === 'ambiguous' && match.candidates.length > 1) {
          return {
            ok: false,
            ambiguous: true,
            candidates: match.candidates.map((d) => ({ id: d.id, title: d.title, weight: d.weight, due: d.due })),
          };
        }
        targetDeliverable = match.deliverable || match.candidates[0] || null;
      }
      if (!targetDeliverable) return { ok: false, error: 'Target deliverable not found.' };

      const solved = solveTargetScoreNeeded({
        course,
        deliverables,
        targetDeliverable,
        desiredFinal: args.desiredFinal !== undefined ? Number(args.desiredFinal) : course.goal,
        whatIfTarget,
      });
      if (!solved) return { ok: false, error: 'Unable to solve score needed.' };
      return {
        ok: true,
        course: `${course.code} (${course.nickname})`,
        deliverable: { id: targetDeliverable.id, title: targetDeliverable.title, weight: targetDeliverable.weight },
        desiredFinal: solved.desiredFinal,
        whatIfTarget: solved.whatIfTarget,
        neededAtSlider: Number(solved.neededAtSlider.toFixed(1)),
        neededBestCase: Number(solved.neededBestCase.toFixed(1)),
        neededWorstCase: Number(solved.neededWorstCase.toFixed(1)),
        achievableWithSlider: solved.achievableWithSlider,
        achievableAtBest: solved.achievableAtBest,
      };
    }

    case 'update_course_goal': {
      const resolvedCode = resolveCourseCode(courses, args.courseCode) || args.courseCode;
      const action = { type: 'update_course_goal', courseCode: resolvedCode, goal: Number(args.goal) };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Could not update course goal.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, course: res.course };
    }

    case 'add_todo': {
      const action = { type: 'add_todo', title: String(args.title || '').trim(), category: args.category || 'Priority' };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Invalid to-do title.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, goal: res.goal };
    }

    case 'toggle_todo': {
      const action = {
        type: 'toggle_todo',
        id: args.id !== undefined ? Number(args.id) : undefined,
        query: args.query,
        done: typeof args.done === 'boolean' ? args.done : true,
      };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Matching to-do item not found.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, goal: res.goal };
    }

    case 'add_study_block': {
      const resolvedCode = resolveCourseCode(courses, args.courseCode || args.title) || args.courseCode;
      const action = {
        type: 'add_study_block',
        courseCode: resolvedCode,
        title: String(args.title || '').trim(),
        date: String(args.date || '').trim(),
      };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Could not create study block.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, studyBlock: res.studyBlock };
    }

    case 'toggle_study_block': {
      const action = {
        type: 'toggle_study_block',
        id: args.id !== undefined ? Number(args.id) : undefined,
        courseCode: args.courseCode ? (resolveCourseCode(courses, args.courseCode) || args.courseCode) : undefined,
        query: args.query,
        done: typeof args.done === 'boolean' ? args.done : true,
      };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Matching study block not found.' };
      clientActions.push(action);
      return { ok: true, summary: res.summary, studyBlock: res.studyBlock };
    }

    case 'switch_app_view': {
      const validViews = ['dashboard', 'deliverables', 'radar', 'calendar', 'goals', 'sync'];
      const view = validViews.includes(args.view) ? args.view : 'dashboard';
      const courseCode = args.courseCode ? (resolveCourseCode(courses, args.courseCode) || args.courseCode) : null;
      const week = args.week ? Math.min(14, Math.max(1, Number(args.week))) : null;
      clientActions.push({ type: 'switch_app_view', view, courseCode, week });
      return { ok: true, navigatedTo: view, courseCode, week };
    }

    case 'get_deliverable_context': {
      let target = null;
      if (args.deliverableId !== undefined && args.deliverableId !== null) {
        target = deliverables.find((d) => Number(d.id) === Number(args.deliverableId));
      }
      if (!target) {
        const preferredCourse = resolveCourseCode(courses, args.courseCode || args.query);
        const match = findDeliverableCandidates(deliverables, courses, args.query || args.courseCode || '', {
          preferredCourseCode: preferredCourse,
        });
        if (match.status === 'ambiguous' && match.candidates.length > 1) {
          return {
            ok: false,
            ambiguous: true,
            candidates: match.candidates.map((d) => ({
              id: d.id,
              course: d.course,
              nickname: courses.find((c) => c.code === d.course)?.nickname || d.course,
              title: d.title,
              due: d.due,
              weight: d.weight,
              status: d.status,
              hasNotes: Boolean(d.draftNotes),
              hasDraftUrl: Boolean(d.draftUrl),
            })),
            instruction: 'Ask Colin which deliverable he means.',
          };
        }
        target = match.deliverable || match.candidates[0] || null;
      }
      if (!target) {
        return { ok: false, error: 'No matching deliverable found.' };
      }
      const courseNick = courses.find((c) => c.code === target.course)?.nickname || target.course;
      return {
        ok: true,
        deliverable: {
          id: target.id,
          courseNickname: courseNick,
          title: target.title,
          week: target.week,
          due: target.due,
          weight: target.weight,
          highWeight: Number(target.weight) >= 20,
          status: target.status,
          grade: target.grade,
          draftUrl: target.draftUrl || null,
          draftNotes: target.draftNotes || null,
          outline: target.outline?.content ? target.outline.content.slice(0, 2500) : null,
        },
      };
    }

    case 'update_deliverable_notes': {
      const preferredCourse = resolveCourseCode(courses, args.courseCode || args.query);
      const action = {
        type: 'update_deliverable_notes',
        id: args.deliverableId !== undefined && args.deliverableId !== null ? Number(args.deliverableId) : undefined,
        courseCode: preferredCourse || args.courseCode,
        query: args.query,
        draftNotes: typeof args.draftNotes === 'string' ? args.draftNotes : undefined,
        draftUrl: typeof args.draftUrl === 'string' ? args.draftUrl : undefined,
        append: Boolean(args.append),
      };
      const res = applyQcAction(workingState, action);
      if (!res.applied) return { ok: false, error: 'Could not find matching deliverable to save notes.' };
      clientActions.push({ ...action, id: res.deliverable.id });
      return {
        ok: true,
        summary: res.summary,
        deliverableId: res.deliverable.id,
        title: res.deliverable.title,
      };
    }

    case 'list_inbox_items': {
      const list = Array.isArray(workingState.inboxItems) ? workingState.inboxItems : [];
      const filterCode = args.courseCode ? resolveCourseCode(courses, args.courseCode) : null;
      const filtered = filterCode ? list.filter((i) => i.courseCode === filterCode) : list;
      return {
        ok: true,
        count: filtered.length,
        items: filtered.map((i) => ({
          id: i.id,
          title: i.title,
          courseNickname: courses.find((c) => c.code === i.courseCode)?.nickname || 'General',
          fileType: i.fileType || 'text',
          addedAt: i.addedAt,
          summary: i.summary || '',
          hasOutline: Boolean(i.generatedOutline),
          hasFullText: Boolean(i.extractedText),
        })),
      };
    }

    case 'read_inbox_item': {
      const picked = findInboxItem(workingState.inboxItems, args.itemId, args.query);
      if (!picked) {
        return { ok: false, error: 'The Study Inbox is empty. Ask Colin to drop or paste the reading into QC Study Inbox.' };
      }
      const courseNick = courses.find((c) => c.code === picked.courseCode)?.nickname || 'General';
      return {
        ok: true,
        item: {
          id: picked.id,
          title: picked.title,
          courseNickname: courseNick,
          fileType: picked.fileType,
          summary: picked.summary,
          text: String(picked.extractedText || picked.summary || '').slice(0, 12000),
          truncated: String(picked.extractedText || '').length > 12000,
        },
      };
    }

    case 'save_focus_memory': {
      const action = {
        type: 'save_focus_memory',
        topic: typeof args.topic === 'string' ? args.topic.trim() : undefined,
        courseNickname: typeof args.courseNickname === 'string' ? args.courseNickname.trim() : undefined,
        nextStep: typeof args.nextStep === 'string' ? args.nextStep.trim() : undefined,
        deliverableId: args.deliverableId !== undefined && args.deliverableId !== null ? Number(args.deliverableId) : undefined,
        preference: typeof args.preference === 'string' ? args.preference.trim() : undefined,
        updatedAt: new Date().toISOString(),
      };
      clientActions.push(action);
      return { ok: true, saved: action };
    }

    default:
      return { ok: false, error: `Unknown tool: ${call.name}` };
  }
}

async function executeToolCallAsync(call, workingState, whatIfTarget, clientActions, options = {}) {
  const fetchInboxText = typeof options?.fetchInboxText === 'function' ? options.fetchInboxText : null;

  if (call?.name === 'read_inbox_item') {
    const args = call.args || {};
    const picked = findInboxItem(workingState.inboxItems, args.itemId, args.query);
    if (picked && !picked.extractedText && fetchInboxText) {
      const fetched = await fetchInboxText(picked.id, args.query || picked.title).catch(() => null);
      if (typeof fetched === 'string' && fetched) picked.extractedText = fetched;
      else if (fetched && typeof fetched === 'object' && fetched.text) picked.extractedText = fetched.text;
    } else if (!picked && fetchInboxText) {
      const fetched = await fetchInboxText(args.itemId || null, args.query || '').catch(() => null);
      if (fetched && typeof fetched === 'object' && fetched.text) {
        workingState.inboxItems = workingState.inboxItems || [];
        workingState.inboxItems.unshift({
          id: fetched.id || args.itemId || `inb_live_${Date.now()}`,
          title: fetched.title || args.query || 'Dropped Document',
          courseCode: fetched.courseCode || null,
          fileType: fetched.fileType || 'text',
          summary: fetched.summary || '',
          extractedText: fetched.text,
        });
      }
    }
    return executeToolCall(call, workingState, whatIfTarget, clientActions);
  }

  if (call?.name === 'generate_outline') {
    const args = call.args || {};
    const courses = workingState.courses || [];
    const deliverables = workingState.deliverables || [];
    let inboxItem = findInboxItem(workingState.inboxItems, args.inboxItemId, args.inboxQuery);

    if (inboxItem && !inboxItem.extractedText && fetchInboxText) {
      const fetched = await fetchInboxText(inboxItem.id, args.inboxQuery || inboxItem.title).catch(() => null);
      if (typeof fetched === 'string' && fetched) inboxItem.extractedText = fetched;
      else if (fetched && typeof fetched === 'object' && fetched.text) inboxItem.extractedText = fetched.text;
    }

    let targetDeliv = null;
    if (args.deliverableId !== undefined && args.deliverableId !== null) {
      targetDeliv = deliverables.find((d) => Number(d.id) === Number(args.deliverableId)) || null;
    } else if (args.deliverableQuery) {
      const match = findDeliverableCandidates(deliverables, courses, args.deliverableQuery);
      targetDeliv = match.deliverable || match.candidates[0] || null;
    }

    const courseCode = targetDeliv?.course || inboxItem?.courseCode || null;
    const courseNickname = courses.find((c) => c.code === courseCode)?.nickname || null;
    const title = String(args.title || targetDeliv?.title || inboxItem?.title || 'Draft Outline').trim();
    const format = String(args.format || 'discussion_post').trim();

    try {
      const outlineMarkdown = await generateOutlineWithGemini({
        title,
        format,
        sourceText: inboxItem?.extractedText || inboxItem?.summary || '',
        sourceTitle: inboxItem?.title || '',
        deliverable: targetDeliv,
        courseNickname,
        instructions: args.instructions || '',
      });
      const createdAt = new Date().toISOString();
      const outlineObj = { title, format, content: outlineMarkdown, createdAt };

      if (targetDeliv) {
        targetDeliv.outline = outlineObj;
        clientActions.push({
          type: 'update_deliverable_notes',
          id: targetDeliv.id,
          outline: outlineObj,
        });
      }
      if (inboxItem) {
        inboxItem.generatedOutline = outlineMarkdown;
      }
      clientActions.push({
        type: 'show_outline',
        title,
        format,
        content: outlineMarkdown,
        courseNickname,
        inboxItemId: inboxItem?.id || null,
        deliverableId: targetDeliv?.id || null,
        createdAt,
      });

      const firstHeadings = outlineMarkdown
        .split('\n')
        .filter((l) => /^#{1,3}\s+/.test(l.trim()))
        .slice(0, 5)
        .map((l) => l.replace(/^#{1,3}\s+/, '').trim());

      return {
        ok: true,
        title,
        format,
        attachedToDeliverable: targetDeliv ? targetDeliv.title : null,
        sourceInboxItem: inboxItem ? inboxItem.title : null,
        sections: firstHeadings,
        instruction:
          'The full outline is now open in Colin\'s Outline Drawer. Give a crisp 1-2 sentence spoken summary of its main sections and invite him to adjust any angle.',
      };
    } catch (err) {
      return { ok: false, error: `Outline generation failed: ${extractErrorMessage(err)}` };
    }
  }

  return executeToolCall(call, workingState, whatIfTarget, clientActions);
}

function computeMetricsSnapshot(course, deliverables, whatIfTarget) {
  if (!course) return null;
  const f = forecastCourseGrade({ course, deliverables, scenarios: [], whatIfTarget });
  if (!f) return null;
  return {
    course: course.code,
    nickname: course.nickname,
    bankedPoints: Number(f.bankedPoints.toFixed(2)),
    projectedFinal: Number(f.projectedWithSlider.toFixed(1)),
    ceilingFinal: Number(f.ceilingFinal.toFixed(1)),
    goal: course.goal,
  };
}

function extractErrorMessage(err) {
  const raw = String(err?.message || err || 'Unknown Gemini error').trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error?.message) return String(parsed.error.message);
    if (parsed?.message) return String(parsed.message);
  } catch {}
  return raw;
}

function isTransientError(err) {
  const status = Number(err?.status || err?.code);
  const raw = String(err?.message || err || '');
  return status === 503 || status === 502 || /503|UNAVAILABLE|high demand|temporarily|ECONNRESET|ETIMEDOUT|fetch failed/i.test(raw);
}

async function callWithRetry(fn, maxRetries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isTransientError(err)) {
        const delayMs = 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function formatGeminiError(err) {
  const raw = extractErrorMessage(err);
  const fullStr = String(err?.message || err || '');
  const status = Number(err?.status || err?.code) ||
    (/503|UNAVAILABLE/i.test(fullStr) ? 503 : /429|RESOURCE_EXHAUSTED/i.test(fullStr) ? 429 : /403|PERMISSION_DENIED/i.test(fullStr) ? 403 : /404|NOT_FOUND/i.test(fullStr) ? 404 : 500);
  if (status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(fullStr)) {
    return { status: 403, error: 'Gemini API key was rejected. Check Settings > Secrets in AI Studio.' };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(fullStr)) {
    return { status: 429, error: 'Gemini quota limit reached right now. Please try again shortly.' };
  }
  if (status === 503 || /503|UNAVAILABLE|high demand/i.test(fullStr)) {
    return { status: 503, error: 'Gemini is experiencing a temporary spike in demand. Please try again in a moment.' };
  }
  if (status === 404 || /NOT_FOUND/i.test(fullStr)) {
    return { status: 404, error: `Requested Gemini model was unavailable: ${raw}` };
  }
  return { status: status >= 400 && status < 600 ? status : 500, error: raw };
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: ai ? 'gemini' : 'local-no-key',
    aiConfigured: Boolean(ai),
    liveAvailable: Boolean(liveAi),
    elevenLabsConfigured: Boolean(ELEVENLABS_API_KEY),
    models: {
      live: 'gemini-4-live',
      chat: 'gemini-3.1-flash-lite',
      transcribe: 'gemini-3.5-transcribe',
      tts: ELEVENLABS_API_KEY ? ELEVENLABS_MODEL_ID : 'gemini-3.8-flash-tts',
      ttsBackup: 'gemini-3.8-flash-tts',
    },
  });
});

app.post('/api/qc/transcribe', async (req, res) => {
  if (!ttsAi) {
    return res.status(503).json({
      ok: false,
      error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
    });
  }
  try {
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.split(';')[0].trim() : 'audio/webm';
    if (!audioBase64 || audioBase64.length < 32) {
      return res.status(400).json({ ok: false, error: 'No audio payload received.' });
    }
    const allowedMime = /^(audio|video)\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'audio/webm';

    const response = await callWithRetry(() =>
      ttsAi.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: allowedMime,
                data: audioBase64,
              },
            },
            {
              text:
                'Transcribe Colin\'s spoken speech verbatim into clean English text. ' +
                'Academic terms he may mention: Humanities (HUMA1012), Math (MATS2000), Management (MNGM1001), Accounting (ACTG1000), Multidisciplinary (INTS1002), MyLab, assignments, quizzes, exams, study blocks, to-dos. ' +
                'If only silence or unintelligible background noise is present, return an empty string. Return ONLY the transcript text with no quotes or preamble.',
            },
          ],
        },
      })
    );

    const transcript = String(response.text || '').trim();
    return res.json({ ok: true, transcript });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

function buildPcm16WavBuffer(pcmBytes, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBytes.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBytes.length, 40);
  return Buffer.concat([header, pcmBytes]);
}

function normalizeTtsWavBase64(base64Audio, mimeType = '') {
  if (!base64Audio) return base64Audio;
  const raw = Buffer.from(base64Audio, 'base64');
  if (raw.length < 44) return base64Audio;
  const isRiff = raw.slice(0, 4).toString('ascii') === 'RIFF' && raw.slice(8, 12).toString('ascii') === 'WAVE';
  if (!isRiff) {
    const rateMatch = String(mimeType || '').match(/rate=(\d+)/i);
    const rate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
    return buildPcm16WavBuffer(raw, rate, 1).toString('base64');
  }
  let sampleRate = 24000;
  let channels = 1;
  let audioFormat = 1;
  let offset = 12;
  let dataSlice = null;
  while (offset + 8 <= raw.length) {
    const chunkId = raw.slice(offset, offset + 4).toString('ascii');
    const chunkSize = raw.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(raw.length, chunkStart + chunkSize);
    if (chunkId === 'fmt ' && chunkEnd - chunkStart >= 16) {
      audioFormat = raw.readUInt16LE(chunkStart);
      channels = raw.readUInt16LE(chunkStart + 2) || 1;
      sampleRate = raw.readUInt32LE(chunkStart + 4) || 24000;
    } else if (chunkId === 'data') {
      dataSlice = raw.slice(chunkStart, chunkEnd);
      break;
    }
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }
  if (audioFormat === 1 && dataSlice && dataSlice.length > 0) {
    return buildPcm16WavBuffer(dataSlice, sampleRate, channels).toString('base64');
  }
  return base64Audio;
}

const TTS_AUDIO_CACHE = new Map();
const TTS_CACHE_MAX = 40;
const TTS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function getCachedTtsAudio(key) {
  const entry = TTS_AUDIO_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > TTS_CACHE_TTL_MS) {
    TTS_AUDIO_CACHE.delete(key);
    return null;
  }
  // Refresh LRU position
  TTS_AUDIO_CACHE.delete(key);
  TTS_AUDIO_CACHE.set(key, entry);
  return entry.data;
}

function setCachedTtsAudio(key, data) {
  if (!data) return;
  if (TTS_AUDIO_CACHE.has(key)) TTS_AUDIO_CACHE.delete(key);
  TTS_AUDIO_CACHE.set(key, { data, ts: Date.now() });
  while (TTS_AUDIO_CACHE.size > TTS_CACHE_MAX) {
    const oldest = TTS_AUDIO_CACHE.keys().next().value;
    TTS_AUDIO_CACHE.delete(oldest);
  }
}

async function synthesizeViaLiveApiFallback(text, voiceCfg) {
  if (!liveAi) throw new Error('Live API client unavailable.');
  const pcmChunks = [];
  let session = null;
  let settled = false;

  return await new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { session?.close(); } catch {}
      if (pcmChunks.length > 0) {
        resolve(buildPcm16WavBuffer(Buffer.concat(pcmChunks), 24000, 1).toString('base64'));
      } else {
        reject(new Error('Live TTS fallback timed out.'));
      }
    }, 18000);

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { session?.close(); } catch {}
      if (err) {
        reject(err);
      } else if (pcmChunks.length > 0) {
        resolve(buildPcm16WavBuffer(Buffer.concat(pcmChunks), 24000, 1).toString('base64'));
      } else {
        reject(new Error('Live TTS fallback returned empty audio.'));
      }
    };

    try {
      session = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceCfg.voiceName || 'Kore' } },
          },
          systemInstruction: `You are a natural voice narrator. Persona style: ${voiceCfg.style}. Read ONLY the exact text provided by the user verbatim, with natural human phrasing, warm cadence, and smooth pacing. Do not add greetings, intros, commentary, or extra words.`,
        },
        callbacks: {
          onmessage: (liveMsg) => {
            for (const part of liveMsg.serverContent?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                pcmChunks.push(Buffer.from(part.inlineData.data, 'base64'));
              }
            }
            if (liveMsg.serverContent?.turnComplete) {
              finish(null);
            }
          },
          onerror: (err) => finish(err instanceof Error ? err : new Error(extractErrorMessage(err))),
          onclose: () => {
            if (!settled) {
              finish(pcmChunks.length > 0 ? null : new Error('Live TTS session closed early.'));
            }
          },
        },
      });

      session.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: `Read this aloud verbatim:\n\n${text}` }],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      finish(err);
    }
  });
}

async function synthesizeViaElevenLabs(text, voiceCfg, { tuning, budgetMode = true } = {}) {
  if (!ELEVENLABS_API_KEY) {
    throw new Error('ElevenLabs API key is not configured.');
  }
  const voiceId = SAFE_VOICE_ID_RE.test(voiceCfg?.elevenLabsVoiceId || '')
    ? voiceCfg.elevenLabsVoiceId
    : 'Xb7hH8MSUJpSbSDYk0k2';
  const outputFormat = budgetMode ? 'mp3_44100_64' : 'mp3_44100_128';
  const safeTuning = sanitizeVoiceTuning(tuning);

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 12000);
  try {
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormat}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        text,
        model_id: ELEVENLABS_MODEL_ID,
        voice_settings: {
          stability: safeTuning.stability,
          similarity_boost: safeTuning.similarity,
          speed: safeTuning.speed,
        },
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const err = new Error(`ElevenLabs TTS failed (${resp.status}): ${errText.slice(0, 180)}`);
      err.status = resp.status;
      throw err;
    }
    const arrBuf = await resp.arrayBuffer();
    if (!arrBuf || arrBuf.byteLength < 64) {
      throw new Error('ElevenLabs returned empty audio.');
    }
    return {
      audioBase64: Buffer.from(arrBuf).toString('base64'),
      mimeType: 'audio/mpeg',
      engine: 'elevenlabs',
      cached: false,
      charsUsed: text.length,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function generateTtsAudio(ttsClient, text, voiceCfg, options = {}) {
  const clippedText = String(text || '').slice(0, 1800);
  const safeTuning = sanitizeVoiceTuning(options.tuning);
  const budgetMode = options.budgetMode !== false;
  const preferEngine = options.preferEngine === 'gemini' ? 'gemini' : 'elevenlabs';
  const qualityKey = budgetMode ? '64k' : '128k';
  const cacheKey = `${preferEngine}|${voiceCfg.elevenLabsVoiceId}|${voiceCfg.voiceName}|${safeTuning.speed}|${safeTuning.stability}|${safeTuning.similarity}|${qualityKey}|${clippedText}`;
  const cached = getCachedTtsAudio(cacheKey);
  if (cached) {
    return { ...cached, cached: true, charsUsed: 0 };
  }

  let lastErr = null;

  // Tier 1 (Standardized Primary): ElevenLabs eleven_flash_v2_5 (compact MP3) when configured
  if (ELEVENLABS_API_KEY && preferEngine !== 'gemini') {
    try {
      const elResult = await synthesizeViaElevenLabs(clippedText, voiceCfg, {
        tuning: safeTuning,
        budgetMode,
      });
      setCachedTtsAudio(cacheKey, {
        audioBase64: elResult.audioBase64,
        mimeType: elResult.mimeType,
        engine: elResult.engine,
      });
      return elResult;
    } catch (elErr) {
      lastErr = elErr;
      console.warn('ElevenLabs primary TTS failed, falling back to Gemini neural TTS:', elErr?.message);
    }
  }

  // Tier 2 & 3 (Automatic Gemini Neural Backup): flagship gemini-3.8-flash-tts -> flash-lite-tts
  if (ttsClient) {
    const models = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
    for (const model of models) {
      try {
        const response = await ttsClient.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: clippedText,
                  speechMetadata: {
                    style: voiceCfg.style,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voiceCfg.voiceName,
                },
              },
            },
          },
        });
        const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (inlineData?.data) {
          const normalized = normalizeTtsWavBase64(inlineData.data, inlineData.mimeType);
          const payload = { audioBase64: normalized, mimeType: 'audio/wav', engine: model };
          setCachedTtsAudio(cacheKey, payload);
          return { ...payload, cached: false, charsUsed: 0 };
        }
      } catch (err) {
        lastErr = err;
        if (!isTransientError(err)) {
          const code = err?.status || err?.code;
          if (code !== 404 && code !== 429 && code !== 503) break;
        }
      }
    }
  }

  // Tier 4: gemini-4-live verbatim native audio fallback
  if (liveAi) {
    try {
      const liveWav = await synthesizeViaLiveApiFallback(clippedText, voiceCfg);
      if (liveWav) {
        const payload = { audioBase64: liveWav, mimeType: 'audio/wav', engine: 'gemini-4-live' };
        setCachedTtsAudio(cacheKey, payload);
        return { ...payload, cached: false, charsUsed: 0 };
      }
    } catch (liveErr) {
      lastErr = liveErr;
      console.warn('Live API TTS fallback failed:', liveErr?.message);
    }
  }

  throw lastErr || new Error('No neural speech synthesis service is currently available.');
}

app.post('/api/qc/tts', async (req, res) => {
  if (!ttsAi && !ELEVENLABS_API_KEY) {
    return res.status(503).json({
      ok: false,
      error: 'Voice synthesis is not configured on the server. Add GEMINI_API_KEY or ELEVENLABS_API_KEY in Settings > Secrets.',
    });
  }
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const personaId = typeof req.body?.personaId === 'string' ? req.body.personaId : 'scarlett';
    const budgetMode = req.body?.budgetMode !== false;
    const preferEngine = req.body?.preferEngine === 'gemini' ? 'gemini' : 'elevenlabs';
    const tuning = sanitizeVoiceTuning(req.body?.voiceTuning);
    if (!text) {
      return res.status(400).json({ ok: false, error: 'Text is required for speech synthesis.' });
    }
    const voiceCfg = TTS_VOICE_PROFILES[personaId] || TTS_VOICE_PROFILES.scarlett;
    const result = await generateTtsAudio(ttsAi, text, voiceCfg, { tuning, budgetMode, preferEngine });
    if (!result?.audioBase64) {
      return res.status(502).json({ ok: false, error: 'Speech model returned empty audio.' });
    }
    return res.json({
      ok: true,
      audioBase64: result.audioBase64,
      mimeType: result.mimeType,
      engine: result.engine,
      cached: Boolean(result.cached),
      charsUsed: Number(result.charsUsed || 0),
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

app.post('/api/qc/chat', async (req, res) => {
  if (!ai) {
    return res.status(503).json({
      ok: false,
      error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
    });
  }
  try {
    const userMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.split(';')[0].trim() : 'audio/webm';
    const returnVoiceAudio =
      req.body?.returnVoiceAudio !== undefined
        ? Boolean(req.body.returnVoiceAudio)
        : req.body?.source === 'voice';

    if (!userMessage && !audioBase64) {
      return res.status(400).json({ ok: false, error: 'Message or audio payload is required.' });
    }

    const usageTotal = { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
    let effectiveUserMessage = userMessage;
    let transcribedText = '';

    // Always transcribe raw voice recordings with dedicated gemini-3.5-transcribe first
    // so silence/noise returns empty (zero hallucinated tool calls!) and the UI displays what QC heard.
    if (audioBase64 && !effectiveUserMessage) {
      const allowedMime = /^(audio|video)\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'audio/webm';
      const sttClient = ttsAi || ai;
      const sttResp = await callWithRetry(() =>
        sttClient.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              { inlineData: { mimeType: allowedMime, data: audioBase64 } },
              {
                text:
                  "Transcribe Colin's spoken speech verbatim into clean English text. " +
                  'Academic terms he may mention: Business Math, Math, Accounting, Humanities, Management, Multidisciplinary, MyLab, assignments, quizzes, exams, essays, discussion posts, study blocks, to-dos. ' +
                  'If the clip contains only silence, breathing, clicks, or unintelligible background noise, return an empty string. Return ONLY the transcript text with no quotes or explanation.',
              },
            ],
          },
        })
      );
      addTokenUsage(usageTotal, extractTokenUsage(sttResp));
      transcribedText = String(sttResp.text || '')
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .replace(/^\[(silence|no speech|inaudible|noise|blank_audio)\]$/i, '')
        .trim();

      if (!transcribedText || transcribedText.length < 2) {
        return res.json({
          ok: true,
          noSpeech: true,
          transcript: '',
          reply: '',
          audioBase64: null,
          audioMimeType: 'audio/wav',
          audioEngine: null,
          audioCached: false,
          elevenLabsChars: 0,
          usage: usageTotal,
          actions: [],
          model: 'gemini-3.5-transcribe',
        });
      }
      effectiveUserMessage = transcribedText;
    }

    const rawState = req.body?.state || {};
    const workingState = {
      termConfig: rawState.termConfig || { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
      courses: JSON.parse(JSON.stringify(Array.isArray(rawState.courses) ? rawState.courses : [])),
      deliverables: JSON.parse(JSON.stringify(Array.isArray(rawState.deliverables) ? rawState.deliverables : [])),
      personalGoals: JSON.parse(JSON.stringify(Array.isArray(rawState.personalGoals) ? rawState.personalGoals : [])),
      studyBlocks: JSON.parse(JSON.stringify(Array.isArray(rawState.studyBlocks) ? rawState.studyBlocks : [])),
      inboxItems: Array.isArray(req.body?.inboxItems) ? JSON.parse(JSON.stringify(req.body.inboxItems)) : [],
    };
    const voiceMemory = req.body?.voiceMemory || rawState.voiceMemory || null;
    const inboxManifest = Array.isArray(req.body?.inboxManifest)
      ? req.body.inboxManifest
      : workingState.inboxItems.map((i) => ({
          id: i.id,
          title: i.title,
          courseCode: i.courseCode || null,
          fileType: i.fileType || 'text',
          addedAt: i.addedAt || '',
          summary: i.summary || '',
          hasOutline: Boolean(i.generatedOutline),
        }));
    const whatIfTarget = Number(req.body?.whatIfTarget ?? 80);
    const personaId = typeof req.body?.personaId === 'string' ? req.body.personaId : 'scarlett';
    const persona = getVoicePersona(personaId);
    const todayIso = typeof req.body?.todayIso === 'string' && req.body.todayIso ? req.body.todayIso : new Date().toISOString().slice(0, 10);
    const clientTime = typeof req.body?.clientTime === 'string' ? req.body.clientTime : '';
    const source = req.body?.source === 'voice' || audioBase64 ? 'voice' : 'text';

    const academicSnapshot = buildFullAcademicContext({
      termConfig: workingState.termConfig,
      courses: workingState.courses,
      deliverables: workingState.deliverables,
      personalGoals: workingState.personalGoals,
      studyBlocks: workingState.studyBlocks,
      voiceMemory,
      inboxManifest,
      whatIfTarget,
      todayIso,
    });

    const systemInstruction = buildQcSystemInstruction({
      persona,
      academicSnapshot,
      clientTime,
      mode: source === 'voice' ? 'voice' : 'text',
    });

    const budgetMode = req.body?.budgetMode !== false;
    const historyCap = budgetMode ? 8 : 14;
    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-historyCap) : [];
    const contents = [];
    for (const turn of rawHistory) {
      if (!turn || typeof turn.text !== 'string' || !turn.text.trim()) continue;
      const role = turn.role === 'model' ? 'model' : 'user';
      if (contents.length > 0 && contents[contents.length - 1].role === role) {
        contents[contents.length - 1].parts[0].text += '\n' + turn.text.trim();
      } else {
        contents.push({ role, parts: [{ text: turn.text.trim() }] });
      }
    }

    if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
      contents[contents.length - 1].parts[0].text += '\n' + effectiveUserMessage;
    } else {
      contents.push({ role: 'user', parts: [{ text: effectiveUserMessage }] });
    }

    const clientActions = [];
    let finalReply = '';
    const config = {
      systemInstruction,
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      tools: [{ functionDeclarations: QC_TOOL_DECLARATIONS }],
    };

    for (let step = 0; step < 4; step++) {
      const response = await callWithRetry(() =>
        ai.models.generateContent({
          model: 'gemini-3.1-flash-lite',
          contents,
          config,
        })
      );
      addTokenUsage(usageTotal, extractTokenUsage(response));

      const candidateContent = response.candidates?.[0]?.content;
      const functionCalls = response.functionCalls;

      if (functionCalls && functionCalls.length > 0 && candidateContent) {
        contents.push(candidateContent);
        const toolParts = await Promise.all(
          functionCalls.map(async (call) => {
            const result = await executeToolCallAsync(call, workingState, whatIfTarget, clientActions);
            return {
              functionResponse: {
                id: call.id,
                name: call.name,
                response: { result },
              },
            };
          })
        );
        contents.push({ role: 'user', parts: toolParts });
        continue;
      }

      finalReply = String(response.text || '').trim();
      break;
    }

    if (!finalReply) {
      finalReply = clientActions.length
        ? 'Done — I updated your workspace.'
        : 'I processed that, though I did not get a full response back. Could you ask that again?';
    }

    let ttsResult = null;
    if (returnVoiceAudio && (ttsAi || ELEVENLABS_API_KEY)) {
      try {
        const voiceCfg = TTS_VOICE_PROFILES[personaId] || TTS_VOICE_PROFILES.scarlett;
        const cleanTtsText = finalReply.replace(/[*_`#]/g, '').slice(0, 1800);
        const preferEngine = req.body?.preferEngine === 'gemini' ? 'gemini' : 'elevenlabs';
        const tuning = sanitizeVoiceTuning(req.body?.voiceTuning);
        ttsResult = await generateTtsAudio(ttsAi, cleanTtsText, voiceCfg, {
          tuning,
          budgetMode,
          preferEngine,
        });
      } catch (ttsErr) {
        console.warn('Pipelined TTS generation failed:', ttsErr?.message);
      }
    }

    return res.json({
      ok: true,
      noSpeech: false,
      transcript: transcribedText || '',
      reply: finalReply,
      audioBase64: ttsResult?.audioBase64 || null,
      audioMimeType: ttsResult?.mimeType || 'audio/wav',
      audioEngine: ttsResult?.engine || null,
      audioCached: Boolean(ttsResult?.cached),
      elevenLabsChars: Number(ttsResult?.charsUsed || 0),
      usage: usageTotal,
      actions: clientActions,
      model: 'gemini-3.1-flash-lite',
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

// =============================================================================
// ASYNC WORKER ROUTES: STUDY INBOX INGEST, OUTLINE STUDIO & ROLLING MEMORY
// =============================================================================
app.post('/api/qc/inbox/ingest', async (req, res) => {
  try {
    const title = String(req.body?.title || 'Untitled Reading').trim().slice(0, 140);
    const courseCode = req.body?.courseCode ? String(req.body.courseCode).trim() : null;
    const fileType = String(req.body?.fileType || 'text').trim();
    const rawText = typeof req.body?.textContent === 'string' ? req.body.textContent.trim() : '';
    const fileBase64 = typeof req.body?.fileBase64 === 'string' ? req.body.fileBase64.trim() : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.split(';')[0].trim() : 'application/pdf';

    if (!rawText && !fileBase64) {
      return res.status(400).json({ ok: false, error: 'Provide either text content or a file payload.' });
    }

    let extractedText = rawText.slice(0, 45000);
    let summary = '';

    let usage = { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
    if (ai) {
      if (fileBase64) {
        const allowedMime = /^(application\/pdf|text\/[a-z0-9.+-]+|image\/[a-z0-9.+-]+)$/i.test(mimeType)
          ? mimeType
          : 'application/pdf';
        const resp = await callWithRetry(() =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: {
              parts: [
                { inlineData: { mimeType: allowedMime, data: fileBase64 } },
                {
                  text:
                    'Extract the readable study text/key content from this document (up to 18000 characters, preserving headings, arguments, rubric criteria, and citations) AND write a crisp 1-2 sentence executive summary of what this document is and why it matters for a student assignment.',
                },
              ],
            },
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  summary: { type: Type.STRING, description: '1-2 concise sentences summarizing the document.' },
                  extractedText: { type: Type.STRING, description: 'Clean extracted text preserving key structure.' },
                },
                required: ['summary', 'extractedText'],
              },
            },
          })
        );
        usage = extractTokenUsage(resp);
        const parsed = JSON.parse(String(resp.text || '{}'));
        summary = String(parsed.summary || '').trim().slice(0, 340);
        extractedText = String(parsed.extractedText || '').trim().slice(0, 45000);
      } else {
        const resp = await callWithRetry(() =>
          ai.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents: `Summarize this college reading/rubric ("${title}") in 1-2 sharp, informative sentences so a voice assistant knows what it contains:\n\n${extractedText.slice(0, 12000)}`,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            },
          })
        );
        usage = extractTokenUsage(resp);
        summary = String(resp.text || '').trim().replace(/\s+/g, ' ').slice(0, 340);
      }
    } else {
      summary = extractedText ? extractedText.replace(/\s+/g, ' ').slice(0, 180) + (extractedText.length > 180 ? '...' : '') : 'PDF added (configure Gemini API key to extract text).';
    }

    const item = {
      id: `inb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      courseCode,
      fileType,
      addedAt: new Date().toISOString().slice(0, 10),
      summary: summary || 'Ready for review and outline generation.',
      extractedText,
      generatedOutline: null,
    };

    return res.json({ ok: true, item, usage });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

app.post('/api/qc/inbox/outline', async (req, res) => {
  if (!ai) {
    return res.status(503).json({
      ok: false,
      error: 'Gemini API key is not configured on the server.',
    });
  }
  try {
    const title = String(req.body?.title || 'Draft Outline').trim();
    const format = String(req.body?.format || 'discussion_post').trim();
    const sourceText = String(req.body?.sourceText || '');
    const sourceTitle = String(req.body?.sourceTitle || '');
    const deliverable = req.body?.deliverable || null;
    const courseNickname = req.body?.courseNickname || null;
    const instructions = String(req.body?.instructions || '');

    const content = await generateOutlineWithGemini({
      title,
      format,
      sourceText,
      sourceTitle,
      deliverable,
      courseNickname,
      instructions,
    });
    return res.json({
      ok: true,
      outline: {
        title,
        format,
        content,
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

app.post('/api/qc/memory/summarize', async (req, res) => {
  if (!ai) {
    return res.status(503).json({ ok: false, error: 'Gemini API key is not configured.' });
  }
  try {
    const turns = Array.isArray(req.body?.turns) ? req.body.turns.slice(-24) : [];
    if (turns.length < 2) {
      return res.json({ ok: true, skipped: true });
    }
    const todayIso = String(req.body?.todayIso || new Date().toISOString().slice(0, 10));
    const existingFocus = req.body?.existingMemory?.activeFocus || null;
    const transcript = turns
      .map((t) => `${t.role === 'user' ? 'Colin' : 'QC'}: ${String(t.text || '').trim()}`)
      .join('\n')
      .slice(0, 8000);

    const resp = await callWithRetry(() =>
      ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: [
          `Distill this short voice conversation between Colin and his academic assistant QC (${todayIso}) into compact cross-device memory.`,
          'Use course nicknames (Business Math, Accounting, Humanities, Management, Multidisciplinary) — never raw course codes.',
          existingFocus ? `Previous Active Focus: ${JSON.stringify(existingFocus)}` : '',
          '',
          `Transcript:\n${transcript}`,
        ]
          .filter(Boolean)
          .join('\n'),
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              headline: { type: Type.STRING, description: 'Short 6-12 word summary of the session.' },
              keyFacts: { type: Type.STRING, description: 'Important updates, grades logged, decisions, or essay context (<=160 chars).' },
              openThreads: { type: Type.STRING, description: 'Unfinished next steps or follow-ups (<=140 chars).' },
              activeFocusTopic: { type: Type.STRING, description: 'Current main deliverable/topic Colin is working on, or empty string.' },
              activeFocusCourse: { type: Type.STRING, description: 'Course nickname for active focus, or empty string.' },
              activeFocusNextStep: { type: Type.STRING, description: 'Concrete next step for active focus, or empty string.' },
              newPreferences: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Any explicit long-term user preferences stated in this conversation (usually empty).',
              },
            },
            required: ['headline', 'keyFacts', 'openThreads'],
          },
        },
      })
    );

    const parsed = JSON.parse(String(resp.text || '{}'));
    const summary = {
      id: `mem_${Date.now()}`,
      date: todayIso,
      headline: String(parsed.headline || 'QC Live session').trim().slice(0, 120),
      keyFacts: String(parsed.keyFacts || '').trim().slice(0, 200),
      openThreads: String(parsed.openThreads || '').trim().slice(0, 180),
    };
    const activeFocus =
      parsed.activeFocusTopic || parsed.activeFocusNextStep
        ? {
            topic: String(parsed.activeFocusTopic || existingFocus?.topic || '').trim().slice(0, 120),
            courseNickname: String(parsed.activeFocusCourse || existingFocus?.courseNickname || '').trim().slice(0, 40),
            nextStep: String(parsed.activeFocusNextStep || '').trim().slice(0, 160),
            deliverableId: existingFocus?.deliverableId || null,
            updatedAt: new Date().toISOString(),
          }
        : null;

    return res.json({
      ok: true,
      summary,
      activeFocus,
      usage: extractTokenUsage(resp),
      newPreferences: Array.isArray(parsed.newPreferences)
        ? parsed.newPreferences.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 3)
        : [],
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

// =============================================================================
// GEMINI 4 LIVE API WEBSOCKET BRIDGE (/live — v1beta, non-blocking async tools)
// =============================================================================
const wss = new WebSocketServer({ server, path: '/live' });

wss.on('connection', (clientWs, req) => {
  const wsOrigin = req?.headers?.origin;
  if (wsOrigin && !isAllowedCorsOrigin(wsOrigin, req)) {
    try { clientWs.close(1008, 'Origin not allowed'); } catch {}
    return;
  }

  let session = null;
  let closed = false;
  let workingState = null;
  let voiceMemory = null;
  let inboxManifest = [];
  let whatIfTarget = 80;
  let personaId = 'scarlett';
  let todayIso = new Date().toISOString().slice(0, 10);
  let clientTime = '';
  const pendingInboxRequests = new Map();

  const safeSend = (payload) => {
    if (closed || clientWs.readyState !== 1) return;
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {}
  };

  const requestInboxTextFromClient = (itemId, query) => {
    return new Promise((resolve) => {
      if (closed || clientWs.readyState !== 1) return resolve(null);
      const requestId = `inbreq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        pendingInboxRequests.delete(requestId);
        resolve(null);
      }, 5000);
      pendingInboxRequests.set(requestId, (payload) => {
        clearTimeout(timer);
        pendingInboxRequests.delete(requestId);
        resolve(payload || null);
      });
      safeSend({ type: 'request_inbox_text', requestId, itemId: itemId || null, query: query || '' });
    });
  };

  const buildCurrentInstruction = () => {
    const persona = getVoicePersona(personaId);
    const snapshot = buildFullAcademicContext({
      termConfig: workingState.termConfig,
      courses: workingState.courses,
      deliverables: workingState.deliverables,
      personalGoals: workingState.personalGoals,
      studyBlocks: workingState.studyBlocks,
      voiceMemory,
      inboxManifest,
      whatIfTarget,
      todayIso,
    });
    return buildQcSystemInstruction({ persona, academicSnapshot: snapshot, clientTime, mode: 'live' });
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    for (const resolveFn of pendingInboxRequests.values()) {
      try { resolveFn(null); } catch {}
    }
    pendingInboxRequests.clear();
    try {
      if (session) session.close();
    } catch {}
    session = null;
  };

  clientWs.on('close', cleanup);
  clientWs.on('error', cleanup);

  clientWs.on('message', async (raw) => {
    try {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'inbox_text_response' && msg.requestId) {
        const resolver = pendingInboxRequests.get(msg.requestId);
        if (resolver) {
          resolver(
            typeof msg.text === 'string' && msg.text
              ? {
                  id: msg.itemId || null,
                  title: msg.title || '',
                  courseCode: msg.courseCode || null,
                  fileType: msg.fileType || 'text',
                  summary: msg.summary || '',
                  text: msg.text.slice(0, 45000),
                }
              : null
          );
        }
        return;
      }

      if (msg.type === 'init') {
        if (!liveAi) {
          safeSend({
            type: 'error',
            error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          });
          return;
        }

        personaId = msg.personaId || 'scarlett';
        const rawInboxItems = Array.isArray(msg.inboxItems) ? msg.inboxItems : [];
        const rawManifest = Array.isArray(msg.inboxManifest) ? msg.inboxManifest : [];
        // Seed workingState.inboxItems from full items if provided, otherwise lightweight manifest (full text fetched on demand)
        const seededInbox = rawInboxItems.length > 0
          ? JSON.parse(JSON.stringify(rawInboxItems))
          : rawManifest.map((m) => ({
              id: m.id,
              title: m.title,
              courseCode: m.courseCode || null,
              fileType: m.fileType || 'text',
              addedAt: m.addedAt || '',
              summary: m.summary || '',
              extractedText: '',
              generatedOutline: m.hasOutline ? '[attached]' : null,
            }));
        workingState = {
          termConfig: msg.state?.termConfig || { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
          courses: JSON.parse(JSON.stringify(Array.isArray(msg.state?.courses) ? msg.state.courses : [])),
          deliverables: JSON.parse(JSON.stringify(Array.isArray(msg.state?.deliverables) ? msg.state.deliverables : [])),
          personalGoals: JSON.parse(JSON.stringify(Array.isArray(msg.state?.personalGoals) ? msg.state.personalGoals : [])),
          studyBlocks: JSON.parse(JSON.stringify(Array.isArray(msg.state?.studyBlocks) ? msg.state.studyBlocks : [])),
          inboxItems: seededInbox,
        };
        voiceMemory = msg.voiceMemory || msg.state?.voiceMemory || null;
        inboxManifest = rawManifest.length > 0
          ? rawManifest
          : workingState.inboxItems.map((i) => ({
              id: i.id,
              title: i.title,
              courseCode: i.courseCode || null,
              fileType: i.fileType || 'text',
              addedAt: i.addedAt || '',
              summary: i.summary || '',
              hasOutline: Boolean(i.generatedOutline),
            }));
        whatIfTarget = Number(msg.whatIfTarget ?? 80);
        todayIso = msg.todayIso || new Date().toISOString().slice(0, 10);
        clientTime = msg.clientTime || '';

        const liveVoiceName =
          personaId === 'camille'
            ? 'Zephyr'
            : personaId === 'sienna'
            ? 'Puck'
            : personaId === 'madison'
            ? 'Fenrir'
            : 'Kore';

        const systemInstruction = buildCurrentInstruction();

        try {
          session = await liveAi.live.connect({
            model: 'gemini-4-live',
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.MINIMAL,
              },
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: liveVoiceName } },
              },
              systemInstruction,
              tools: [{ functionDeclarations: QC_LIVE_TOOL_DECLARATIONS }],
            },
            callbacks: {
              onmessage: (liveMsg) => {
                if (closed) return;
                // 0. Forward real usageMetadata when present:
                if (liveMsg.usageMetadata) {
                  safeSend({ type: 'usage', usage: extractTokenUsage(liveMsg) });
                }
                // 1. Audio parts (24kHz PCM):
                for (const part of liveMsg.serverContent?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    safeSend({ type: 'audio', audio: part.inlineData.data });
                  }
                }
                // 2. Interrupted (barge-in):
                if (liveMsg.serverContent?.interrupted) {
                  safeSend({ type: 'interrupted' });
                }
                // 3. Transcriptions:
                if (liveMsg.serverContent?.inputTranscription?.text) {
                  safeSend({ type: 'user_transcript', text: liveMsg.serverContent.inputTranscription.text });
                }
                if (liveMsg.serverContent?.outputTranscription?.text) {
                  safeSend({ type: 'assistant_text', text: liveMsg.serverContent.outputTranscription.text });
                }
                // 4. Interaction status (tracks background reasoning + non-blocking tools):
                const status = liveMsg.serverContent?.interactionStatus;
                if (status === InteractionStatus.IN_PROGRESS || status === InteractionStatus.IDLE) {
                  safeSend({ type: 'interaction_status', status });
                }
                // 5. Non-blocking async function calls (with on-demand inbox text hydration):
                if (liveMsg.toolCall?.functionCalls?.length) {
                  for (const call of liveMsg.toolCall.functionCalls) {
                    const label = TOOL_LABELS[call.name] || call.name;
                    safeSend({ type: 'tool_status', id: call.id, name: call.name, label, state: 'running' });
                    (async () => {
                      const callActions = [];
                      const result = await executeToolCallAsync(call, workingState, whatIfTarget, callActions, {
                        fetchInboxText: requestInboxTextFromClient,
                      });
                      if (closed || !session) return;
                      if (callActions.length) {
                        safeSend({ type: 'actions', actions: callActions });
                      }
                      safeSend({
                        type: 'tool_status',
                        id: call.id,
                        name: call.name,
                        label,
                        state: result?.ok === false ? 'error' : 'done',
                        detail: result?.summary || result?.title || result?.error || '',
                      });
                      try {
                        session.sendToolResponse({
                          functionResponses: [
                            {
                              id: call.id,
                              name: call.name,
                              response: { result },
                            },
                          ],
                        });
                      } catch (sendErr) {
                        console.warn('sendToolResponse failed:', sendErr?.message);
                      }
                    })();
                  }
                }
                // 6. Turn complete:
                if (liveMsg.serverContent?.turnComplete) {
                  safeSend({ type: 'turn_complete' });
                }
              },
              onerror: (err) => {
                if (closed) return;
                safeSend({ type: 'error', error: extractErrorMessage(err) });
              },
              onclose: (ev) => {
                if (!closed && ev?.reason) {
                  safeSend({ type: 'error', error: `Live session closed: ${ev.reason}` });
                }
                cleanup();
              },
            },
          });

          safeSend({ type: 'ready', model: 'gemini-4-live' });
        } catch (err) {
          safeSend({ type: 'error', error: extractErrorMessage(err) });
          cleanup();
        }
        return;
      }

      if (msg.type === 'audio' && session) {
        session.sendRealtimeInput({
          audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
        });
        return;
      }

      if (msg.type === 'audio_end' && session) {
        try {
          session.sendRealtimeInput({ audioStreamEnd: true });
        } catch {}
        return;
      }

      if (msg.type === 'text' && session) {
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [{ text: msg.text }],
            },
          ],
          turnComplete: true,
        });
        return;
      }

      if (msg.type === 'update_state' && workingState) {
        if (msg.state) {
          workingState = {
            termConfig: msg.state.termConfig || workingState.termConfig,
            courses: Array.isArray(msg.state.courses) ? msg.state.courses : workingState.courses,
            deliverables: Array.isArray(msg.state.deliverables) ? msg.state.deliverables : workingState.deliverables,
            personalGoals: Array.isArray(msg.state.personalGoals) ? msg.state.personalGoals : workingState.personalGoals,
            studyBlocks: Array.isArray(msg.state.studyBlocks) ? msg.state.studyBlocks : workingState.studyBlocks,
            inboxItems: Array.isArray(msg.inboxItems) ? msg.inboxItems : workingState.inboxItems,
          };
        } else if (Array.isArray(msg.inboxItems)) {
          workingState.inboxItems = msg.inboxItems;
        }
        if (msg.voiceMemory !== undefined) voiceMemory = msg.voiceMemory;
        if (Array.isArray(msg.inboxManifest)) {
          inboxManifest = msg.inboxManifest;
        } else if (Array.isArray(msg.inboxItems)) {
          inboxManifest = msg.inboxItems.map((i) => ({
            id: i.id,
            title: i.title,
            courseCode: i.courseCode || null,
            fileType: i.fileType || 'text',
            addedAt: i.addedAt || '',
            summary: i.summary || '',
            hasOutline: Boolean(i.generatedOutline),
          }));
        }
        if (msg.whatIfTarget !== undefined) whatIfTarget = Number(msg.whatIfTarget);
        if (session && typeof session.sendContextUpdate === 'function') {
          try {
            session.sendContextUpdate({ systemInstruction: buildCurrentInstruction() });
          } catch (ctxErr) {
            console.warn('sendContextUpdate failed:', ctxErr?.message);
          }
        }
      }
    } catch (err) {
      console.error('WebSocket message error:', err);
    }
  });
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running at http://0.0.0.0:${PORT}`);
});
