/**
 * Pure domain logic, SpeechRecognition loop state machine, PCM audio codecs,
 * and multi-turn command helpers shared by browser UI and Node unit tests.
 */

export function computeCourseMetrics(courseCode, deliverables, whatIfTarget = 80) {
  const items = (deliverables || []).filter((d) => d.course === courseCode);
  let gradedWeight = 0;
  let submittedWeight = 0;
  let lostWeight = 0;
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
    }
  }

  const weightDone = gradedWeight + submittedWeight + lostWeight;
  const ptsRemaining = Math.max(0, 100 - gradedWeight - lostWeight);
  const unsubmittedRemaining = Math.max(0, 100 - weightDone);
  const currentAvg = gradedWeight > 0 ? (earnedPoints / gradedWeight) * 100 : null;
  const projectedGain = (Number(whatIfTarget) / 100) * ptsRemaining;
  const projectedFinal = earnedPoints + projectedGain;
  const maxPossible = earnedPoints + ptsRemaining;

  return {
    gradedWeight,
    submittedWeight,
    lostWeight,
    weightDone,
    earnedPoints,
    ptsRemaining,
    unsubmittedRemaining,
    currentAvg,
    projectedGain,
    projectedFinal,
    maxPossible,
  };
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
      .filter((d) => d.course === c.code && !['Graded', 'Submitted', 'Lost Grade'].includes(d.status))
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
    .filter((d) => !['Graded', 'Submitted', 'Lost Grade'].includes(d.status))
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

export function resolveCourseCode(courses, text) {
  if (!text) return null;
  const lower = String(text).toLowerCase();
  const match = (courses || []).find(
    (c) =>
      lower.includes(c.code.toLowerCase()) ||
      lower.includes(c.nickname.toLowerCase()) ||
      lower.includes(c.name.toLowerCase())
  );
  return match ? match.code : null;
}

export function findDeliverableMatch(deliverables, courses, query, preferredCourseCode = null) {
  const list = deliverables || [];
  if (!query && !preferredCourseCode) return null;

  const clean = String(query || '')
    .toLowerCase()
    .replace(/\b(please|can you|mark|make|set|the|my|as|completed|complete|finished|submitted|done|on|for|in|got|scored|grade|assignment|deliverable)\b/g, ' ')
    .trim();
  const tokens = clean.split(/\s+/).filter((t) => t.length > 1 || /^\d+$/.test(t));

  const getCourseMeta = (code) =>
    (courses || []).find((c) => c.code === code) || { code, nickname: code, name: code };

  const scoreItem = (d) => {
    const meta = getCourseMeta(d.course);
    const haystack = `${d.course} ${meta.nickname} ${meta.name} ${d.title} week ${d.week} w${d.week}`.toLowerCase();
    let score = 0;

    if (preferredCourseCode && d.course === preferredCourseCode) {
      score += 3;
    }

    let matchedTokens = 0;
    for (const tok of tokens) {
      if (haystack.includes(tok)) {
        matchedTokens++;
        score += /^\d+$/.test(tok) ? 4 : 3;
      }
    }

    if (tokens.length > 0 && matchedTokens === 0 && !preferredCourseCode) {
      return -1;
    }
    if (tokens.length > 0 && matchedTokens === tokens.length) {
      score += 6;
    }

    // Prefer open deliverables unless user explicitly references something graded
    if (!['Graded', 'Submitted', 'Lost Grade'].includes(d.status)) {
      score += 2;
    }
    return score;
  };

  let best = null;
  let bestScore = 0;
  for (const d of list) {
    const s = scoreItem(d);
    if (s > bestScore) {
      bestScore = s;
      best = d;
    }
  }
  return best;
}

export function applyQcAction(state, action) {
  if (!state || !action || !action.type) {
    return { applied: false, summary: null, activeCourseCode: null };
  }

  const { courses = [], deliverables = [], personalGoals = [] } = state;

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
        target = findDeliverableMatch(deliverables, courses, action.query || action.title || '', inferredCourse);
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.status = nextStatus;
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
        target = findDeliverableMatch(deliverables, courses, action.query || action.title || '', inferredCourse);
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
        const q = String(action.query).toLowerCase();
        target = personalGoals.find((g) => g.title.toLowerCase().includes(q));
      }
      if (!target) return { applied: false, summary: null, activeCourseCode: null };
      target.done = typeof action.done === 'boolean' ? action.done : !target.done;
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
      "Evening, Colin. Scarlett here — your schedule is queued up and ready whenever you are.",
    replyStyle: {
      gradeReply: (score, courseName, title) =>
        `Recorded ${score}% on ${courseName} ${title}. Your averages have been updated.`,
      submitReply: (courseName, title) =>
        `Done, Colin. ${courseName} ${title} is marked submitted and your schedule is updated.`,
      todoReply: (task) =>
        `Added "${task}" to your priority to-do list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have ${banked} banked points with an average of ${avgText}, tracking for ${projected}% against your ${goal}% target. ${
          nextItem
            ? `Next up is ${nextItem.title}, worth ${nextItem.weight}%, due ${nextItem.due}.`
            : `All deliverables for this course are accounted for.`
        }`,
      upcomingReply: (listText) =>
        `Here is what is coming up next — ${listText}.`,
      emptyScheduleReply: () =>
        `There are no open deliverables remaining on your schedule.`,
      overviewReply: (week, openCount) =>
        `We are in Week ${week} with ${openCount} open items left across your five courses. Ask about a course, upcoming deadlines, or tell me what to mark submitted.`,
      missPrompt:
        "I did not quite catch that. Ask about a course, upcoming deadlines, or tell me what to mark submitted.",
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
      "Bonsoir, Colin. Camille here — tell me which course or deadline you want to check first.",
    replyStyle: {
      gradeReply: (score, courseName, title) =>
        `Noted — ${score}% recorded for ${courseName} ${title}. Your projection is updated.`,
      submitReply: (courseName, title) =>
        `Voila, Colin — ${courseName} ${title} is now marked submitted.`,
      todoReply: (task) =>
        `Added "${task}" to your priority list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have banked ${banked} points with a ${avgText} average, projecting ${projected}% toward your ${goal}% goal. ${
          nextItem
            ? `Next due is ${nextItem.title} at ${nextItem.weight}% on ${nextItem.due}.`
            : `All deliverables in this course are complete.`
        }`,
      upcomingReply: (listText) =>
        `Your next priorities on the board — ${listText}.`,
      emptyScheduleReply: () =>
        `Your schedule is completely clear — no open deliverables remain.`,
      overviewReply: (week, openCount) =>
        `It is Week ${week}, with ${openCount} deliverables open across five courses. Ask about a class, upcoming due dates, or log a grade.`,
      missPrompt:
        "Pardon, Colin — I missed that. Ask about a course, upcoming deadlines, or an item to mark submitted.",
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
      "Hey Colin, Sienna here. Tell me what needs updating and we will get straight to it.",
    replyStyle: {
      gradeReply: (score, courseName, title) =>
        `Locked in ${score}% for ${courseName} ${title}. Your standing is updated.`,
      submitReply: (courseName, title) =>
        `Sorted — ${courseName} ${title} is marked submitted on your schedule.`,
      todoReply: (task) =>
        `Done — "${task}" has been added to your priority list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `For ${nickname}, you have banked ${banked} points, averaging ${avgText}, and tracking for ${projected}% against a ${goal}% goal. ${
          nextItem
            ? `Up next is ${nextItem.title}, ${nextItem.weight}%, due ${nextItem.due}.`
            : `Every item for this course is already wrapped up.`
        }`,
      upcomingReply: (listText) =>
        `Here are your next three priorities — ${listText}.`,
      emptyScheduleReply: () =>
        `Zero open deliverables left on the schedule, Colin.`,
      overviewReply: (week, openCount) =>
        `Week ${week} right now with ${openCount} open tasks across five courses. Ask how a class is tracking, what is due next, or log a grade.`,
      missPrompt:
        "Did not quite catch that. Ask about a course, upcoming deadlines, or tell me what to mark submitted.",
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
      "Hey Colin, Madison here. Ready whenever you want to review grades, deadlines, or your schedule.",
    replyStyle: {
      gradeReply: (score, courseName, title) =>
        `Updated — ${score}% logged for ${courseName} ${title}.`,
      submitReply: (courseName, title) =>
        `Got it — ${courseName} ${title} is marked submitted and your tracker is refreshed.`,
      todoReply: (task) =>
        `Added "${task}" to your priority to-do list.`,
      courseReply: ({ nickname, banked, avgText, projected, goal, nextItem }) =>
        `In ${nickname}, you have banked ${banked} points with a ${avgText} average, projecting ${projected}% versus your ${goal}% goal. ${
          nextItem
            ? `Next deliverable is ${nextItem.title} at ${nextItem.weight}%, due ${nextItem.due}.`
            : `All deliverables for this course are finished.`
        }`,
      upcomingReply: (listText) =>
        `Top three deadlines on deck — ${listText}.`,
      emptyScheduleReply: () =>
        `No open deliverables remaining on your board.`,
      overviewReply: (week, openCount) =>
        `Week ${week}, with ${openCount} open deliverables across five courses. Ask for a course check, your next deadline, or a grade update.`,
      missPrompt:
        "Catch me one more time — ask about a course, upcoming deadlines, or a grade or submission update.",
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

  // First pass: assign each persona's exact-accent female voice so accents stay distinct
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

  // Fallback when the user's device lacks a specific accent pack (e.g. missing en-AU or fr-FR):
  // choose a distinct unclaimed female English voice rather than duplicating another persona if possible.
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

export function parseLocalVoiceCommand(
  text,
  state,
  context = { lastCourseCode: null, whatIfTarget: 80, personaId: 'scarlett' }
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

  const explicitCourse = resolveCourseCode(courses, clean);
  const activeCourseCode = explicitCourse || context.lastCourseCode || null;

  // 1. Record grade ("got 92 on math assignment 7", "scored 88 on it")
  const gradeMatch = lower.match(/(?:got|scored|grade(?:d)?(?:\s+was)?)\s+(\d+(?:\.\d+)?)\s*%?\s*(?:on|in|for)?\s*(.*)/i);
  if (gradeMatch) {
    const score = Number(gradeMatch[1]);
    const rest = gradeMatch[2].replace(/\b(it|that|this|assignment)\b/g, '').trim();
    const res = applyQcAction(state, {
      type: 'record_grade',
      grade: score,
      query: rest || clean,
      preferredCourseCode: activeCourseCode,
    });
    if (res.applied) {
      const meta = courses.find((c) => c.code === res.activeCourseCode) || { nickname: res.activeCourseCode };
      return {
        reply: style.gradeReply(score, meta.nickname, res.deliverable.title),
        actions: [{ type: 'record_grade', id: res.deliverable.id, grade: score }],
        nextContext: { ...context, lastCourseCode: res.activeCourseCode },
      };
    }
  }

  // 2. Mark Deliverable Submitted / Completed
  if (/\b(mark|make|set|complete|completed|finished|submitted|done)\b/.test(lower) && !/\bto-?do\b/.test(lower)) {
    const res = applyQcAction(state, {
      type: 'mark_deliverable_status',
      status: 'Submitted',
      query: clean,
      preferredCourseCode: activeCourseCode,
    });
    if (res.applied) {
      const meta = courses.find((c) => c.code === res.activeCourseCode) || { nickname: res.activeCourseCode };
      return {
        reply: style.submitReply(meta.nickname, res.deliverable.title),
        actions: [{ type: 'mark_deliverable_status', id: res.deliverable.id, status: 'Submitted' }],
        nextContext: { ...context, lastCourseCode: res.activeCourseCode },
      };
    }
  }

  // 3. Add To-Do
  if (/\b(add|remind|put)\b/.test(lower)) {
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
          nextContext: context,
        };
      }
    }
  }

  // 4. Contextual follow-up about the active course ("what's due next in it?", "what about its exam?", "how am I doing?")
  const refersToPreviousCourse = Boolean(
    !explicitCourse &&
      context.lastCourseCode &&
      /\b(it|that|this|same course|next in it|what about|due|avg|average|grade|standing|remaining|final)\b/.test(lower)
  );

  const courseToInspect = explicitCourse || (refersToPreviousCourse ? context.lastCourseCode : null);
  if (courseToInspect) {
    const cMatch = courses.find((c) => c.code === courseToInspect);
    if (cMatch) {
      const m = computeCourseMetrics(cMatch.code, deliverables, whatIfTarget);
      const nextItems = deliverables
        .filter((d) => d.course === cMatch.code && !['Graded', 'Submitted', 'Lost Grade'].includes(d.status))
        .sort((a, b) => String(a.due).localeCompare(String(b.due)));
      const nextItem = nextItems[0];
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
        nextContext: { ...context, lastCourseCode: cMatch.code },
      };
    }
  }

  // 5. General due / upcoming
  if (/\b(due|week|next|upcoming|brief|schedule|priority|priorities)\b/.test(lower)) {
    const nextThree = deliverables
      .filter((d) => !['Graded', 'Submitted', 'Lost Grade'].includes(d.status))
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
      nextContext: context,
    };
  }

  const openCount = deliverables.filter((d) => !['Graded', 'Submitted', 'Lost Grade'].includes(d.status)).length;
  return {
    reply: style.overviewReply(termConfig.currentWeek, openCount),
    actions: [],
    nextContext: context,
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

    /**
     * When the browser ends SpeechRecognition prematurely (e.g. short breath
     * or Safari/Chrome continuous limit), preserve the accumulated speech and
     * seamlessly restart recognition while the silence pause timer decides
     * whether the user is actually done talking.
     */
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
