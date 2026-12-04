/**
 * Pure domain logic, conversational grade engine, SpeechRecognition loop state machine,
 * iOS-safe TTS chunking helpers, and PCM audio codecs shared by browser UI and Node unit tests.
 */

const COMPLETED_STATUSES = ['Graded', 'Submitted', 'Lost Grade'];

const COURSE_ALIASES = {
  HUMA1012: ['huma1012', 'huma', 'humanities', 'intro to humanities'],
  MATS2000: ['mats2000', 'mats', 'math', 'maths', 'mathematics', 'business math', 'business mathematics'],
  MNGM1001: ['mngm1001', 'mngm', 'mgmt', 'management', 'management principles'],
  ACTG1000: ['actg1000', 'actg', 'acct', 'accounting', 'introduction to accounting'],
  INTS1002: ['ints1002', 'ints', 'multidisciplinary', 'interdisciplinary', 'interdisciplinary research', 'multi'],
};

const WORD_NUMBER_MAP = {
  one: '1',
  first: '1',
  '1st': '1',
  two: '2',
  second: '2',
  '2nd': '2',
  three: '3',
  third: '3',
  '3rd': '3',
  four: '4',
  fourth: '4',
  '4th': '4',
  five: '5',
  fifth: '5',
  '5th': '5',
  six: '6',
  sixth: '6',
  '6th': '6',
  seven: '7',
  seventh: '7',
  '7th': '7',
  eight: '8',
  eighth: '8',
  '8th': '8',
  nine: '9',
  ninth: '9',
  '9th': '9',
  ten: '10',
  tenth: '10',
  '10th': '10',
};

const CATEGORY_PATTERNS = [
  { key: 'final_exam', queryRe: /\b(final\s+exam(?:ination)?s?|finals?(?!\s+(?:research|paper|case|project)))\b/i, titleRe: /\bfinal\s+exam(?:ination)?s?\b/i },
  { key: 'exam', queryRe: /\b(exams?|examinations?)\b/i, titleRe: /\bexam(?:ination)?s?\b/i },
  { key: 'midterm', queryRe: /\b(midterms?|mid-?terms?)\b/i, titleRe: /\bmidterms?\b/i },
  { key: 'test', queryRe: /\b(tests?)\b/i, titleRe: /\btests?\b/i },
  { key: 'quiz', queryRe: /\b(quiz(?:zes)?|review\s+sets?)\b/i, titleRe: /\b(quiz(?:zes)?|review\s+sets?)\b/i },
  { key: 'mylab', queryRe: /\b(my\s*lab|mylab)\b/i, titleRe: /\bmylab\b/i },
  { key: 'homework', queryRe: /\b(homeworks?|hw)\b/i, titleRe: /\b(homeworks?|mylab)\b/i },
  { key: 'presentation', queryRe: /\b(presentations?|slides?|decks?)\b/i, titleRe: /\b(presentations?|decks?)\b/i },
  { key: 'paper', queryRe: /\b(papers?|essays?|reflections?|research\s+papers?)\b/i, titleRe: /\b(papers?|reflections?)\b/i },
  { key: 'discussion', queryRe: /\b(discussions?|posts?|forums?)\b/i, titleRe: /\bdiscussions?\b/i },
  { key: 'project', queryRe: /\b(projects?|proposals?|case\s+stud(?:y|ies))\b/i, titleRe: /\b(projects?|proposals?|case\s+stud(?:y|ies))\b/i },
  { key: 'interview', queryRe: /\b(interviews?)\b/i, titleRe: /\binterviews?\b/i },
  { key: 'assignment', queryRe: /\b(assignments?|assn|tasks?)\b/i, titleRe: /\b(assignments?|case\s+stud(?:y|ies)|interviews?)\b/i },
];

export function computeCourseMetrics(courseCode, deliverables, whatIfTarget = 80) {
  const items = (deliverables || []).filter((d) => d.course === courseCode);
  let gradedWeight = 0;
  let submittedWeight = 0;
  let lostWeight = 0;
  let openWeight = 0;
  let earnedPoints = 0;

  for (const d of items) {
    const w = Number(d.weight) || 0;
    if (d.status === 'Graded' && d.grade !== null && d.grade !== '' && !Number.isNaN(Number(d.grade))) {
      gradedWeight += w;
      earnedPoints += (Number(d.grade) / 100) * w;
    } else if (d.status === 'Submitted') {
      submittedWeight += w;
    } else if (d.status === 'Lost Grade') {
      lostWeight += w;
    } else {
      openWeight += w;
    }
  }

  const weightDone = gradedWeight + submittedWeight + lostWeight;
  const totalListedWeight = weightDone + openWeight;
  const ptsRemaining = Math.max(0, submittedWeight + openWeight);
  const unsubmittedRemaining = Math.max(0, openWeight);
  const weightDelta = totalListedWeight - 100;
  const hasWeightWarning = Math.abs(weightDelta) > 0.25;
  const currentAvg = gradedWeight > 0 ? (earnedPoints / gradedWeight) * 100 : null;
  const projectedGain = (Number(whatIfTarget) / 100) * ptsRemaining;
  const projectedFinal = earnedPoints + projectedGain;
  const maxPossible = earnedPoints + ptsRemaining;
  const normalizedProjectedFinal = totalListedWeight > 0 ? (projectedFinal / totalListedWeight) * 100 : projectedFinal;

  return {
    gradedWeight,
    submittedWeight,
    lostWeight,
    openWeight,
    weightDone,
    totalListedWeight,
    weightDelta,
    hasWeightWarning,
    earnedPoints,
    ptsRemaining,
    unsubmittedRemaining,
    currentAvg,
    projectedGain,
    projectedFinal,
    maxPossible,
    normalizedProjectedFinal,
  };
}

export function auditCourseWeights(courses, deliverables) {
  return (courses || []).map((c) => {
    const items = (deliverables || []).filter((d) => d.course === c.code);
    const totalListedWeight = items.reduce((s, d) => s + (Number(d.weight) || 0), 0);
    const weightDelta = totalListedWeight - 100;
    const hasWeightWarning = Math.abs(weightDelta) > 0.25;
    return {
      code: c.code,
      nickname: c.nickname,
      name: c.name,
      itemCount: items.length,
      totalListedWeight,
      weightDelta,
      hasWeightWarning,
      status: !hasWeightWarning ? 'exact' : weightDelta > 0 ? 'over' : 'under',
    };
  });
}

export function buildAcademicContextSummary({
  termConfig,
  courses,
  deliverables,
  personalGoals,
  studyBlocks,
  whatIfTarget = 80,
}) {
  const courseSummaries = (courses || []).map((c) => {
    const m = computeCourseMetrics(c.code, deliverables, whatIfTarget);
    const openItems = (deliverables || [])
      .filter((d) => d.course === c.code && !COMPLETED_STATUSES.includes(d.status))
      .sort((a, b) => String(a.due).localeCompare(String(b.due)))
      .slice(0, 4)
      .map((d) => `#${d.id} "${d.title}" (${d.weight}%, W${d.week}, due ${d.due}, ${d.status})`);
    return `${c.code} (${c.nickname} — ${c.name}): goal ${c.goal}%, banked ${m.earnedPoints.toFixed(1)}%, currentAvg ${
      m.currentAvg !== null ? m.currentAvg.toFixed(1) + '%' : 'N/A'
    }, projectedFinal ${m.projectedFinal.toFixed(1)}% (at ${whatIfTarget}% what-if), maxPossible ${m.maxPossible.toFixed(
      1
    )}%, open=[${openItems.join('; ')}]`;
  });

  const upcomingAll = (deliverables || [])
    .filter((d) => !COMPLETED_STATUSES.includes(d.status))
    .sort((a, b) => String(a.due).localeCompare(String(b.due)) || b.weight - a.weight)
    .slice(0, 10)
    .map((d) => `#${d.id} ${d.course}: "${d.title}" (${d.weight}%, W${d.week}, due ${d.due}, ${d.status})`);

  const todos = (personalGoals || [])
    .slice(0, 10)
    .map((g) => `#${g.id} [${g.done ? 'DONE' : 'OPEN'}] ${g.title} (${g.category || 'Task'})`);

  const blocks = (studyBlocks || [])
    .slice(0, 8)
    .map((b) => `#${b.id} [${b.done ? 'DONE' : 'OPEN'}] ${b.course}: ${b.title} (${b.date})`);

  return [
    `Term: ${termConfig?.termName || 'Fall 2026 Term'}, Week ${termConfig?.currentWeek || 12} of ${
      termConfig?.totalWeeks || 14
    }, What-If Target: ${whatIfTarget}%`,
    `Courses:\n${courseSummaries.join('\n')}`,
    `Top Upcoming Open Deliverables:\n${upcomingAll.join('\n') || 'None'}`,
    `Priority To-Dos:\n${todos.join('\n') || 'None'}`,
    `Study Blocks:\n${blocks.join('\n') || 'None'}`,
  ].join('\n\n');
}

export function buildFullAcademicContext({
  termConfig,
  courses,
  deliverables,
  personalGoals,
  studyBlocks,
  voiceMemory = null,
  inboxManifest = [],
  whatIfTarget = 80,
  todayIso = new Date().toISOString().slice(0, 10),
}) {
  const nickByCode = new Map((courses || []).map((c) => [c.code, c.nickname || c.name || c.code]));
  const getNick = (code) => nickByCode.get(code) || code;

  const courseSummaries = (courses || []).map((c) => {
    const m = computeCourseMetrics(c.code, deliverables, whatIfTarget);
    const weightNote = m.hasWeightWarning
      ? ` [SYLLABUS WEIGHTS=${m.totalListedWeight.toFixed(1)}% (${m.weightDelta > 0 ? '+' : ''}${m.weightDelta.toFixed(1)}% vs 100%)]`
      : '';
    return `- ${c.nickname} (${c.code} — ${c.name}): goal=${c.goal}%, banked=${m.earnedPoints.toFixed(2)} pts, currentAvg=${
      m.currentAvg !== null ? m.currentAvg.toFixed(1) + '%' : 'N/A'
    }, gradedWeight=${m.gradedWeight.toFixed(1)}%, awaitingGrade=${m.submittedWeight.toFixed(1)}%, lostWeight=${m.lostWeight.toFixed(1)}%, openWeight=${m.openWeight.toFixed(1)}%, projectedFinal=${m.projectedFinal.toFixed(1)}% (assuming ${whatIfTarget}% on remaining), maxCeiling=${m.maxPossible.toFixed(1)}%${weightNote}`;
  });

  const weekMap = new Map();
  for (let w = 1; w <= Number(termConfig?.totalWeeks || 14); w++) {
    weekMap.set(w, { count: 0, openCount: 0, totalWeight: 0, openWeight: 0, highWeightCount: 0 });
  }
  for (const d of deliverables || []) {
    const w = Number(d.week) || 1;
    const entry = weekMap.get(w) || { count: 0, openCount: 0, totalWeight: 0, openWeight: 0, highWeightCount: 0 };
    entry.count++;
    const wt = Number(d.weight) || 0;
    entry.totalWeight += wt;
    if (wt >= 20) entry.highWeightCount++;
    if (!COMPLETED_STATUSES.includes(d.status)) {
      entry.openCount++;
      entry.openWeight += wt;
    }
    weekMap.set(w, entry);
  }
  const weeklySummary = [...weekMap.entries()]
    .filter(([, v]) => v.count > 0)
    .map(([w, v]) => {
      const isHeavy = v.count > 6 || v.totalWeight > 100;
      const flags = [];
      if (isHeavy) flags.push('HEAVY WEEK');
      if (v.highWeightCount > 0) flags.push(`${v.highWeightCount} high-wt >=20%`);
      const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
      return `W${w}: ${v.count} items (${v.totalWeight.toFixed(1)}% total, ${v.openCount} open / ${v.openWeight.toFixed(1)}% open)${flagStr}`;
    });

  const allDeliverablesList = [...(deliverables || [])]
    .sort((a, b) => Number(a.week) - Number(b.week) || String(a.due).localeCompare(String(b.due)))
    .map((d) => {
      const wt = Number(d.weight) || 0;
      const gradeStr = d.status === 'Graded' && d.grade !== null && d.grade !== '' ? ` | grade=${d.grade}%` : '';
      const hwFlag = wt >= 20 ? ' | [HIGH-WEIGHT]' : '';
      const docFlag = d.draftUrl ? ` | draftUrl=${d.draftUrl}` : '';
      const notesSnippet = d.draftNotes
        ? ` | notes="${String(d.draftNotes).replace(/\s+/g, ' ').trim().slice(0, 140)}"`
        : '';
      const outlineFlag = d.outline?.content ? ' | [HAS OUTLINE]' : '';
      return `  #${d.id} | ${getNick(d.course)} (${d.course}) | "${d.title}" | W${d.week} | due=${d.due || 'TBD'} | weight=${wt}%${hwFlag} | status=${d.status}${gradeStr}${docFlag}${notesSnippet}${outlineFlag}`;
    });

  const todos = (personalGoals || []).map(
    (g) => `  #${g.id} | [${g.done ? 'DONE' : 'OPEN'}] ${g.title} (${g.category || 'Priority'}${g.recurringMonthly ? ', monthly 1st-of-month' : ''})`
  );

  const blocks = (studyBlocks || []).map(
    (b) => `  #${b.id} | [${b.done ? 'DONE' : 'OPEN'}] ${getNick(b.course)} (${b.course}) | ${b.title} | date=${b.date}`
  );

  const sections = [
    `TODAY: ${todayIso}`,
    `TERM: ${termConfig?.termName || 'Fall 2026 Term'} | Weeks run Sunday-to-Sunday | Active Week: ${termConfig?.currentWeek || 12} of ${termConfig?.totalWeeks || 14} | Global What-If Remaining Avg Slider: ${whatIfTarget}%`,
    `DOMAIN RULES: Always refer to courses by nickname (never speak raw codes like MATS2000 unless explicitly asked). Heavy Week = >6 deliverables OR >100% combined weight. High-Weight = single deliverable >=20%. Rent reminder recurs on the 1st of every month.`,
    `COURSES (${(courses || []).length}):\n${courseSummaries.join('\n')}`,
    `WEEKLY WORKLOAD SUMMARY (Sunday-Sunday):\n${weeklySummary.join(' | ') || 'None'}`,
    `ALL DELIVERABLES (${allDeliverablesList.length}):\n${allDeliverablesList.join('\n') || '  None'}`,
    `PRIORITY TO-DOS & GOALS (${todos.length}):\n${todos.join('\n') || '  None'}`,
    `SCHEDULED STUDY BLOCKS (${blocks.length}):\n${blocks.join('\n') || '  None'}`,
  ];

  if (Array.isArray(inboxManifest) && inboxManifest.length > 0) {
    const inboxLines = inboxManifest.map((item) => {
      const courseTag = item.courseCode ? getNick(item.courseCode) : 'General';
      const outlineTag = item.hasOutline ? ' [OUTLINE READY]' : '';
      return `  #${item.id} | "${item.title}" | ${courseTag} | ${item.fileType || 'text'} | added=${item.addedAt || 'recent'}${outlineTag} — ${item.summary || 'No summary yet.'}`;
    });
    sections.push(`STUDY INBOX MANIFEST (${inboxLines.length} dropped readings/rubrics — call read_inbox_item or generate_outline for full text):\n${inboxLines.join('\n')}`);
  }

  if (voiceMemory && (voiceMemory.activeFocus || (voiceMemory.summaries && voiceMemory.summaries.length) || (voiceMemory.preferences && voiceMemory.preferences.length))) {
    const memLines = [];
    if (voiceMemory.activeFocus?.topic || voiceMemory.activeFocus?.nextStep) {
      const f = voiceMemory.activeFocus;
      memLines.push(`  Active Focus: ${f.courseNickname ? `[${f.courseNickname}] ` : ''}${f.topic || ''}${f.nextStep ? ` — Next step: ${f.nextStep}` : ''}${f.deliverableId ? ` (deliverable #${f.deliverableId})` : ''}`);
    }
    if (Array.isArray(voiceMemory.preferences) && voiceMemory.preferences.length) {
      memLines.push(`  Remembered Preferences: ${voiceMemory.preferences.slice(0, 6).join('; ')}`);
    }
    if (Array.isArray(voiceMemory.summaries) && voiceMemory.summaries.length) {
      for (const s of voiceMemory.summaries.slice(0, 5)) {
        memLines.push(`  Session (${s.date || 'recent'}): ${s.headline || ''}${s.keyFacts ? ` | Facts: ${s.keyFacts}` : ''}${s.openThreads ? ` | Open: ${s.openThreads}` : ''}`);
      }
    }
    if (memLines.length) {
      sections.push(`ROLLING CONVERSATIONAL MEMORY (cross-device):\n${memLines.join('\n')}`);
    }
  }

  return sections.join('\n\n');
}

export function resolveCourseCode(courses, text) {
  if (!text) return null;
  const lower = String(text).toLowerCase();

  for (const c of courses || []) {
    if (
      lower.includes(c.code.toLowerCase()) ||
      lower.includes(c.nickname.toLowerCase()) ||
      lower.includes(c.name.toLowerCase())
    ) {
      return c.code;
    }
    const aliases = COURSE_ALIASES[c.code] || [];
    for (const alias of aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
        return c.code;
      }
    }
  }
  return null;
}

function normalizeSearchTokens(text) {
  const lower = String(text || '')
    .toLowerCase()
    .replace(/\bmy\s+lab\b/g, 'mylab')
    .replace(/[^a-z0-9\s-]/g, ' ');
  const stopWords = new Set([
    'please', 'can', 'you', 'could', 'would', 'will', 'mark', 'make', 'set', 'put', 'log', 'record', 'update',
    'enter', 'add', 'the', 'my', 'a', 'an', 'as', 'is', 'was', 'are', 'were', 'on', 'in', 'for', 'of', 'to',
    'at', 'by', 'from', 'if', 'i', 'get', 'got', 'scored', 'score', 'grade', 'graded', 'complete', 'completed',
    'finished', 'submitted', 'submit', 'done', 'what', 'did', 'receive', 'what\'s', 'whats', 'how', 'much',
    'need', 'future', 'final', 'standing', 'projection', 'forecast', 'with', 'about', 'that', 'this', 'it',
    'deliverable', 'percent', 'percentage',
  ]);

  const rawTokens = lower.split(/\s+/).filter(Boolean);
  const out = [];
  for (const tok of rawTokens) {
    if (stopWords.has(tok)) continue;
    if (WORD_NUMBER_MAP[tok] && !/\b(first|second|third|last|next|latest|upcoming)\b/.test(tok)) {
      out.push(WORD_NUMBER_MAP[tok]);
      continue;
    }
    out.push(tok);
  }
  return out;
}

function detectCategoriesInQuery(query) {
  const text = String(query || '');
  const matched = [];
  for (const cat of CATEGORY_PATTERNS) {
    if (cat.queryRe.test(text)) {
      matched.push(cat);
    }
  }
  return matched;
}

function extractItemNumbersAndVariants(query) {
  const lower = String(query || '').toLowerCase();
  const variants = new Set();
  const numMatches = lower.match(/\b(\d+[a-z]?)\b/g) || [];
  for (const m of numMatches) variants.add(m);
  for (const [word, digit] of Object.entries(WORD_NUMBER_MAP)) {
    if (/^(first|second|third|1st|2nd|3rd)$/.test(word)) continue;
    if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) {
      variants.add(digit);
    }
  }
  return [...variants];
}

function formatDueShort(iso) {
  if (!iso) return 'TBD';
  const parts = String(iso).split('-');
  if (parts.length !== 3) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = months[Number(parts[1]) - 1] || parts[1];
  return `${m} ${Number(parts[2])}`;
}

export function findDeliverableCandidates(
  deliverables,
  courses,
  query,
  { preferredCourseCode = null, mode = 'record_grade' } = {}
) {
  const list = deliverables || [];
  const raw = String(query || '').trim();
  const lower = raw.toLowerCase();
  if (!raw && !preferredCourseCode) {
    return { status: 'none', deliverable: null, candidates: [] };
  }

  const categories = detectCategoriesInQuery(raw);
  const numberTokens = extractItemNumbersAndVariants(raw);
  const tokens = normalizeSearchTokens(raw).filter((t) => {
    if (resolveCourseCode(courses, t)) return false;
    return t.length > 1 || /^\d+[a-z]?$/.test(t);
  });

  const hasRecencyHint = /\b(next|upcoming|earliest|first|1st|latest|last)\b/i.test(lower);
  const wantsLatest = /\b(latest|last)\b/i.test(lower);
  const wantsEarliest = /\b(next|upcoming|earliest|first|1st)\b/i.test(lower);

  const getCourseMeta = (code) =>
    (courses || []).find((c) => c.code === code) || { code, nickname: code, name: code };

  // Strip generic category words when checking extra distinguishing tokens
  const categoryWordsRe = /^(exams?|examinations?|finals?|midterms?|tests?|quiz(?:zes)?|homeworks?|hw|mylab|assignments?|assn|papers?|essays?|reflections?|discussions?|presentations?|projects?|proposals?|interviews?|tasks?)$/i;
  const specificTokens = tokens.filter((t) => !categoryWordsRe.test(t) && !/^(next|upcoming|earliest|latest|last|first|1st|second|2nd|third|3rd|course|class)$/i.test(t));

  const scored = [];
  for (const d of list) {
    if (preferredCourseCode && d.course !== preferredCourseCode) continue;

    const meta = getCourseMeta(d.course);
    const titleLower = String(d.title || '').toLowerCase();
    const haystack = `${d.course} ${meta.nickname} ${meta.name} ${d.title} week ${d.week} w${d.week}`.toLowerCase();

    let score = 0;
    let categoryMatched = false;
    let exactNumberMatch = false;
    let exactFinalMatch = false;

    if (categories.length > 0) {
      let matchedCatCount = 0;
      for (const cat of categories) {
        if (cat.titleRe.test(d.title)) {
          matchedCatCount++;
          categoryMatched = true;
          score += cat.key === 'assignment' && /\bassignment\b/i.test(d.title) ? 14 : 11;
          if (cat.key === 'final_exam') {
            exactFinalMatch = true;
            score += 10;
          }
        }
      }
      // If user said "final exam" / "exam" and this is a "Test" only when exam exists, keep category filter strict
      if (matchedCatCount === 0) {
        // Fallback: if user said "assignment" and nothing has "assignment", allow general coursework, else skip
        const onlyGenericAssignment = categories.length === 1 && categories[0].key === 'assignment';
        if (!onlyGenericAssignment) continue;
        score += 1;
      }
    }

    if (numberTokens.length > 0) {
      let matchedNum = false;
      for (const num of numberTokens) {
        const numRe = new RegExp(`\\b${num}\\b`, 'i');
        if (numRe.test(titleLower)) {
          matchedNum = true;
          exactNumberMatch = true;
          score += 20;
        }
      }
      if (!matchedNum && categories.length > 0) {
        score -= 10;
      }
    }

    let specificMatches = 0;
    for (const tok of specificTokens) {
      if (haystack.includes(tok)) {
        specificMatches++;
        score += /^\d+[a-z]?$/.test(tok) ? 16 : 9;
      }
    }

    if (categories.length === 0 && specificTokens.length > 0 && specificMatches === 0 && numberTokens.length === 0) {
      continue;
    }

    if (specificTokens.length > 0 && specificMatches === specificTokens.length) {
      score += 8;
    }

    // Status suitability weighting based on user intent
    if (mode === 'record_grade') {
      if (d.status === 'Submitted') score += 14;
      else if (d.status === 'In Progress') score += 12;
      else if (d.status === 'Not Started' || d.status === 'Overdue') score += 10;
      else if (d.status === 'Graded') score -= 12;
      else if (d.status === 'Lost Grade') score -= 14;
    } else if (mode === 'forecast') {
      if (!COMPLETED_STATUSES.includes(d.status)) score += 14;
      else if (d.status === 'Submitted') score += 12;
      else if (d.status === 'Graded') score -= 15;
      else if (d.status === 'Lost Grade') score -= 18;
      // High-weight exams/papers often intended in "what if I get 90 on the exam"
      if (/\bfinal\b/i.test(d.title) && /\bexam\b/i.test(lower)) score += 6;
    } else if (mode === 'mark_status') {
      if (!COMPLETED_STATUSES.includes(d.status)) score += 14;
      else score -= 15;
    } else if (mode === 'inspect_grade') {
      if (d.status === 'Graded') score += 14;
      else if (d.status === 'Submitted') score += 8;
      else if (d.status === 'Lost Grade') score += 4;
      else score += 1;
    }

    if (score > 0 || (categories.length > 0 && categoryMatched)) {
      scored.push({ d, score, exactNumberMatch, exactFinalMatch, categoryMatched });
    }
  }

  if (!scored.length) {
    return { status: 'none', deliverable: null, candidates: [] };
  }

  // Filter out heavily penalized statuses when viable active candidates exist
  let pool = scored;
  if (mode === 'record_grade' || mode === 'forecast') {
    const ungraded = scored.filter((x) => x.d.status !== 'Graded' && x.d.status !== 'Lost Grade');
    if (ungraded.length > 0) {
      pool = ungraded;
    }
  } else if (mode === 'mark_status') {
    const open = scored.filter((x) => !COMPLETED_STATUSES.includes(x.d.status));
    if (open.length > 0) {
      pool = open;
    }
  }

  // If exact numbers were supplied and matched, filter down to items matching that number
  const numMatchedPool = pool.filter((x) => x.exactNumberMatch);
  if (numberTokens.length > 0 && numMatchedPool.length > 0) {
    pool = numMatchedPool;
  }

  pool.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return wantsLatest
      ? String(b.d.due).localeCompare(String(a.d.due))
      : String(a.d.due).localeCompare(String(b.d.due));
  });

  if (pool.length === 1) {
    return { status: 'matched', deliverable: pool[0].d, candidates: [pool[0].d] };
  }

  const top = pool[0];
  const second = pool[1];

  // Recency/ordinal explicit request ("next math assignment", "latest graded quiz")
  if (hasRecencyHint) {
    const byDate = [...pool].sort((a, b) =>
      wantsLatest
        ? String(b.d.due).localeCompare(String(a.d.due))
        : String(a.d.due).localeCompare(String(b.d.due))
    );
    return { status: 'matched', deliverable: byDate[0].d, candidates: byDate.map((x) => x.d) };
  }

  // Clear winner by significant margin (e.g., Final Exam vs unrelated or exact title match)
  if (top.score - second.score >= 8) {
    return { status: 'matched', deliverable: top.d, candidates: pool.slice(0, 4).map((x) => x.d) };
  }

  // Ambiguous: multiple viable deliverables share this category/course without a distinguishing identifier
  const closeCandidates = pool
    .filter((x) => top.score - x.score <= 6)
    .slice(0, 4)
    .sort((a, b) => String(a.d.due).localeCompare(String(b.d.due)))
    .map((x) => x.d);

  return {
    status: 'ambiguous',
    deliverable: null,
    candidates: closeCandidates.length >= 2 ? closeCandidates : pool.slice(0, 4).map((x) => x.d),
  };
}

export function findDeliverableMatch(deliverables, courses, query, preferredCourseCode = null) {
  const res = findDeliverableCandidates(deliverables, courses, query, {
    preferredCourseCode,
    mode: 'record_grade',
  });
  if (res.deliverable) return res.deliverable;
  return res.candidates[0] || null;
}

export function forecastCourseGrade({
  course,
  deliverables,
  scenarios = [],
  whatIfTarget = 80,
}) {
  if (!course) return null;
  const items = (deliverables || []).filter((d) => d.course === course.code);
  const scenarioById = new Map();
  for (const sc of scenarios) {
    if (sc && sc.deliverableId !== undefined && !Number.isNaN(Number(sc.score))) {
      scenarioById.set(Number(sc.deliverableId), Number(sc.score));
    }
  }

  let bankedPoints = 0;
  let gradedWeight = 0;
  let lostWeight = 0;
  let hypotheticalPoints = 0;
  let hypotheticalWeight = 0;
  let remainingOtherWeight = 0;
  const hypotheticalItems = [];

  for (const d of items) {
    const w = Number(d.weight) || 0;
    if (scenarioById.has(Number(d.id))) {
      const scScore = scenarioById.get(Number(d.id));
      const pts = (scScore / 100) * w;
      hypotheticalPoints += pts;
      hypotheticalWeight += w;
      hypotheticalItems.push({ deliverable: d, score: scScore, points: pts });
    } else if (d.status === 'Graded' && d.grade !== null && d.grade !== '' && !Number.isNaN(Number(d.grade))) {
      gradedWeight += w;
      bankedPoints += (Number(d.grade) / 100) * w;
    } else if (d.status === 'Lost Grade') {
      lostWeight += w;
    } else {
      remainingOtherWeight += w;
    }
  }

  const sliderPct = Number(whatIfTarget) || 80;
  const projectedWithSlider = bankedPoints + hypotheticalPoints + (sliderPct / 100) * remainingOtherWeight;
  const floorFinal = bankedPoints + hypotheticalPoints;
  const ceilingFinal = bankedPoints + hypotheticalPoints + remainingOtherWeight;
  const totalListedWeight = gradedWeight + lostWeight + hypotheticalWeight + remainingOtherWeight;
  const weightDelta = totalListedWeight - 100;
  const hasWeightWarning = Math.abs(weightDelta) > 0.25;
  const goal = Number(course.goal) || 80;
  const deltaFromGoal = projectedWithSlider - goal;

  return {
    course,
    bankedPoints,
    gradedWeight,
    lostWeight,
    hypotheticalPoints,
    hypotheticalWeight,
    hypotheticalItems,
    remainingOtherWeight,
    totalListedWeight,
    weightDelta,
    hasWeightWarning,
    whatIfTarget: sliderPct,
    projectedWithSlider,
    floorFinal,
    ceilingFinal,
    goal,
    deltaFromGoal,
  };
}

export function parseBatchGradeLines(rawText, { deliverables = [], courses = [] } = {}) {
  const lines = String(rawText || '').split('\n');
  const matched = [];
  const ambiguous = [];
  const unmatched = [];

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    const m = trimmed.match(/^(.+?)\s*(?:[:=\t,]|(?:\s+-\s+))\s*(-?\d+(?:\.\d+)?)\s*%?$/);
    if (!m) {
      unmatched.push({
        lineNumber: idx + 1,
        rawLine: trimmed,
        label: trimmed,
        score: null,
        reason: 'Format should be "Course / Deliverable: Score"',
      });
      return;
    }

    const label = m[1].trim();
    const score = Number(m[2]);
    if (Number.isNaN(score) || score < 0 || score > 110) {
      unmatched.push({
        lineNumber: idx + 1,
        rawLine: trimmed,
        label,
        score,
        reason: 'Grade must be between 0 and 110',
      });
      return;
    }

    const preferredCourseCode = resolveCourseCode(courses, label);
    const res = findDeliverableCandidates(deliverables, courses, label, {
      preferredCourseCode,
      mode: 'record_grade',
    });

    const matchesAllUnknownTokens = (deliv) => {
      if (!deliv) return false;
      const meta = (courses || []).find((c) => c.code === deliv.course) || { nickname: deliv.course, name: deliv.course };
      const hay = `${deliv.course} ${meta.nickname} ${meta.name} ${deliv.title}`.toLowerCase();
      const extraTokens = normalizeSearchTokens(label).filter(
        (t) =>
          !resolveCourseCode(courses, t) &&
          !/^(exams?|examinations?|finals?|midterms?|tests?|quiz(?:zes)?|homeworks?|hw|mylab|assignments?|assn|papers?|essays?|reflections?|discussions?|presentations?|projects?|proposals?|interviews?|tasks?|course|class)$/i.test(t)
      );
      return extraTokens.every((t) => hay.includes(t));
    };

    if (res.status === 'matched' && res.deliverable && matchesAllUnknownTokens(res.deliverable)) {
      matched.push({
        lineNumber: idx + 1,
        rawLine: trimmed,
        label,
        score,
        deliverable: res.deliverable,
      });
    } else if (res.status === 'ambiguous' && res.candidates.length > 0 && res.candidates.some(matchesAllUnknownTokens)) {
      ambiguous.push({
        lineNumber: idx + 1,
        rawLine: trimmed,
        label,
        score,
        candidates: res.candidates.filter(matchesAllUnknownTokens),
      });
    } else {
      unmatched.push({
        lineNumber: idx + 1,
        rawLine: trimmed,
        label,
        score,
        reason: 'No matching deliverable found',
      });
    }
  });

  return { matched, ambiguous, unmatched };
}

export function solveTargetScoreNeeded({
  course,
  deliverables,
  targetDeliverable,
  desiredFinal,
  whatIfTarget = 80,
}) {
  if (!course || !targetDeliverable) return null;
  const items = (deliverables || []).filter((d) => d.course === course.code);
  const targetWeight = Number(targetDeliverable.weight) || 0;
  if (targetWeight <= 0) return null;

  let bankedPoints = 0;
  let remainingOtherWeight = 0;

  for (const d of items) {
    const w = Number(d.weight) || 0;
    if (Number(d.id) === Number(targetDeliverable.id)) continue;
    if (d.status === 'Graded' && d.grade !== null && d.grade !== '' && !Number.isNaN(Number(d.grade))) {
      bankedPoints += (Number(d.grade) / 100) * w;
    } else if (d.status !== 'Lost Grade') {
      remainingOtherWeight += w;
    }
  }

  const targetFinal = Number(desiredFinal || course.goal || 80);
  const sliderPct = Number(whatIfTarget) || 80;
  const otherSliderGain = (sliderPct / 100) * remainingOtherWeight;
  const neededAtSlider = ((targetFinal - bankedPoints - otherSliderGain) / targetWeight) * 100;
  const neededBestCase = ((targetFinal - bankedPoints - remainingOtherWeight) / targetWeight) * 100;
  const neededWorstCase = ((targetFinal - bankedPoints) / targetWeight) * 100;

  return {
    course,
    targetDeliverable,
    desiredFinal: targetFinal,
    whatIfTarget: sliderPct,
    remainingOtherWeight,
    neededAtSlider,
    neededBestCase,
    neededWorstCase,
    achievableWithSlider: neededAtSlider <= 100,
    achievableAtBest: neededBestCase <= 100,
  };
}

export function applyQcAction(state, action) {
  if (!state || !action || !action.type) {
    return { applied: false, summary: null, activeCourseCode: null };
  }

  const { courses = [], deliverables = [], personalGoals = [], studyBlocks = [] } = state;

  switch (action.type) {
    case 'mark_deliverable_status': {
      const validStatuses = ['Not Started', 'In Progress', 'Submitted', 'Graded', 'Overdue', 'Lost Grade'];
      const nextStatus = validStatuses.includes(action.status) ? action.status : 'Submitted';
      let target = null;
      if (action.id !== undefined && action.id !== null) {
        target = deliverables.find((d) => Number(d.id) === Number(action.id));
      }
      if (!target) {
        const inferredCourse = resolveCourseCode(courses, action.courseCode || action.query) || action.preferredCourseCode || null;
        const match = findDeliverableCandidates(deliverables, courses, action.query || action.title || '', {
          preferredCourseCode: inferredCourse,
          mode: 'mark_status',
        });
        target = match.deliverable || match.candidates[0] || null;
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.status = nextStatus;
      if (nextStatus !== 'Graded') {
        target.grade = null;
      }
      return {
        applied: true,
        summary: `Marked ${target.course} — ${target.title} as ${nextStatus}`,
        activeCourseCode: target.course,
        deliverable: target,
      };
    }

    case 'record_grade': {
      const score = Number(action.grade);
      if (Number.isNaN(score) || score < 0 || score > 110) {
        return { applied: false, summary: null, activeCourseCode: null };
      }
      let target = null;
      if (action.id !== undefined && action.id !== null) {
        target = deliverables.find((d) => Number(d.id) === Number(action.id));
      }
      if (!target) {
        const inferredCourse = resolveCourseCode(courses, action.courseCode || action.query) || action.preferredCourseCode || null;
        const match = findDeliverableCandidates(deliverables, courses, action.query || action.title || '', {
          preferredCourseCode: inferredCourse,
          mode: 'record_grade',
        });
        target = match.deliverable || match.candidates[0] || null;
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.grade = score;
      target.status = 'Graded';
      return {
        applied: true,
        summary: `Recorded ${score}% for ${target.course} — ${target.title}`,
        activeCourseCode: target.course,
        deliverable: target,
      };
    }

    case 'update_deliverable': {
      const target = deliverables.find((d) => Number(d.id) === Number(action.id));
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      const validStatuses = ['Not Started', 'In Progress', 'Submitted', 'Graded', 'Overdue', 'Lost Grade'];
      if (action.course && courses.some((c) => c.code === action.course)) target.course = action.course;
      if (typeof action.title === 'string' && action.title.trim()) target.title = action.title.trim();
      if (action.week !== undefined) target.week = Math.min(14, Math.max(1, Number(action.week) || target.week));
      if (typeof action.due === 'string' && action.due.trim()) target.due = action.due.trim();
      if (action.weight !== undefined && !Number.isNaN(Number(action.weight))) {
        target.weight = Math.max(0, Math.min(100, Number(action.weight)));
      }
      const hasGrade = action.grade !== '' && action.grade !== null && action.grade !== undefined && !Number.isNaN(Number(action.grade));
      if (hasGrade) {
        target.grade = Math.max(0, Math.min(110, Number(action.grade)));
        target.status = validStatuses.includes(action.status) && action.status === 'Graded' ? 'Graded' : 'Graded';
      } else {
        target.grade = null;
        if (validStatuses.includes(action.status)) {
          target.status = action.status === 'Graded' ? 'Submitted' : action.status;
        }
      }
      if (typeof action.draftUrl === 'string') target.draftUrl = action.draftUrl.trim();
      if (typeof action.draftNotes === 'string') target.draftNotes = action.draftNotes.trim();
      if (action.outline !== undefined) target.outline = action.outline;
      return {
        applied: true,
        summary: `Updated ${target.course} — ${target.title}`,
        activeCourseCode: target.course,
        deliverable: target,
      };
    }

    case 'update_deliverable_notes': {
      let target = null;
      if (action.id !== undefined && action.id !== null) {
        target = deliverables.find((d) => Number(d.id) === Number(action.id));
      }
      if (!target && (action.query || action.title)) {
        const inferredCourse = resolveCourseCode(courses, action.courseCode || action.query) || null;
        const match = findDeliverableCandidates(deliverables, courses, action.query || action.title || '', {
          preferredCourseCode: inferredCourse,
        });
        target = match.deliverable || match.candidates[0] || null;
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      if (typeof action.draftUrl === 'string') target.draftUrl = action.draftUrl.trim();
      if (typeof action.draftNotes === 'string') {
        target.draftNotes = action.append && target.draftNotes
          ? `${target.draftNotes}\n${action.draftNotes.trim()}`.slice(0, 2000)
          : action.draftNotes.trim().slice(0, 2000);
      }
      if (action.outline && typeof action.outline === 'object') {
        target.outline = action.outline;
      }
      return {
        applied: true,
        summary: `Saved draft notes for ${target.course} — ${target.title}`,
        activeCourseCode: target.course,
        deliverable: target,
      };
    }

    case 'delete_deliverable': {
      const idx = deliverables.findIndex((d) => Number(d.id) === Number(action.id));
      if (idx === -1) return { applied: false, summary: null, activeCourseCode: null };
      const [removed] = deliverables.splice(idx, 1);
      return {
        applied: true,
        summary: `Deleted ${removed.course} — ${removed.title}`,
        activeCourseCode: removed.course,
        deliverable: removed,
      };
    }

    case 'add_todo': {
      const title = String(action.title || '').trim();
      if (!title) return { applied: false, summary: null, activeCourseCode: null };
      const goal = {
        id: Date.now() + Math.floor(Math.random() * 1000),
        title,
        category: action.category || 'Priority',
        done: false,
      };
      personalGoals.unshift(goal);
      return {
        applied: true,
        summary: `Added to-do: "${title}"`,
        activeCourseCode: null,
        goal,
      };
    }

    case 'toggle_todo': {
      let target = null;
      if (action.id !== undefined && action.id !== null) {
        target = personalGoals.find((g) => Number(g.id) === Number(action.id));
      }
      if (!target && action.query) {
        const q = String(action.query).toLowerCase().trim();
        target = personalGoals.find((g) => g.title.toLowerCase().includes(q));
        if (!target) {
          const qTokens = q.split(/\s+/).filter((t) => t.length > 2);
          if (qTokens.length) {
            target = personalGoals.find((g) => qTokens.every((tok) => g.title.toLowerCase().includes(tok)));
          }
        }
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.done = typeof action.done === 'boolean' ? action.done : !target.done;
      if (target.recurringMonthly) {
        const now = new Date();
        target.completedMonth = target.done
          ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
          : '';
      }
      return {
        applied: true,
        summary: `${target.done ? 'Completed' : 'Reopened'} to-do: "${target.title}"`,
        activeCourseCode: null,
        goal: target,
      };
    }

    case 'update_course_goal': {
      const code = resolveCourseCode(courses, action.courseCode) || action.courseCode;
      const c = courses.find((x) => x.code === code);
      const goalVal = Number(action.goal);
      if (!c || Number.isNaN(goalVal)) return { applied: false, summary: null, activeCourseCode: null };
      c.goal = Math.min(100, Math.max(50, goalVal));
      return {
        applied: true,
        summary: `Updated ${c.code} target goal to ${c.goal}%`,
        activeCourseCode: c.code,
        course: c,
      };
    }

    case 'add_study_block': {
      const title = String(action.title || '').trim();
      if (!title) return { applied: false, summary: null, activeCourseCode: null };
      const code =
        resolveCourseCode(courses, action.courseCode || title) ||
        courses[0]?.code ||
        'HUMA1012';
      const date = String(action.date || '').trim() || new Date().toISOString().slice(0, 10);
      const block = {
        id: Date.now() + Math.floor(Math.random() * 1000),
        course: code,
        title,
        date,
        done: false,
      };
      if (Array.isArray(state.studyBlocks)) {
        state.studyBlocks.unshift(block);
      } else {
        studyBlocks.unshift(block);
      }
      return {
        applied: true,
        summary: `Scheduled study block for ${code}: "${title}" on ${date}`,
        activeCourseCode: code,
        studyBlock: block,
      };
    }

    case 'toggle_study_block': {
      let target = null;
      if (action.id !== undefined && action.id !== null) {
        target = studyBlocks.find((b) => Number(b.id) === Number(action.id));
      }
      if (!target) {
        const q = String(action.query || '').toLowerCase();
        const courseHint = resolveCourseCode(courses, action.courseCode || q);
        target =
          studyBlocks.find(
            (b) =>
              (!courseHint || b.course === courseHint) &&
              (!q || b.title.toLowerCase().includes(q) || (!b.done && courseHint && b.course === courseHint))
          ) || studyBlocks.find((b) => !b.done && (!courseHint || b.course === courseHint));
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.done = typeof action.done === 'boolean' ? action.done : !target.done;
      return {
        applied: true,
        summary: `${target.done ? 'Completed' : 'Reopened'} study block: "${target.title}"`,
        activeCourseCode: target.course,
        studyBlock: target,
      };
    }

    default:
      return { applied: false, summary: null, activeCourseCode: null };
  }
}

export const VOICE_PERSONAS = [
  {
    id: 'scarlett',
    name: 'Scarlett',
    accentLabel: 'British',
    label: 'Scarlett — British (Composed & Poised)',
    tagline: 'British • Smooth, poised & effortlessly composed',
    pitch: 1.00,
    rate: 0.95,
    slotIndex: 0,
    langPrefixes: ['en-GB', 'en_GB'],
    nameAccentRegex: /\b(uk|british|great britain|united kingdom)\b/i,
    preferredVoiceTokens: [
      'Libby Online',
      'Martha',
      'Stephanie',
      'Google UK English Female',
      'Sonia Online',
      'Serena (Enhanced)',
      'Serena',
      'Kate (Enhanced)',
      'Kate',
      'Libby',
      'Hazel',
      'Amy',
      'Emma',
    ],
    previewLine:
      'Evening, Colin. Scarlett here — your schedule is queued up and ready whenever you are.',
    replyStyle: {
      gradeReply: (score, courseName, title, extra) =>
        `Recorded ${score}% on ${courseName} ${title}.${extra ? ` ${extra}` : ' Your averages have been updated.'}`,
      submitReply: (courseName, title) =>
        `Done, Colin. ${courseName} ${title} is marked submitted and your schedule is updated.`,
      todoReply: (task) => `Added "${task}" to your priority to-do list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have ${banked} banked points with an average of ${avgText}, tracking for ${projected}% against your ${goal}% target. ${
          nextItem
            ? `Next up is ${nextItem.title}, worth ${nextItem.weight}%, due ${nextItem.due}.`
            : `All deliverables for this course are accounted for.`
        }`,
      upcomingReply: (listText) => `Here is what is coming up next — ${listText}.`,
      emptyScheduleReply: () => `There are no open deliverables remaining on your schedule.`,
      overviewReply: (week, openCount) =>
        `We are in Week ${week} with ${openCount} open items left across your five courses. Ask about any grade, run a final grade what-if, or log a score.`,
      missPrompt:
        'I did not quite catch that. Ask about your grades, run a what-if calculation, or tell me a score to record.',
    },
  },
  {
    id: 'camille',
    name: 'Camille',
    accentLabel: 'French-English',
    label: 'Camille — French-English (Chic & Assured)',
    tagline: 'French-English • Smooth, understated & assured',
    pitch: 1.01,
    rate: 0.93,
    slotIndex: 1,
    langPrefixes: ['fr-FR', 'fr_FR', 'fr-CA', 'fr_CA', 'fr'],
    nameAccentRegex: /\b(french|français|france|canada.*french)\b/i,
    preferredVoiceTokens: [
      'Denise Online',
      'Eloise Online',
      'Vivienne Online',
      'Google français',
      'Amelie',
      'Audrey',
      'Virginie',
      'Hortense',
      'Julie',
      'Céline',
      'Chantal',
      'Aurelie',
    ],
    previewLine:
      'Bonsoir, Colin. Camille here — tell me which course or deadline you want to check first.',
    replyStyle: {
      gradeReply: (score, courseName, title, extra) =>
        `Noted — ${score}% recorded for ${courseName} ${title}.${extra ? ` ${extra}` : ' Your projection is updated.'}`,
      submitReply: (courseName, title) =>
        `Voila, Colin — ${courseName} ${title} is now marked submitted.`,
      todoReply: (task) => `Added "${task}" to your priority list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have banked ${banked} points with a ${avgText} average, projecting ${projected}% toward your ${goal}% goal. ${
          nextItem
            ? `Next due is ${nextItem.title} at ${nextItem.weight}% on ${nextItem.due}.`
            : `All deliverables in this course are complete.`
        }`,
      upcomingReply: (listText) => `Your next priorities on the board — ${listText}.`,
      emptyScheduleReply: () => `Your schedule is completely clear — no open deliverables remain.`,
      overviewReply: (week, openCount) =>
        `It is Week ${week}, with ${openCount} deliverables open across five courses. Ask about your grades, test a what-if scenario, or log a score.`,
      missPrompt:
        'Pardon, Colin — I missed that. Ask about a grade, run a final projection, or log an assignment score.',
    },
  },
  {
    id: 'sienna',
    name: 'Sienna',
    accentLabel: 'Australian',
    label: 'Sienna — Australian (Direct & Crisp)',
    tagline: 'Australian • Bright, direct & no-nonsense',
    pitch: 1.02,
    rate: 0.98,
    slotIndex: 2,
    langPrefixes: ['en-AU', 'en_AU', 'en-NZ', 'en_NZ'],
    nameAccentRegex: /\b(australia|australian|new zealand)\b/i,
    preferredVoiceTokens: [
      'Natasha Online',
      'Hayley Online',
      'Karen (Enhanced)',
      'Karen',
      'Catherine',
      'Matilda',
      'Google Australian',
      'Lee',
    ],
    previewLine:
      'Hey Colin, Sienna here. Tell me what needs updating and we will get straight to it.',
    replyStyle: {
      gradeReply: (score, courseName, title, extra) =>
        `Locked in ${score}% for ${courseName} ${title}.${extra ? ` ${extra}` : ' Your standing is updated.'}`,
      submitReply: (courseName, title) =>
        `Sorted — ${courseName} ${title} is marked submitted on your schedule.`,
      todoReply: (task) => `Done — "${task}" has been added to your priority list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `For ${nickname}, you have banked ${banked} points, averaging ${avgText}, and tracking for ${projected}% against a ${goal}% goal. ${
          nextItem
            ? `Up next is ${nextItem.title}, ${nextItem.weight}%, due ${nextItem.due}.`
            : `Every item for this course is already wrapped up.`
        }`,
      upcomingReply: (listText) => `Here are your next three priorities — ${listText}.`,
      emptyScheduleReply: () => `Zero open deliverables left on the schedule, Colin.`,
      overviewReply: (week, openCount) =>
        `Week ${week} right now with ${openCount} open tasks across five courses. Ask for a grade breakdown, forecast an exam score, or log a mark.`,
      missPrompt:
        'Did not quite catch that. Ask how a class is tracking, test an exam score, or log a grade.',
    },
  },
  {
    id: 'madison',
    name: 'Madison',
    accentLabel: 'American',
    label: 'Madison — American (Sharp & Executive)',
    tagline: 'American • Crisp, energetic & to the point',
    pitch: 1.01,
    rate: 0.99,
    slotIndex: 3,
    langPrefixes: ['en-US', 'en_US', 'en-CA', 'en_CA'],
    nameAccentRegex: /\b(us|u\.s\.|united states|american|canada)\b/i,
    preferredVoiceTokens: [
      'Aria Online',
      'Jenny Online',
      'Michelle Online',
      'Ava (Enhanced)',
      'Samantha (Enhanced)',
      'Google US English',
      'Samantha',
      'Ava',
      'Zira',
      'Victoria',
      'Allison',
    ],
    previewLine:
      'Hey Colin, Madison here. Ready whenever you want to review grades, deadlines, or your schedule.',
    replyStyle: {
      gradeReply: (score, courseName, title, extra) =>
        `Updated — ${score}% logged for ${courseName} ${title}.${extra ? ` ${extra}` : ''}`,
      submitReply: (courseName, title) =>
        `Got it — ${courseName} ${title} is marked submitted and your tracker is refreshed.`,
      todoReply: (task) => `Added "${task}" to your priority to-do list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have banked ${banked} points with a ${avgText} average, projecting ${projected}% versus your ${goal}% goal. ${
          nextItem
            ? `Next deliverable is ${nextItem.title} at ${nextItem.weight}%, due ${nextItem.due}.`
            : `All deliverables for this course are finished.`
        }`,
      upcomingReply: (listText) => `Top three deadlines on deck — ${listText}.`,
      emptyScheduleReply: () => `No open deliverables remaining on your board.`,
      overviewReply: (week, openCount) =>
        `Week ${week}, with ${openCount} open deliverables across five courses. Ask for your grades, test a what-if final score, or log a mark.`,
      missPrompt:
        'Catch me one more time — ask about your grades, run a forecast, or tell me a score to record.',
    },
  },
];

export const BRITISH_VOICE_PERSONAS = VOICE_PERSONAS;

const MALE_VOICE_RE =
  /\b(male|daniel|ryan|oliver|arthur|george|thomas|alfie|guy|christopher|eric|andrew|brian|david|mark|alex|fred|bruce|ralph|aaron|gordon|william|james|henri|paul|nicolas|remy|antoine|alain|claude|louis|liam|connor|jack)\b/i;

const FEMALE_VOICE_RE =
  /\b(female|sonia|libby|maisie|serena|kate|martha|stephanie|hazel|fiona|amy|emma|samantha|victoria|karen|moira|tessa|aria|jenny|ava|zira|susan|catherine|denise|eloise|vivienne|amelie|audrey|virginie|hortense|julie|celine|chantal|natasha|hayley|matilda|michelle|allison)\b/i;

export function getVoicePersona(personaId) {
  return VOICE_PERSONAS.find((p) => p.id === personaId) || VOICE_PERSONAS[0];
}

function rankVoiceCandidate(voice, persona) {
  const name = String(voice?.name || '');
  const lang = String(voice?.lang || '').toLowerCase().replace('_', '-');
  let score = 0;

  if (persona?.langPrefixes?.some((p) => lang === p.toLowerCase().replace('_', '-'))) {
    score += 140;
  } else if (persona?.langPrefixes?.some((p) => lang.startsWith(p.toLowerCase().split(/[-_]/)[0]))) {
    score += 95;
  } else if (lang.startsWith('en')) {
    score += 30;
  }

  if (persona?.nameAccentRegex?.test(name)) score += 60;
  if (FEMALE_VOICE_RE.test(name)) score += 45;
  if (/natural|neural|online|enhanced|premium|google/i.test(name)) score += 25;
  if (MALE_VOICE_RE.test(name)) score -= 180;
  return score;
}

function voiceMatchesPersonaAccent(voice, persona) {
  const lang = String(voice?.lang || '').toLowerCase().replace('_', '-');
  const name = String(voice?.name || '');
  return (
    persona.langPrefixes.some((prefix) => {
      const norm = prefix.toLowerCase().replace('_', '-');
      return norm.includes('-') ? lang === norm : lang === norm || lang.startsWith(`${norm}-`);
    }) || Boolean(persona.nameAccentRegex?.test(name))
  );
}

export function selectBrowserVoiceForPersona(voices, personaId = 'scarlett') {
  const result = resolveVoiceSelection(voices, personaId);
  return result.voice;
}

function resolveVoiceSelection(voices, personaId = 'scarlett') {
  const list = Array.isArray(voices) ? voices.filter(Boolean) : [];
  if (!list.length) return { voice: null, accentMatched: false };

  const targetPersona = getVoicePersona(personaId);
  const nonMale = list.filter((v) => !MALE_VOICE_RE.test(String(v.name || '')));
  const candidatePool = nonMale.length ? nonMale : list;

  const findTokenMatch = (pool, tokens) => {
    for (const tok of tokens) {
      const hit = pool.find((v) => String(v.name || '').toLowerCase().includes(tok.toLowerCase()));
      if (hit) return hit;
    }
    return null;
  };

  const claimed = new Set();
  const resolvedByPersona = new Map();

  for (const p of VOICE_PERSONAS) {
    const regionalPool = candidatePool
      .filter((v) => voiceMatchesPersonaAccent(v, p))
      .sort((a, b) => rankVoiceCandidate(b, p) - rankVoiceCandidate(a, p));

    if (regionalPool.length) {
      const preferred = findTokenMatch(regionalPool, p.preferredVoiceTokens);
      const chosen =
        preferred && !claimed.has(preferred.name)
          ? preferred
          : regionalPool.find((v) => !claimed.has(v.name)) || regionalPool[0];
      if (chosen) {
        claimed.add(chosen.name);
        resolvedByPersona.set(p.id, { voice: chosen, accentMatched: true });
      }
    }
  }

  if (resolvedByPersona.has(targetPersona.id)) {
    return resolvedByPersona.get(targetPersona.id);
  }

  const englishFallbackPool = candidatePool
    .filter((v) => /^en/i.test(String(v.lang || '')))
    .sort((a, b) => rankVoiceCandidate(b, targetPersona) - rankVoiceCandidate(a, targetPersona));
  const fallbackPool = englishFallbackPool.length ? englishFallbackPool : candidatePool;

  const unclaimed = fallbackPool.find((v) => !claimed.has(v.name));
  const chosenFallback =
    unclaimed ||
    findTokenMatch(fallbackPool, targetPersona.preferredVoiceTokens) ||
    fallbackPool[targetPersona.slotIndex % fallbackPool.length] ||
    list[0];

  return { voice: chosenFallback || null, accentMatched: false };
}

export function buildSpeechProfile(voices, personaId = 'scarlett') {
  const persona = getVoicePersona(personaId);
  const { voice, accentMatched } = resolveVoiceSelection(voices, persona.id);
  return {
    persona,
    voice,
    accentMatched,
    lang: voice?.lang || persona.langPrefixes[0] || 'en-GB',
    pitch: persona.pitch,
    rate: persona.rate,
  };
}

/**
 * Splits long replies / briefings into iOS Safari WebKit-safe chunks (<= maxChunkLength)
 * so speechSynthesis never hangs silently on long utterances.
 */
export function splitSpeechIntoChunks(text, maxChunkLength = 155) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkLength) return [clean];

  const sentences = (clean.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) || [clean])
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks = [];
  let current = '';

  const pushOversized = (part) => {
    const words = part.split(/\s+/);
    let buf = '';
    for (const w of words) {
      if (!buf) {
        buf = w;
      } else if (`${buf} ${w}`.length <= maxChunkLength) {
        buf = `${buf} ${w}`;
      } else {
        chunks.push(buf);
        buf = w;
      }
    }
    if (buf) chunks.push(buf);
  };

  for (const s of sentences) {
    if (s.length > maxChunkLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      // Split gently on em-dashes/semicolons without regex lookbehinds
      const subParts = (s.match(/[^;—–]+[;—–]?(?:\s|$)|[^;—–]+$/g) || [s])
        .map((x) => x.trim())
        .filter(Boolean);
      for (const sp of subParts) {
        if (sp.length <= maxChunkLength) {
          if (!current) current = sp;
          else if (`${current} ${sp}`.length <= maxChunkLength) current = `${current} ${sp}`;
          else {
            chunks.push(current);
            current = sp;
          }
        } else {
          if (current) {
            chunks.push(current);
            current = '';
          }
          pushOversized(sp);
        }
      }
      continue;
    }

    if (!current) {
      current = s;
    } else if (`${current} ${s}`.length <= maxChunkLength) {
      current = `${current} ${s}`;
    } else {
      chunks.push(current);
      current = s;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

function formatCandidateList(candidates, courses) {
  return candidates
    .map((d, idx) => {
      const meta = (courses || []).find((c) => c.code === d.course) || { nickname: d.course };
      return `${idx + 1}) ${meta.nickname} ${d.title} (${d.weight}%, due ${formatDueShort(d.due)})`;
    })
    .join(', ');
}

function formatForecastReply(forecast) {
  const {
    course,
    hypotheticalItems,
    remainingOtherWeight,
    totalListedWeight,
    weightDelta,
    hasWeightWarning,
    whatIfTarget,
    projectedWithSlider,
    floorFinal,
    ceilingFinal,
    goal,
    deltaFromGoal,
  } = forecast;

  const itemSummary = hypotheticalItems
    .map((h) => `${h.score}% on ${h.deliverable.title} (${h.deliverable.weight}%)`)
    .join(' and ');

  const goalNote =
    deltaFromGoal >= 0
      ? `${Math.abs(deltaFromGoal).toFixed(1)} points above your ${goal}% goal`
      : `${Math.abs(deltaFromGoal).toFixed(1)} points below your ${goal}% goal`;

  const weightNote = hasWeightWarning
    ? ` Note: ${course.nickname} listed deliverables total ${totalListedWeight.toFixed(1)}% (${weightDelta > 0 ? '+' : ''}${weightDelta.toFixed(1)}% vs 100%).`
    : '';

  if (remainingOtherWeight <= 0.01) {
    return `With ${itemSummary} in ${course.nickname}, your final grade would be ${projectedWithSlider.toFixed(
      1
    )}% (${goalNote}), with no other ungraded coursework remaining.${weightNote}`;
  }

  return `If you get ${itemSummary} in ${course.nickname} and average ${whatIfTarget}% across the remaining ${remainingOtherWeight.toFixed(
    1
  )}% of open work, your projected final grade is ${projectedWithSlider.toFixed(
    1
  )}% (${goalNote}). Your full final grade range across that remaining work is ${floorFinal.toFixed(
    1
  )}% floor to ${ceilingFinal.toFixed(1)}% ceiling.${weightNote}`;
}

function resolvePendingCandidateReply(replyText, candidates, courses) {
  const lower = String(replyText || '').toLowerCase().trim();
  if (!candidates?.length) return null;

  if (/\b(cancel|never\s*mind|nevermind|forget\s*it|skip|stop)\b/i.test(lower)) {
    return { cancelled: true, deliverable: null };
  }

  // Ordinal / explicit index ("first", "1", "the second one", "last")
  if (/\b(first|1st|earliest)\b/i.test(lower) || lower === '1') {
    return { cancelled: false, deliverable: candidates[0] };
  }
  if ((/\b(second|2nd)\b/i.test(lower) || lower === '2') && candidates[1]) {
    return { cancelled: false, deliverable: candidates[1] };
  }
  if ((/\b(third|3rd)\b/i.test(lower) || lower === '3') && candidates[2]) {
    return { cancelled: false, deliverable: candidates[2] };
  }
  if ((/\b(fourth|4th)\b/i.test(lower) || lower === '4') && candidates[3]) {
    return { cancelled: false, deliverable: candidates[3] };
  }
  if (/\blast\b/i.test(lower)) {
    return { cancelled: false, deliverable: candidates[candidates.length - 1] };
  }

  // Due date or title/course match among candidates
  const byCourse = resolveCourseCode(courses, lower);
  const subQuery = normalizeSearchTokens(lower);
  const numTokens = extractItemNumbersAndVariants(lower);

  let best = null;
  let bestScore = 0;
  let ties = 0;

  for (const c of candidates) {
    const meta = (courses || []).find((x) => x.code === c.course) || { nickname: c.course, name: c.course };
    const dueShort = formatDueShort(c.due).toLowerCase();
    const hay = `${c.course} ${meta.nickname} ${c.title} ${dueShort} ${c.due}`.toLowerCase();
    let s = 0;
    if (byCourse && c.course === byCourse) s += 8;
    for (const nt of numTokens) {
      if (new RegExp(`\\b${nt}\\b`, 'i').test(hay)) s += 16;
    }
    for (const tok of subQuery) {
      if (hay.includes(tok)) s += 6;
    }
    if (s > bestScore) {
      bestScore = s;
      best = c;
      ties = 1;
    } else if (s === bestScore && s > 0) {
      ties++;
    }
  }

  if (best && ties === 1) {
    return { cancelled: false, deliverable: best };
  }
  return null;
}

function buildGradeRecordExtra(course, deliverables, whatIfTarget) {
  if (!course) return '';
  const m = computeCourseMetrics(course.code, deliverables, whatIfTarget);
  const avgTxt = m.currentAvg !== null ? `${m.currentAvg.toFixed(1)}%` : 'pending';
  return `${course.nickname} average is now ${avgTxt}, projecting ${m.projectedFinal.toFixed(1)}% vs your ${course.goal}% goal.`;
}

function inspectSingleDeliverableReply(d, course, style) {
  const nick = course?.nickname || d.course;
  if (d.status === 'Graded' && d.grade !== null && !Number.isNaN(Number(d.grade))) {
    const earned = ((Number(d.grade) / 100) * Number(d.weight)).toFixed(2);
    return `You got ${d.grade}% on ${nick} ${d.title} (worth ${d.weight}%, contributing ${earned} points).`;
  }
  if (d.status === 'Submitted') {
    return `${nick} ${d.title} (${d.weight}%) is marked submitted and awaiting a grade.`;
  }
  if (d.status === 'Lost Grade') {
    return `${nick} ${d.title} (${d.weight}%) is recorded as a lost grade (0 points).`;
  }
  return `${nick} ${d.title} (${d.weight}%) is currently ${d.status}, due ${formatDueShort(d.due)}, with no grade logged yet.`;
}

export function parseLocalVoiceCommand(
  text,
  state,
  context = {
    lastCourseCode: null,
    lastDeliverableId: null,
    lastHypothetical: null,
    pendingDisambiguation: null,
    whatIfTarget: 80,
    personaId: 'scarlett',
  }
) {
  const clean = String(text || '').trim();
  const lower = clean.toLowerCase();
  const { courses = [], deliverables = [], termConfig = { currentWeek: 12 } } = state || {};
  const whatIfTarget = context.whatIfTarget ?? 80;
  const persona = getVoicePersona(context.personaId);
  const style = persona.replyStyle;

  if (!clean) {
    return {
      reply: style.missPrompt,
      actions: [],
      nextContext: context,
    };
  }

  // 0. Resolve pending disambiguation turn if active
  if (context.pendingDisambiguation?.candidateIds?.length) {
    const pending = context.pendingDisambiguation;
    const candidates = pending.candidateIds
      .map((id) => deliverables.find((d) => Number(d.id) === Number(id)))
      .filter(Boolean);

    const resolved = resolvePendingCandidateReply(clean, candidates, courses);
    if (resolved?.cancelled) {
      return {
        reply: 'No problem — cancelled that selection. What else would you like to check?',
        actions: [],
        nextContext: { ...context, pendingDisambiguation: null },
      };
    }

    if (resolved?.deliverable) {
      const target = resolved.deliverable;
      const meta = courses.find((c) => c.code === target.course) || { nickname: target.course, goal: 80 };

      if (pending.intent === 'record_grade') {
        const res = applyQcAction(state, {
          type: 'record_grade',
          id: target.id,
          grade: pending.score,
        });
        if (res.applied) {
          const extra = buildGradeRecordExtra(meta, deliverables, whatIfTarget);
          return {
            reply: style.gradeReply(pending.score, meta.nickname, target.title, extra),
            actions: [{ type: 'record_grade', id: target.id, grade: pending.score }],
            nextContext: {
              ...context,
              lastCourseCode: target.course,
              lastDeliverableId: target.id,
              pendingDisambiguation: null,
            },
          };
        }
      }

      if (pending.intent === 'forecast_grade') {
        const scenarios = [{ deliverableId: target.id, score: pending.score }];
        const forecast = forecastCourseGrade({
          course: meta,
          deliverables,
          scenarios,
          whatIfTarget,
        });
        return {
          reply: formatForecastReply(forecast),
          actions: [],
          nextContext: {
            ...context,
            lastCourseCode: target.course,
            lastDeliverableId: target.id,
            lastHypothetical: { courseCode: target.course, scenarios },
            pendingDisambiguation: null,
          },
        };
      }

      if (pending.intent === 'target_needed') {
        const solved = solveTargetScoreNeeded({
          course: meta,
          deliverables,
          targetDeliverable: target,
          desiredFinal: pending.desiredFinal || meta.goal,
          whatIfTarget,
        });
        const needStr = solved.achievableWithSlider
          ? `${Math.max(0, solved.neededAtSlider).toFixed(1)}%`
          : `${solved.neededAtSlider.toFixed(1)}% (over 100%)`;
        return {
          reply: `To finish ${meta.nickname} with ${solved.desiredFinal}%, you need ${needStr} on ${target.title} (${target.weight}%), assuming ${whatIfTarget}% on other open items (best-case ${Math.max(
            0,
            solved.neededBestCase
          ).toFixed(1)}% if you score 100% on everything else).`,
          actions: [],
          nextContext: {
            ...context,
            lastCourseCode: target.course,
            lastDeliverableId: target.id,
            pendingDisambiguation: null,
          },
        };
      }

      if (pending.intent === 'mark_status') {
        const res = applyQcAction(state, {
          type: 'mark_deliverable_status',
          id: target.id,
          status: pending.status || 'Submitted',
        });
        if (res.applied) {
          return {
            reply: style.submitReply(meta.nickname, target.title),
            actions: [{ type: 'mark_deliverable_status', id: target.id, status: pending.status || 'Submitted' }],
            nextContext: {
              ...context,
              lastCourseCode: target.course,
              lastDeliverableId: target.id,
              pendingDisambiguation: null,
            },
          };
        }
      }

      if (pending.intent === 'inspect_grade') {
        return {
          reply: inspectSingleDeliverableReply(target, meta, style),
          actions: [],
          nextContext: {
            ...context,
            lastCourseCode: target.course,
            lastDeliverableId: target.id,
            pendingDisambiguation: null,
          },
        };
      }
    }
    // If user typed a brand-new full command instead of answering, drop stale pending state and parse fresh
  }

  const baseContext = { ...context, pendingDisambiguation: null };
  const explicitCourse = resolveCourseCode(courses, clean);
  const activeCourseCode = explicitCourse || context.lastCourseCode || null;

  // 1. Future Grade Forecasting ("what would my final grade be if I get 90 on the exam in math?",
  //    "if I get 85 on the math final, what will I finish with?", follow-up "what if I get 95 instead?")
  const isForecastFollowup =
    Boolean(context.lastHypothetical?.scenarios?.length) &&
    /\b(what if|how about|instead|what about)\b/i.test(lower) &&
    /\b(\d+(?:\.\d+)?)\b/.test(lower) &&
    !/\b(got|scored|record|log)\b/i.test(lower);

  const forecastIntentRe =
    /\b(what\s+would\s+my\s+(?:final\s+)?grade\s+be|what\s+(?:will|would)\s+i\s+(?:finish|end\s+up|get)\s+with|if\s+i\s+(?:get|got|score|scored)\s+\d+|suppose\s+i\s+(?:get|score)|forecast|predict|project)\b/i;

  if (forecastIntentRe.test(lower) || isForecastFollowup) {
    // Handle multi-item follow-up or fresh hypothetical
    const scoreMatches = [...clean.matchAll(/(?:get|got|score|scored|at|with|is|a|an|about|if)?\s*(\d+(?:\.\d+)?)\s*%?(?:\s+on\s+(?:the\s+)?([^,.;?]+?))?(?=\s*(?:and|plus|,|$|\?|\bin\b|\binstead\b))/gi)];
    const firstNumMatch = lower.match(/\b(\d+(?:\.\d+)?)\s*%?/);

    // Follow-up tweak like "what if I get 95 instead?" without repeating assignment
    const mentionsNewCategory = detectCategoriesInQuery(clean).length > 0;
    if (isForecastFollowup && !mentionsNewCategory && !explicitCourse && firstNumMatch) {
      const newScore = Number(firstNumMatch[1]);
      const prev = context.lastHypothetical;
      const targetCourse = courses.find((c) => c.code === prev.courseCode);
      if (targetCourse && newScore >= 0 && newScore <= 110) {
        const scenarios = prev.scenarios.map((sc, i) => (i === prev.scenarios.length - 1 ? { ...sc, score: newScore } : sc));
        const forecast = forecastCourseGrade({ course: targetCourse, deliverables, scenarios, whatIfTarget });
        return {
          reply: formatForecastReply(forecast),
          actions: [],
          nextContext: {
            ...baseContext,
            lastCourseCode: targetCourse.code,
            lastDeliverableId: scenarios[0]?.deliverableId ?? context.lastDeliverableId,
            lastHypothetical: { courseCode: targetCourse.code, scenarios },
          },
        };
      }
    }

    // Parse multi-item hypothetical clauses (e.g. "if I get 85 on assignment 7 and 90 on final exam in math")
    const clauseParts = clean
      .replace(/\b(?:what\s+would\s+my\s+(?:final\s+)?grade\s+be|what\s+(?:will|would)\s+i\s+(?:finish|end\s+up|get)\s+with)\b/i, '')
      .split(/\s*(?:,|;|\band\b|\bplus\b)\s+/i)
      .map((s) => s.trim())
      .filter(Boolean);

    if (clauseParts.length >= 2) {
      const multiScenarios = [];
      let inferredMultiCourse = explicitCourse || activeCourseCode;
      for (const part of clauseParts) {
        const pm =
          part.match(/(?:if\s+i\s+(?:get|got|score|scored)|suppose\s+i\s+(?:get|score)|get|got|score)\s+(\d+(?:\.\d+)?)\s*%?\s*(.*)/i) ||
          part.match(/(\d+(?:\.\d+)?)\s*%?\s+(?:on|for|in)\s+(.+)/i);
        if (!pm) continue;
        const pScore = Number(pm[1]);
        const pQuery = (pm[2] || '').trim();
        if (Number.isNaN(pScore) || pScore < 0 || pScore > 110 || !pQuery) continue;
        const partCourse = resolveCourseCode(courses, pQuery) || inferredMultiCourse;
        const match = findDeliverableCandidates(deliverables, courses, pQuery, {
          preferredCourseCode: partCourse,
          mode: 'forecast',
        });
        if (match.status === 'matched' && match.deliverable) {
          inferredMultiCourse = match.deliverable.course;
          multiScenarios.push({ deliverableId: match.deliverable.id, score: pScore });
        }
      }
      if (multiScenarios.length >= 2) {
        const firstDeliverable = deliverables.find((d) => Number(d.id) === Number(multiScenarios[0].deliverableId));
        const targetCourse = courses.find((c) => c.code === (firstDeliverable?.course || inferredMultiCourse));
        if (targetCourse) {
          const sameCourseScenarios = multiScenarios.filter((sc) => {
            const d = deliverables.find((x) => Number(x.id) === Number(sc.deliverableId));
            return d && d.course === targetCourse.code;
          });
          if (sameCourseScenarios.length >= 2) {
            const forecast = forecastCourseGrade({
              course: targetCourse,
              deliverables,
              scenarios: sameCourseScenarios,
              whatIfTarget,
            });
            return {
              reply: formatForecastReply(forecast),
              actions: [],
              nextContext: {
                ...baseContext,
                lastCourseCode: targetCourse.code,
                lastDeliverableId: sameCourseScenarios[sameCourseScenarios.length - 1].deliverableId,
                lastHypothetical: { courseCode: targetCourse.code, scenarios: sameCourseScenarios },
              },
            };
          }
        }
      }
    }

    // Parse fresh single or dual hypothetical
    const explicitScoreMatch =
      lower.match(/(?:if\s+i\s+(?:get|got|score|scored)|suppose\s+i\s+(?:get|score)|get|got|score)\s+(\d+(?:\.\d+)?)\s*%?\s*(.*)/i) ||
      lower.match(/(\d+(?:\.\d+)?)\s*%?\s+(?:on|for|in)\s+(.+)/i);

    if (explicitScoreMatch || (firstNumMatch && mentionsNewCategory)) {
      const score = Number((explicitScoreMatch || firstNumMatch)[1]);
      const restQuery = explicitScoreMatch ? explicitScoreMatch[2] : clean;
      if (!Number.isNaN(score) && score >= 0 && score <= 110) {
        const searchCourse = explicitCourse || (mentionsNewCategory ? activeCourseCode : activeCourseCode);
        const match = findDeliverableCandidates(deliverables, courses, restQuery || clean, {
          preferredCourseCode: searchCourse,
          mode: 'forecast',
        });

        if (match.status === 'matched' && match.deliverable) {
          const target = match.deliverable;
          const courseObj = courses.find((c) => c.code === target.course);
          // If user said "also" and same course as lastHypothetical, merge!
          let scenarios = [{ deliverableId: target.id, score }];
          if (
            /\b(also|plus|and)\b/i.test(lower) &&
            context.lastHypothetical?.courseCode === target.course
          ) {
            const filtered = context.lastHypothetical.scenarios.filter((s) => Number(s.deliverableId) !== Number(target.id));
            scenarios = [...filtered, { deliverableId: target.id, score }];
          }
          const forecast = forecastCourseGrade({ course: courseObj, deliverables, scenarios, whatIfTarget });
          return {
            reply: formatForecastReply(forecast),
            actions: [],
            nextContext: {
              ...baseContext,
              lastCourseCode: target.course,
              lastDeliverableId: target.id,
              lastHypothetical: { courseCode: target.course, scenarios },
            },
          };
        }

        if (match.status === 'ambiguous' && match.candidates.length > 1) {
          return {
            reply: `Which deliverable do you want to forecast ${score}% on: ${formatCandidateList(
              match.candidates,
              courses
            )}?`,
            actions: [],
            nextContext: {
              ...baseContext,
              lastCourseCode: explicitCourse || activeCourseCode,
              pendingDisambiguation: {
                intent: 'forecast_grade',
                score,
                courseCode: explicitCourse || activeCourseCode,
                candidateIds: match.candidates.map((c) => c.id),
              },
            },
          };
        }

        // Fallback: if course is clear and user asks "what would my final grade be if I average 90 on the rest?"
        const fallbackCourse = courses.find((c) => c.code === (explicitCourse || activeCourseCode));
        if (fallbackCourse && /\b(rest|remaining|everything|all)\b/i.test(lower)) {
          const m = computeCourseMetrics(fallbackCourse.code, deliverables, score);
          return {
            reply: `If you average ${score}% across all remaining ${m.ptsRemaining.toFixed(1)}% of coursework in ${
              fallbackCourse.nickname
            }, your final grade would be ${m.projectedFinal.toFixed(1)}% against your ${fallbackCourse.goal}% goal.`,
            actions: [],
            nextContext: { ...baseContext, lastCourseCode: fallbackCourse.code },
          };
        }
      }
    }
  }

  // 2. Reverse Target Needed Solver ("what do I need on the Math exam to get an 85?")
  if (/\b(what\s+(?:do|would)\s+i\s+need|score\s+(?:do|would)\s+i\s+need|need\s+on)\b/i.test(lower)) {
    const goalMatch = lower.match(/(?:to\s+(?:get|hit|reach|finish\s+with|make|have)|for\s+(?:a|an)?)\s*(\d+(?:\.\d+)?)\s*%?/i);
    const targetCourse = courses.find((c) => c.code === (explicitCourse || activeCourseCode));
    const desiredFinal = goalMatch ? Number(goalMatch[1]) : targetCourse?.goal || 80;

    const match = findDeliverableCandidates(deliverables, courses, clean, {
      preferredCourseCode: targetCourse?.code || null,
      mode: 'forecast',
    });

    if (match.status === 'matched' && match.deliverable) {
      const d = match.deliverable;
      const c = courses.find((x) => x.code === d.course);
      const solved = solveTargetScoreNeeded({
        course: c,
        deliverables,
        targetDeliverable: d,
        desiredFinal,
        whatIfTarget,
      });
      if (solved) {
        const needTxt = solved.achievableWithSlider
          ? `${Math.max(0, solved.neededAtSlider).toFixed(1)}%`
          : `${solved.neededAtSlider.toFixed(1)}% (over 100%)`;
        const extraRange =
          solved.remainingOtherWeight > 0.01
            ? ` If you got 100% on all other open work, you would need ${Math.max(0, solved.neededBestCase).toFixed(1)}%.`
            : '';
        return {
          reply: `To finish ${c.nickname} with ${solved.desiredFinal}%, you need ${needTxt} on ${d.title} (${d.weight}%) assuming ${whatIfTarget}% on other open items.${extraRange}`,
          actions: [],
          nextContext: { ...baseContext, lastCourseCode: c.code, lastDeliverableId: d.id },
        };
      }
    } else if (match.status === 'ambiguous' && match.candidates.length > 1) {
      return {
        reply: `Which deliverable are you calculating for: ${formatCandidateList(match.candidates, courses)}?`,
        actions: [],
        nextContext: {
          ...baseContext,
          lastCourseCode: targetCourse?.code || activeCourseCode,
          pendingDisambiguation: {
            intent: 'target_needed',
            desiredFinal,
            courseCode: targetCourse?.code || activeCourseCode,
            candidateIds: match.candidates.map((c) => c.id),
          },
        },
      };
    }
  }

  // 2.5 Update Course Target Goal ("set math goal to 90", "change accounting target to 85%")
  if (/\b(?:set|change|update|make)\b.*\b(?:goal|target(?:\s+grade)?|benchmark)\b/i.test(lower)) {
    const goalNumMatch = lower.match(/\b(?:to|at|as)?\s*(\d+(?:\.\d+)?)\s*%?\s*$/i) || lower.match(/\b(\d+(?:\.\d+)?)\s*%?/);
    const targetCourseCode = explicitCourse || activeCourseCode;
    if (goalNumMatch && targetCourseCode) {
      const goalVal = Number(goalNumMatch[1]);
      if (!Number.isNaN(goalVal) && goalVal >= 50 && goalVal <= 100) {
        const res = applyQcAction(state, {
          type: 'update_course_goal',
          courseCode: targetCourseCode,
          goal: goalVal,
        });
        if (res.applied) {
          return {
            reply: `Updated ${res.course.nickname} target goal to ${res.course.goal}%.`,
            actions: [{ type: 'update_course_goal', courseCode: res.course.code, goal: res.course.goal }],
            nextContext: { ...baseContext, lastCourseCode: res.course.code },
          };
        }
      }
    }
  }

  // 2.75 Study Block creation & completion ("add study block for math tomorrow: review quiz", "complete math study block")
  if (/\bstudy\s+(?:block|session)\b/i.test(lower)) {
    if (/\b(complete|completed|finish|finished|check\s+off|done|mark)\b/i.test(lower)) {
      const res = applyQcAction(state, {
        type: 'toggle_study_block',
        courseCode: explicitCourse || activeCourseCode,
        query: clean.replace(/^(?:please\s+)?(?:complete|completed|finish|finished|check\s+off|mark)\s+/i, ''),
        done: true,
      });
      if (res.applied) {
        return {
          reply: `${res.summary}.`,
          actions: [{ type: 'toggle_study_block', id: res.studyBlock.id, done: true }],
          nextContext: { ...baseContext, lastCourseCode: res.activeCourseCode },
        };
      }
    } else if (/\b(add|schedule|create|book|plan|set\s+up)\b/i.test(lower)) {
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const isoMatch = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      let blockDate = isoMatch ? isoMatch[1] : /\btomorrow\b/i.test(lower) ? tomorrow : new Date().toISOString().slice(0, 10);
      const colonParts = clean.split(/[:–-]\s*/);
      let blockTitle = colonParts.length > 1 ? colonParts.slice(1).join(': ').trim() : '';
      if (!blockTitle) {
        blockTitle = clean
          .replace(/^(?:please\s+)?(?:add|schedule|create|book|plan|set\s+up)\s+(?:a\s+)?study\s+(?:block|session)\s*(?:for|on|about|to)?\s*/i, '')
          .replace(/\b(?:tomorrow|today|on\s+\d{4}-\d{2}-\d{2})\b/gi, '')
          .trim();
      }
      if (!blockTitle) {
        const cObj = courses.find((c) => c.code === (explicitCourse || activeCourseCode));
        blockTitle = `${cObj?.nickname || 'Course'} Study Session`;
      }
      const res = applyQcAction(state, {
        type: 'add_study_block',
        courseCode: explicitCourse || activeCourseCode,
        title: blockTitle,
        date: blockDate,
      });
      if (res.applied) {
        return {
          reply: `Scheduled ${res.studyBlock.course} study block "${res.studyBlock.title}" for ${res.studyBlock.date}.`,
          actions: [{ type: 'add_study_block', studyBlock: res.studyBlock }],
          nextContext: { ...baseContext, lastCourseCode: res.activeCourseCode },
        };
      }
    }
  }

  // 3. Record Grade ("got 92 on math assignment 7", "I got 88 on my accounting mylab", "log 90 for humanities paper")
  const gradeRecordMatch =
    lower.match(/(?:i\s+)?(?:got|scored|received|earned|log|record|enter|update|set|make)\s+(?:a\s+|an\s+)?(\d+(?:\.\d+)?)\s*%?\s*(?:on|in|for|to)?\s*(.*)/i) ||
    lower.match(/grade(?:\s+was|\s+is)?\s+(\d+(?:\.\d+)?)\s*%?\s*(?:on|in|for)?\s*(.*)/i);

  if (gradeRecordMatch && !/\bif\s+i\b/i.test(lower)) {
    const score = Number(gradeRecordMatch[1]);
    const rest = gradeRecordMatch[2].trim();
    if (!Number.isNaN(score) && score >= 0 && score <= 110) {
      // Check if user referred directly to "it" / last deliverable
      const refersLastDeliv = /\b(it|that|this)\b/i.test(rest) && context.lastDeliverableId && !detectCategoriesInQuery(rest).length;
      if (refersLastDeliv) {
        const res = applyQcAction(state, { type: 'record_grade', id: context.lastDeliverableId, grade: score });
        if (res.applied) {
          const meta = courses.find((c) => c.code === res.activeCourseCode) || { nickname: res.activeCourseCode, goal: 80 };
          const extra = buildGradeRecordExtra(meta, deliverables, whatIfTarget);
          return {
            reply: style.gradeReply(score, meta.nickname, res.deliverable.title, extra),
            actions: [{ type: 'record_grade', id: res.deliverable.id, grade: score }],
            nextContext: { ...baseContext, lastCourseCode: res.activeCourseCode, lastDeliverableId: res.deliverable.id },
          };
        }
      }

      const match = findDeliverableCandidates(deliverables, courses, rest || clean, {
        preferredCourseCode: explicitCourse || activeCourseCode,
        mode: 'record_grade',
      });

      if (match.status === 'matched' && match.deliverable) {
        const res = applyQcAction(state, {
          type: 'record_grade',
          id: match.deliverable.id,
          grade: score,
        });
        if (res.applied) {
          const meta = courses.find((c) => c.code === res.activeCourseCode) || { nickname: res.activeCourseCode, goal: 80 };
          const extra = buildGradeRecordExtra(meta, deliverables, whatIfTarget);
          return {
            reply: style.gradeReply(score, meta.nickname, res.deliverable.title, extra),
            actions: [{ type: 'record_grade', id: res.deliverable.id, grade: score }],
            nextContext: { ...baseContext, lastCourseCode: res.activeCourseCode, lastDeliverableId: res.deliverable.id },
          };
        }
      }

      if (match.status === 'ambiguous' && match.candidates.length > 1) {
        return {
          reply: `Got ${score}% — which deliverable do you mean: ${formatCandidateList(
            match.candidates,
            courses
          )}?`,
          actions: [],
          nextContext: {
            ...baseContext,
            lastCourseCode: explicitCourse || activeCourseCode,
            pendingDisambiguation: {
              intent: 'record_grade',
              score,
              courseCode: explicitCourse || activeCourseCode,
              candidateIds: match.candidates.map((c) => c.id),
            },
          },
        };
      }
    }
  }

  // 3.5 Check off / list To-Dos ("check off pay rent", "what are my to-dos?")
  if (/\b(to-?do|to-?dos|rent|life\s+admin|personal\s+tasks?)\b/i.test(lower) || /\bcheck\s+off\b/i.test(lower)) {
    const goals = state?.personalGoals || [];
    if (/\b(what|show|list|remaining|open)\b/i.test(lower) && !/\b(check\s+off|complete|done|add|put)\b/i.test(lower)) {
      const openGoals = goals.filter((g) => !g.done).slice(0, 5);
      return {
        reply: openGoals.length
          ? `You have ${goals.filter((g) => !g.done).length} open to-do items: ${openGoals.map((g) => g.title).join('; ')}.`
          : 'All of your priority to-dos are checked off right now.',
        actions: [],
        nextContext: baseContext,
      };
    }

    if (/\b(check\s+off|complete|completed|finish|finished|mark|done)\b/i.test(lower)) {
      const queryPart = clean
        .replace(/^(?:please\s+)?(?:check\s+off|complete|completed|finish|finished|mark)\s+/i, '')
        .replace(/\b(?:as\s+)?(?:done|complete|completed|to-?do|task)\b/gi, '')
        .trim();
      const res = applyQcAction(state, {
        type: 'toggle_todo',
        query: queryPart || clean,
        done: true,
      });
      if (res.applied) {
        return {
          reply: `Checked off "${res.goal.title}" on your priority to-do list.`,
          actions: [{ type: 'toggle_todo', id: res.goal.id, done: true }],
          nextContext: baseContext,
        };
      }
    }
  }

  // 4. Mark Deliverable Submitted / Completed
  if (/\b(mark|make|set|complete|completed|finished|submitted|done)\b/.test(lower) && !/\bto-?do\b/.test(lower)) {
    const match = findDeliverableCandidates(deliverables, courses, clean, {
      preferredCourseCode: explicitCourse || activeCourseCode,
      mode: 'mark_status',
    });
    if (match.status === 'matched' && match.deliverable) {
      const res = applyQcAction(state, {
        type: 'mark_deliverable_status',
        id: match.deliverable.id,
        status: 'Submitted',
      });
      if (res.applied) {
        const meta = courses.find((c) => c.code === res.activeCourseCode) || { nickname: res.activeCourseCode };
        return {
          reply: style.submitReply(meta.nickname, res.deliverable.title),
          actions: [{ type: 'mark_deliverable_status', id: res.deliverable.id, status: 'Submitted' }],
          nextContext: { ...baseContext, lastCourseCode: res.activeCourseCode, lastDeliverableId: res.deliverable.id },
        };
      }
    } else if (match.status === 'ambiguous' && match.candidates.length > 1) {
      return {
        reply: `Which deliverable should I mark submitted: ${formatCandidateList(match.candidates, courses)}?`,
        actions: [],
        nextContext: {
          ...baseContext,
          lastCourseCode: explicitCourse || activeCourseCode,
          pendingDisambiguation: {
            intent: 'mark_status',
            status: 'Submitted',
            courseCode: explicitCourse || activeCourseCode,
            candidateIds: match.candidates.map((c) => c.id),
          },
        },
      };
    }
  }

  // 5. Add To-Do
  if (/\b(add|remind|put)\b/.test(lower) && !/\bgrade\b/.test(lower)) {
    const task = clean
      .replace(/^(?:please\s+)?(?:add|remind me to|put)\s+/i, '')
      .replace(/\s+to\s+(?:my\s+)?(?:to-?do(?:\s+list)?|tasks?)$/i, '')
      .trim();
    if (task) {
      const res = applyQcAction(state, { type: 'add_todo', title: task, category: 'Priority' });
      if (res.applied) {
        return {
          reply: style.todoReply(task),
          actions: [{ type: 'add_todo', title: task }],
          nextContext: baseContext,
        };
      }
    }
  }

  // 5.5 Awaiting / Submitted and Lost Grade inspection
  if (/\b(awaiting|waiting\s+(?:to\s+be\s+)?graded|submitted\s+items?|pending\s+grades?)\b/i.test(lower)) {
    const awaiting = deliverables.filter(
      (d) => d.status === 'Submitted' && (!explicitCourse || d.course === explicitCourse)
    );
    if (!awaiting.length) {
      return {
        reply: 'You have no submitted deliverables currently awaiting a grade.',
        actions: [],
        nextContext: baseContext,
      };
    }
    const listText = awaiting
      .map((d) => {
        const meta = courses.find((c) => c.code === d.course) || { nickname: d.course };
        return `${meta.nickname} ${d.title} (${d.weight}%)`;
      })
      .join('; ');
    return {
      reply: `You have ${awaiting.length} submitted items awaiting grades: ${listText}.`,
      actions: [],
      nextContext: baseContext,
    };
  }

  if (/\b(lost\s+grades?|missed\s+grades?)\b/i.test(lower)) {
    const lost = deliverables.filter(
      (d) => d.status === 'Lost Grade' && (!explicitCourse || d.course === explicitCourse)
    );
    if (!lost.length) {
      return {
        reply: 'No lost grades are recorded right now.',
        actions: [],
        nextContext: baseContext,
      };
    }
    const lostTotal = lost.reduce((s, d) => s + (Number(d.weight) || 0), 0);
    return {
      reply: `You have ${lost.length} lost-grade items totaling ${lostTotal.toFixed(1)}%: ${lost
        .map((d) => `${(courses.find((c) => c.code === d.course) || { nickname: d.course }).nickname} ${d.title} (${d.weight}%)`)
        .join('; ')}.`,
      actions: [],
      nextContext: baseContext,
    };
  }

  // 6. Specific Deliverable Grade Inspection ("what did I get on test 2 in math?", "how did I do on humanities midterm?")
  const asksSpecificDeliverable =
    (detectCategoriesInQuery(clean).length > 0 || extractItemNumbersAndVariants(clean).length > 0) &&
    /\b(what|how|did|score|grade|got|get|mark|result|status|check|show|tell)\b/i.test(lower);

  if (asksSpecificDeliverable) {
    const match = findDeliverableCandidates(deliverables, courses, clean, {
      preferredCourseCode: explicitCourse || activeCourseCode,
      mode: 'inspect_grade',
    });
    if (match.status === 'matched' && match.deliverable) {
      const d = match.deliverable;
      const meta = courses.find((c) => c.code === d.course) || { nickname: d.course };
      return {
        reply: inspectSingleDeliverableReply(d, meta, style),
        actions: [],
        nextContext: { ...baseContext, lastCourseCode: d.course, lastDeliverableId: d.id },
      };
    }
    if (match.status === 'ambiguous' && match.candidates.length > 1) {
      // Summarize multiple graded items cleanly if user asked broadly ("what are my math quiz/assignment grades?")
      if (/\b(all|my|grades|scores|list|assignments|quizzes|discussions|tests)\b/i.test(lower)) {
        const gradedMatches = deliverables.filter(
          (d) =>
            (!explicitCourse || d.course === explicitCourse) &&
            d.status === 'Graded' &&
            detectCategoriesInQuery(clean).some((cat) => cat.titleRe.test(d.title))
        );
        if (gradedMatches.length) {
          const avg =
            gradedMatches.reduce((s, d) => s + Number(d.grade || 0), 0) / gradedMatches.length;
          const summaryList = gradedMatches
            .slice(-5)
            .map((d) => `${d.title}: ${d.grade}%`)
            .join(', ');
          return {
            reply: `Across ${gradedMatches.length} graded items, your simple average is ${avg.toFixed(
              1
            )}%. Recent scores: ${summaryList}.`,
            actions: [],
            nextContext: { ...baseContext, lastCourseCode: gradedMatches[0].course },
          };
        }
      }

      return {
        reply: `Which deliverable did you want to check: ${formatCandidateList(match.candidates, courses)}?`,
        actions: [],
        nextContext: {
          ...baseContext,
          lastCourseCode: explicitCourse || activeCourseCode,
          pendingDisambiguation: {
            intent: 'inspect_grade',
            courseCode: explicitCourse || activeCourseCode,
            candidateIds: match.candidates.map((c) => c.id),
          },
        },
      };
    }
  }

  // 7. All-Courses / Overall Term Grade Overview ("what are my grades?", "how are my classes?", "lowest/highest grade?")
  const asksOverallGrades =
    !explicitCourse &&
    /\b(all\s+(?:my\s+)?(?:grades|classes|courses)|my\s+grades|overall\s+(?:average|standing|grades)|highest|best|lowest|worst|failing|goals?)\b/i.test(
      lower
    );

  if (asksOverallGrades) {
    const rows = (courses || []).map((c) => {
      const m = computeCourseMetrics(c.code, deliverables, whatIfTarget);
      return {
        course: c,
        avg: m.currentAvg,
        projected: m.projectedFinal,
        banked: m.earnedPoints,
      };
    });
    const gradedRows = rows.filter((r) => r.avg !== null).sort((a, b) => b.avg - a.avg);
    if (/\b(best|highest|strongest)\b/i.test(lower) && gradedRows.length) {
      const top = gradedRows[0];
      return {
        reply: `Your strongest course right now is ${top.course.nickname} with a ${top.avg.toFixed(
          1
        )}% current average and ${top.projected.toFixed(1)}% projected final against a ${top.course.goal}% goal.`,
        actions: [],
        nextContext: { ...baseContext, lastCourseCode: top.course.code },
      };
    }
    if (/\b(worst|lowest|weakest|behind)\b/i.test(lower) && gradedRows.length) {
      const low = gradedRows[gradedRows.length - 1];
      return {
        reply: `Your lowest current average is ${low.course.nickname} at ${low.avg.toFixed(
          1
        )}%, tracking for ${low.projected.toFixed(1)}% against your ${low.course.goal}% goal.`,
        actions: [],
        nextContext: { ...baseContext, lastCourseCode: low.course.code },
      };
    }
    const line = rows
      .map(
        (r) =>
          `${r.course.nickname}: ${r.avg !== null ? `${r.avg.toFixed(1)}%` : 'N/A'} avg (proj ${r.projected.toFixed(
            1
          )}%)`
      )
      .join('; ');
    return {
      reply: `Here is your grade snapshot across all five courses: ${line}. Ask about any specific class or assignment for details.`,
      actions: [],
      nextContext: baseContext,
    };
  }

  // 8. Contextual course inspection / follow-up (only on explicit anaphora)
  const refersToPreviousCourse = Boolean(
    !explicitCourse &&
      context.lastCourseCode &&
      /\b(it|that|this|that\s+class|that\s+course|same\s+course|next\s+in\s+it|what\s+about\s+that|how\s+am\s+i\s+doing\s+there)\b/.test(
        lower
      )
  );

  const courseToInspect = explicitCourse || (refersToPreviousCourse ? context.lastCourseCode : null);
  if (courseToInspect) {
    const cMatch = courses.find((c) => c.code === courseToInspect);
    if (cMatch) {
      const m = computeCourseMetrics(cMatch.code, deliverables, whatIfTarget);
      const nextItems = deliverables
        .filter((d) => d.course === cMatch.code && !COMPLETED_STATUSES.includes(d.status))
        .sort((a, b) => String(a.due).localeCompare(String(b.due)));
      const nextItem = nextItems[0];

      // Include recent graded highlights if user explicitly asked about grades/scores
      if (/\b(grades?|scores?|marks?|past|history|recent)\b/i.test(lower)) {
        const gradedItems = deliverables.filter((d) => d.course === cMatch.code && d.status === 'Graded');
        const recentText = gradedItems
          .slice(-3)
          .map((d) => `${d.title}: ${d.grade}%`)
          .join(', ');
        return {
          reply: `${cMatch.nickname} stands at ${
            m.currentAvg !== null ? `${m.currentAvg.toFixed(1)}%` : 'pending'
          } across ${m.gradedWeight.toFixed(1)}% graded (${m.earnedPoints.toFixed(
            1
          )} banked points), projecting ${m.projectedFinal.toFixed(1)}% toward your ${cMatch.goal}% goal.${
            recentText ? ` Recent grades: ${recentText}.` : ''
          }`,
          actions: [],
          nextContext: { ...baseContext, lastCourseCode: cMatch.code },
        };
      }

      return {
        reply: style.courseReply({
          nickname: cMatch.nickname,
          banked: m.earnedPoints.toFixed(1),
          avgText: m.currentAvg !== null ? `${m.currentAvg.toFixed(1)}%` : 'pending',
          projected: m.projectedFinal.toFixed(1),
          goal: cMatch.goal,
          nextItem,
        }),
        actions: [],
        nextContext: { ...baseContext, lastCourseCode: cMatch.code },
      };
    }
  }

  // 9. General due / upcoming
  if (/\b(due|week|next|upcoming|brief|schedule|priority|priorities)\b/.test(lower)) {
    const nextThree = deliverables
      .filter((d) => !COMPLETED_STATUSES.includes(d.status))
      .sort((a, b) => String(a.due).localeCompare(String(b.due)))
      .slice(0, 3);
    return {
      reply: nextThree.length
        ? style.upcomingReply(
            nextThree
              .map((d) => {
                const meta = courses.find((c) => c.code === d.course) || { nickname: d.course };
                return `${meta.nickname} ${d.title} (${d.weight}%) due ${d.due}`;
              })
              .join('; ')
          )
        : style.emptyScheduleReply(),
      actions: [],
      nextContext: baseContext,
    };
  }

  const openCount = deliverables.filter((d) => !COMPLETED_STATUSES.includes(d.status)).length;
  return {
    reply: style.overviewReply(termConfig.currentWeek, openCount),
    actions: [],
    nextContext: baseContext,
  };
}

/**
 * Pause-aware SpeechRecognition loop state machine.
 * Prevents premature cutoffs on browser `onend` events, accumulates speech
 * across natural pauses, and commits only after a true silence debounce window
 * or explicit user completion.
 */
export function createSpeechLoopController({
  pauseWaitMs = 1750,
  onTranscriptUpdate = () => {},
  onCommitTurn = () => {},
  onRestartRecognition = () => {},
  onStateChange = () => {},
  scheduleTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let active = false;
  let committedPrefix = '';
  let sessionFinal = '';
  let sessionInterim = '';
  let pauseTimerId = null;
  let hasSpoken = false;

  const clearPauseTimer = () => {
    if (pauseTimerId !== null) {
      clearTimer(pauseTimerId);
      pauseTimerId = null;
    }
  };

  const getCombinedTranscript = () => {
    return [committedPrefix, sessionFinal, sessionInterim]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const commitNow = () => {
    clearPauseTimer();
    const spoken = getCombinedTranscript();
    active = false;
    committedPrefix = '';
    sessionFinal = '';
    sessionInterim = '';
    hasSpoken = false;
    onStateChange('idle');
    onCommitTurn(spoken);
    return spoken;
  };

  const schedulePauseCommit = () => {
    clearPauseTimer();
    if (!active || !hasSpoken) return;
    pauseTimerId = scheduleTimer(() => {
      if (active && hasSpoken) {
        commitNow();
      }
    }, pauseWaitMs);
  };

  return {
    start() {
      clearPauseTimer();
      active = true;
      committedPrefix = '';
      sessionFinal = '';
      sessionInterim = '';
      hasSpoken = false;
      onStateChange('listening');
    },

    handleSpeechResult(finalText, interimText) {
      if (!active) return;
      sessionFinal = String(finalText || '').trim();
      sessionInterim = String(interimText || '').trim();
      const combined = getCombinedTranscript();
      if (combined) {
        hasSpoken = true;
        onTranscriptUpdate(combined);
        schedulePauseCommit();
      }
    },

    handleRecognitionEnd() {
      if (!active) return false;
      const merged = [committedPrefix, sessionFinal].map((s) => s.trim()).filter(Boolean).join(' ').trim();
      committedPrefix = merged;
      sessionFinal = '';
      sessionInterim = '';
      if (hasSpoken) {
        schedulePauseCommit();
      }
      onRestartRecognition();
      return true;
    },

    finishManually() {
      if (!active) return '';
      return commitNow();
    },

    cancel() {
      clearPauseTimer();
      active = false;
      committedPrefix = '';
      sessionFinal = '';
      sessionInterim = '';
      hasSpoken = false;
      onStateChange('idle');
    },

    isActive() {
      return active;
    },

    getTranscript() {
      return getCombinedTranscript();
    },
  };
}

export function float32ToBase64Pcm16(float32Array) {
  const len = float32Array.length;
  const int16 = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function base64Pcm16ToFloat32(base64) {
  let bytes;
  if (typeof atob === 'function') {
    const binary = atob(base64);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  } else {
    bytes = new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const float32 = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    float32[i] = int16 / 32768;
  }
  return float32;
}
