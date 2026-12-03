import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Type, ThinkingLevel, Modality } from '@google/genai';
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
      apiVersion: 'v1alpha',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

app.use(express.json({ limit: '15mb' }));
app.use(express.static(__dirname));

const TTS_VOICE_PROFILES = {
  scarlett: {
    voiceName: 'Kore',
    style: 'Composed, poised British woman with warm, natural, conversational cadence and crisp diction. Helpful and direct.',
  },
  camille: {
    voiceName: 'Zephyr',
    style: 'Smooth, understated, assured French-English woman with calm, natural, articulate pacing.',
  },
  sienna: {
    voiceName: 'Zephyr',
    style: 'Bright, direct, crisp Australian woman, practical and conversational.',
  },
  madison: {
    voiceName: 'Kore',
    style: 'Sharp, upbeat American woman, clear, natural, and efficient.',
  },
};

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
];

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

    default:
      return { ok: false, error: `Unknown tool: ${call.name}` };
  }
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
    models: {
      live: 'gemini-3.8-live',
      chat: 'gemini-4-hydrogen',
      transcribe: 'gemini-3.5-transcribe',
      tts: 'gemini-3.8-flash-lite-tts',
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

async function generateTtsAudio(ttsClient, text, voiceCfg) {
  const clippedText = text.slice(0, 1800);
  const models = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'];
  let lastErr;
  for (const model of models) {
    try {
      const response = await callWithRetry(() =>
        ttsClient.models.generateContent({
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
        })
      );
      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) return base64Audio;
    } catch (err) {
      lastErr = err;
      if (!isTransientError(err)) throw err;
    }
  }
  throw lastErr;
}

app.post('/api/qc/tts', async (req, res) => {
  if (!ttsAi) {
    return res.status(503).json({
      ok: false,
      error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
    });
  }
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const personaId = typeof req.body?.personaId === 'string' ? req.body.personaId : 'scarlett';
    if (!text) {
      return res.status(400).json({ ok: false, error: 'Text is required for speech synthesis.' });
    }
    const voiceCfg = TTS_VOICE_PROFILES[personaId] || TTS_VOICE_PROFILES.scarlett;
    const base64Audio = await generateTtsAudio(ttsAi, text, voiceCfg);
    if (!base64Audio) {
      return res.status(502).json({ ok: false, error: 'Speech model returned empty audio.' });
    }
    return res.json({
      ok: true,
      audioBase64: base64Audio,
      mimeType: 'audio/wav',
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
    const returnVoiceAudio = Boolean(req.body?.returnVoiceAudio || req.body?.source === 'voice');

    if (!userMessage && !audioBase64) {
      return res.status(400).json({ ok: false, error: 'Message or audio payload is required.' });
    }

    const rawState = req.body?.state || {};
    const workingState = {
      termConfig: rawState.termConfig || { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
      courses: JSON.parse(JSON.stringify(Array.isArray(rawState.courses) ? rawState.courses : [])),
      deliverables: JSON.parse(JSON.stringify(Array.isArray(rawState.deliverables) ? rawState.deliverables : [])),
      personalGoals: JSON.parse(JSON.stringify(Array.isArray(rawState.personalGoals) ? rawState.personalGoals : [])),
      studyBlocks: JSON.parse(JSON.stringify(Array.isArray(rawState.studyBlocks) ? rawState.studyBlocks : [])),
    };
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
      whatIfTarget,
      todayIso,
    });

    const systemInstruction = [
      `You are ${persona.name}, Colin's personal academic & life assistant inside QC Command Center.`,
      `Voice & Tone: ${persona.tagline}. Speak naturally, concisely, warmly, and directly like a sharp human assistant — never robotic, never scripted, and never overly flattering or flirty.`,
      `Your Role: Help Colin with literally anything he asks — checking grades, forecasting what-ifs, logging scores, updating goals, planning study blocks, managing to-dos, prioritizing crunch weeks, breaking down study topics, explaining accounting/math/management/humanities/research concepts, drafting emails to professors, or general productivity/life questions.`,
      source === 'voice'
        ? 'Format for spoken voice: keep answers very clear, direct, and concise (1-2 crisp spoken sentences unless Colin explicitly asks for a detailed breakdown or study plan). Avoid heavy markdown tables, asterisks, or raw symbols so speech sounds natural.'
        : 'Format clearly in concise conversational prose (short paragraphs or brief bullets if comparing multiple courses). Avoid unnecessary filler.',
      'Important Accuracy Rules:',
      '1. Use the provided academic data below as ground truth for all of Colin\'s classes, grades, due dates, study blocks, and to-dos.',
      '2. Whenever Colin asks to log/update a grade, change a deliverable status, update a course goal, schedule/complete a study block, add/check off a to-do, or run a grade forecast / target-needed calculation, ALWAYS invoke the appropriate tool so calculations and state changes are exact and reflected in the app.',
      '3. When reporting grade forecasts, share both the slider-based projection and the min-max range (floor to ceiling) when useful, and mention any syllabus weight discrepancy if the tool flags hasWeightWarning.',
      '4. If a tool returns ambiguous candidates, naturally ask Colin which specific item he meant.',
      clientTime ? `Current Local Time: ${clientTime}` : '',
      '',
      '=== COLIN\'S LIVE ACADEMIC & SCHEDULE CONTEXT ===',
      academicSnapshot,
    ]
      .filter(Boolean)
      .join('\n');

    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-14) : [];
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

    if (audioBase64) {
      const allowedMime = /^(audio|video)\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'audio/webm';
      const promptText = userMessage || "Listen directly to Colin's spoken audio above, execute any needed tool calls, and reply in 1-2 concise spoken sentences.";
      contents.push({
        role: 'user',
        parts: [
          { inlineData: { mimeType: allowedMime, data: audioBase64 } },
          { text: promptText },
        ],
      });
    } else if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
      contents[contents.length - 1].parts[0].text += '\n' + userMessage;
    } else {
      contents.push({ role: 'user', parts: [{ text: userMessage }] });
    }

    const clientActions = [];
    let finalReply = '';
    const config = {
      systemInstruction,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      tools: [{ functionDeclarations: QC_TOOL_DECLARATIONS }],
    };

    for (let step = 0; step < 4; step++) {
      const response = await callWithRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents,
          config,
        })
      );

      const candidateContent = response.candidates?.[0]?.content;
      const functionCalls = response.functionCalls;

      if (functionCalls && functionCalls.length > 0 && candidateContent) {
        contents.push(candidateContent);
        const toolParts = functionCalls.map((call) => {
          const result = executeToolCall(call, workingState, whatIfTarget, clientActions);
          return {
            functionResponse: {
              id: call.id,
              name: call.name,
              response: { result },
            },
          };
        });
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

    let ttsAudioBase64 = null;
    if (returnVoiceAudio && ttsAi) {
      try {
        const voiceCfg = TTS_VOICE_PROFILES[personaId] || TTS_VOICE_PROFILES.scarlett;
        const cleanTtsText = finalReply.replace(/[*_`#]/g, '').slice(0, 1800);
        ttsAudioBase64 = await generateTtsAudio(ttsAi, cleanTtsText, voiceCfg);
      } catch (ttsErr) {
        console.warn('Pipelined TTS generation failed:', ttsErr?.message);
      }
    }

    return res.json({
      ok: true,
      reply: finalReply,
      audioBase64: ttsAudioBase64,
      actions: clientActions,
      model: 'gemini-4-hydrogen',
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json({ ok: false, error: formatted.error });
  }
});

// =============================================================================
// GEMINI MULTIMODAL LIVE API WEBSOCKET BRIDGE (/live)
// =============================================================================
const wss = new WebSocketServer({ server, path: '/live' });

wss.on('connection', (clientWs) => {
  let session = null;
  let closed = false;
  let workingState = null;
  let whatIfTarget = 80;
  let personaId = 'scarlett';
  let clientActions = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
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

      if (msg.type === 'init') {
        if (!liveAi) {
          clientWs.send(
            JSON.stringify({
              type: 'error',
              error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
            })
          );
          return;
        }

        personaId = msg.personaId || 'scarlett';
        const persona = getVoicePersona(personaId);
        workingState = {
          termConfig: msg.state?.termConfig || { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
          courses: JSON.parse(JSON.stringify(Array.isArray(msg.state?.courses) ? msg.state.courses : [])),
          deliverables: JSON.parse(JSON.stringify(Array.isArray(msg.state?.deliverables) ? msg.state.deliverables : [])),
          personalGoals: JSON.parse(JSON.stringify(Array.isArray(msg.state?.personalGoals) ? msg.state.personalGoals : [])),
          studyBlocks: JSON.parse(JSON.stringify(Array.isArray(msg.state?.studyBlocks) ? msg.state.studyBlocks : [])),
        };
        whatIfTarget = Number(msg.whatIfTarget ?? 80);
        const todayIso = msg.todayIso || new Date().toISOString().slice(0, 10);
        const clientTime = msg.clientTime || '';

        const academicSnapshot = buildFullAcademicContext({
          termConfig: workingState.termConfig,
          courses: workingState.courses,
          deliverables: workingState.deliverables,
          personalGoals: workingState.personalGoals,
          studyBlocks: workingState.studyBlocks,
          whatIfTarget,
          todayIso,
        });

        const liveVoiceName =
          personaId === 'camille'
            ? 'Zephyr'
            : personaId === 'sienna'
            ? 'Puck'
            : personaId === 'madison'
            ? 'Fenrir'
            : 'Kore';

        const systemInstruction = [
          `You are ${persona.name}, Colin's academic assistant inside QC Command Center.`,
          `Voice & Persona: ${persona.tagline}. Concise, poised, sharp, direct JARVIS-style assistant. Never robotic, never flirty, never verbose.`,
          `Role: Answer Colin's questions about his schedule, classes, grades, what-if projections, study blocks, and tasks immediately in spoken voice.`,
          `Crucial Spoken Rule: Keep answers to 1-2 short, punchy spoken sentences unless Colin explicitly asks for an extensive breakdown. Respond immediately without filler.`,
          `When Colin asks to log a score, change a deliverable status, update a course goal, or forecast grades, call the matching tool immediately so his dashboard updates.`,
          clientTime ? `Current Local Time: ${clientTime}` : '',
          '',
          `=== COLIN'S LIVE ACADEMIC & SCHEDULE CONTEXT ===`,
          academicSnapshot,
        ]
          .filter(Boolean)
          .join('\n');

        try {
          session = await liveAi.live.connect({
            model: 'gemini-3.8-live',
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: liveVoiceName } },
              },
              systemInstruction,
              tools: [{ functionDeclarations: QC_TOOL_DECLARATIONS }],
            },
            callbacks: {
              onmessage: (liveMsg) => {
                if (closed) return;
                // 1. Audio parts:
                for (const part of liveMsg.serverContent?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    clientWs.send(JSON.stringify({ type: 'audio', audio: part.inlineData.data }));
                  }
                }
                // 2. Interrupted (barge-in):
                if (liveMsg.serverContent?.interrupted) {
                  clientWs.send(JSON.stringify({ type: 'interrupted' }));
                }
                // 3. Transcriptions:
                if (liveMsg.serverContent?.inputTranscription?.text) {
                  clientWs.send(
                    JSON.stringify({ type: 'user_transcript', text: liveMsg.serverContent.inputTranscription.text })
                  );
                }
                if (liveMsg.serverContent?.outputTranscription?.text) {
                  clientWs.send(
                    JSON.stringify({ type: 'assistant_text', text: liveMsg.serverContent.outputTranscription.text })
                  );
                }
                // 4. Function calls:
                if (liveMsg.toolCall?.functionCalls?.length) {
                  const functionResponses = [];
                  for (const call of liveMsg.toolCall.functionCalls) {
                    const result = executeToolCall(call, workingState, whatIfTarget, clientActions);
                    functionResponses.push({
                      id: call.id,
                      name: call.name,
                      response: { result },
                    });
                  }
                  session.sendToolResponse({ functionResponses });
                  if (clientActions.length) {
                    clientWs.send(JSON.stringify({ type: 'actions', actions: clientActions.slice() }));
                    clientActions = [];
                  }
                }
                // 5. Turn complete:
                if (liveMsg.serverContent?.turnComplete) {
                  clientWs.send(JSON.stringify({ type: 'turn_complete' }));
                }
              },
              onerror: (err) => {
                if (closed) return;
                clientWs.send(JSON.stringify({ type: 'error', error: extractErrorMessage(err) }));
              },
              onclose: () => {
                cleanup();
              },
            },
          });

          clientWs.send(JSON.stringify({ type: 'ready' }));
        } catch (err) {
          clientWs.send(JSON.stringify({ type: 'error', error: extractErrorMessage(err) }));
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

      if (msg.type === 'update_state') {
        if (msg.state) {
          workingState = {
            termConfig: msg.state.termConfig || workingState?.termConfig,
            courses: Array.isArray(msg.state.courses) ? msg.state.courses : workingState?.courses,
            deliverables: Array.isArray(msg.state.deliverables) ? msg.state.deliverables : workingState?.deliverables,
            personalGoals: Array.isArray(msg.state.personalGoals) ? msg.state.personalGoals : workingState?.personalGoals,
            studyBlocks: Array.isArray(msg.state.studyBlocks) ? msg.state.studyBlocks : workingState?.studyBlocks,
          };
        }
        if (msg.whatIfTarget !== undefined) whatIfTarget = Number(msg.whatIfTarget);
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
