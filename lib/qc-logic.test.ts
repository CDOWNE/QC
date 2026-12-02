import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_PERSONAS,
  computeCourseMetrics,
  applyQcAction,
  parseLocalVoiceCommand,
  createSpeechLoopController,
  selectBrowserVoiceForPersona,
  buildSpeechProfile,
  splitSpeechIntoChunks,
  forecastCourseGrade,
  solveTargetScoreNeeded,
  float32ToBase64Pcm16,
  base64Pcm16ToFloat32,
} from './qc-logic.js';

const sampleCourses = [
  { code: 'MATS2000', nickname: 'Math', name: 'Business Mathematics', goal: 85 },
  { code: 'HUMA1012', nickname: 'Humanities', name: 'Intro to Humanities', goal: 80 },
  { code: 'ACTG1000', nickname: 'Accounting', name: 'Introduction to Accounting', goal: 80 },
];

const makeSampleState = () => ({
  termConfig: { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
  courses: JSON.parse(JSON.stringify(sampleCourses)),
  deliverables: [
    { id: 14, course: 'MATS2000', title: 'Test 1', week: 4, due: '2026-10-01', weight: 20, status: 'Graded', grade: 85 },
    { id: 31, course: 'MATS2000', title: 'Test 2', week: 7, due: '2026-10-22', weight: 25, status: 'Graded', grade: 70 },
    { id: 50, course: 'MATS2000', title: 'Online Quiz & Review Set', week: 11, due: '2026-11-26', weight: 12, status: 'Submitted', grade: null },
    { id: 55, course: 'MATS2000', title: 'Assignment 7', week: 12, due: '2026-12-03', weight: 4, status: 'Not Started', grade: null },
    { id: 60, course: 'MATS2000', title: 'Assignment 8', week: 13, due: '2026-12-10', weight: 4, status: 'Not Started', grade: null },
    { id: 64, course: 'MATS2000', title: 'Final Exam', week: 14, due: '2026-12-17', weight: 35, status: 'Not Started', grade: null },
    { id: 58, course: 'HUMA1012', title: 'Presentations', week: 12, due: '2026-12-06', weight: 20, status: 'Not Started', grade: null },
    { id: 57, course: 'ACTG1000', title: 'MyLab Homework 8', week: 12, due: '2026-12-06', weight: 5, status: 'Not Started', grade: null },
    { id: 65, course: 'ACTG1000', title: 'Final Exam', week: 14, due: '2026-12-18', weight: 30, status: 'Not Started', grade: null },
  ],
  personalGoals: [
    { id: 1, title: 'Book VIA Rail tickets', category: 'Admin', done: false },
  ],
});

test('computeCourseMetrics computes banked points, average, and projected final', () => {
  const state = makeSampleState();
  const m = computeCourseMetrics('MATS2000', state.deliverables, 80);
  // Test 1: 20% * 85% = 17.0, Test 2: 25% * 70% = 17.5 => 34.5 banked across 45% graded
  assert.equal(m.gradedWeight, 45);
  assert.equal(m.earnedPoints, 34.5);
  assert.equal(Math.round(m.currentAvg * 10) / 10, 76.7);
  assert.equal(m.ptsRemaining, 55);
  assert.equal(Math.round(m.projectedFinal * 10) / 10, 78.5);
});

test('applyQcAction marks deliverable status, records grade, and adds todo', () => {
  const state = makeSampleState();

  const statusRes = applyQcAction(state, {
    type: 'mark_deliverable_status',
    query: 'Humanities presentation',
    status: 'Submitted',
  });
  assert.equal(statusRes.applied, true);
  assert.equal(state.deliverables.find((d) => d.id === 58).status, 'Submitted');

  const gradeRes = applyQcAction(state, {
    type: 'record_grade',
    query: 'Math Assignment 7',
    grade: 94,
  });
  assert.equal(gradeRes.applied, true);
  const a7 = state.deliverables.find((d) => d.id === 55);
  assert.equal(a7.status, 'Graded');
  assert.equal(a7.grade, 94);

  const todoRes = applyQcAction(state, {
    type: 'add_todo',
    title: 'Review accounting ratios',
  });
  assert.equal(todoRes.applied, true);
  assert.equal(state.personalGoals[0].title, 'Review accounting ratios');
});

test('parseLocalVoiceCommand preserves course context across multi-turn follow-ups and delivers distinct persona replies', () => {
  const state = makeSampleState();
  const turn1 = parseLocalVoiceCommand('How am I doing in Math?', state, {
    lastCourseCode: null,
    whatIfTarget: 80,
    personaId: 'scarlett',
  });
  assert.equal(turn1.nextContext.lastCourseCode, 'MATS2000');
  assert.match(turn1.reply, /Math/);

  const turn2 = parseLocalVoiceCommand('Mark Assignment 7 as submitted', state, turn1.nextContext);
  assert.equal(turn2.actions.length, 1);
  assert.equal(state.deliverables.find((d) => d.id === 55).status, 'Submitted');
  assert.equal(turn2.nextContext.lastCourseCode, 'MATS2000');
  assert.match(turn2.reply, /marked submitted/);

  const replies = VOICE_PERSONAS.map((p) =>
    parseLocalVoiceCommand('Got 94 on Humanities presentations', makeSampleState(), {
      lastCourseCode: null,
      whatIfTarget: 80,
      personaId: p.id,
    }).reply
  );
  assert.equal(new Set(replies).size, 4);
});

test('category matching and multi-turn disambiguation for grade entry', () => {
  const state = makeSampleState();

  // Unambiguous category match ("mylab" in Accounting -> MyLab Homework 8)
  const mylabTurn = parseLocalVoiceCommand('Got 91 on my Accounting MyLab', state, {
    lastCourseCode: null,
    whatIfTarget: 80,
    personaId: 'scarlett',
  });
  assert.equal(mylabTurn.actions.length, 1);
  assert.equal(state.deliverables.find((d) => d.id === 57).grade, 91);
  assert.equal(state.deliverables.find((d) => d.id === 57).status, 'Graded');

  // Ambiguous category match ("Math assignment" matches Assignment 7 & Assignment 8)
  const ambigTurn = parseLocalVoiceCommand('Got 88 on my Math assignment', state, {
    lastCourseCode: null,
    whatIfTarget: 80,
    personaId: 'scarlett',
  });
  assert.equal(ambigTurn.actions.length, 0);
  assert.ok(ambigTurn.nextContext.pendingDisambiguation);
  assert.deepEqual(ambigTurn.nextContext.pendingDisambiguation.candidateIds, [55, 60]);
  assert.match(ambigTurn.reply, /Assignment 7.*Assignment 8/);

  // Follow-up reply resolves ambiguity and logs grade
  const resolveTurn = parseLocalVoiceCommand('the first one', state, ambigTurn.nextContext);
  assert.equal(resolveTurn.actions.length, 1);
  assert.equal(state.deliverables.find((d) => d.id === 55).grade, 88);
  assert.equal(state.deliverables.find((d) => d.id === 55).status, 'Graded');
  assert.equal(resolveTurn.nextContext.pendingDisambiguation, null);
});

test('grade inspection answers specific deliverable grades and overall standing', () => {
  const state = makeSampleState();

  const specific = parseLocalVoiceCommand('What did I get on Test 2 in Math?', state, {
    lastCourseCode: null,
    whatIfTarget: 80,
    personaId: 'madison',
  });
  assert.match(specific.reply, /70% on Math Test 2/);

  const overview = parseLocalVoiceCommand('What are my grades looking like?', state, {
    lastCourseCode: null,
    whatIfTarget: 80,
    personaId: 'scarlett',
  });
  assert.match(overview.reply, /Math: 76\.7%/);
});

test('future grade forecasting computes slider projection, min-max range, follow-up tweaks, and target needed', () => {
  const state = makeSampleState();

  // Direct math check: banked 34.5 + 90% on Final Exam (35% => 31.5) = 66.0; remaining other = 12 + 4 + 4 = 20%
  // Slider at 80% => 66.0 + 16.0 = 82.0%; Floor = 66.0%; Ceiling = 86.0%
  const forecastTurn = parseLocalVoiceCommand(
    'What would my final grade be if I get 90 on the exam in math?',
    state,
    { lastCourseCode: null, whatIfTarget: 80, personaId: 'scarlett' }
  );
  assert.match(forecastTurn.reply, /82\.0%/);
  assert.match(forecastTurn.reply, /66\.0% floor to 86\.0% ceiling/);
  assert.equal(forecastTurn.nextContext.lastCourseCode, 'MATS2000');
  assert.ok(forecastTurn.nextContext.lastHypothetical);

  // Follow-up tweak ("what if I get 95 instead?" -> 34.5 + 33.25 + 16 = 83.75 -> 83.8%)
  const tweakTurn = parseLocalVoiceCommand('What if I get 95 instead?', state, forecastTurn.nextContext);
  assert.match(tweakTurn.reply, /83\.8%/);

  // Reverse target solver: to get 85% in Math with 80% on other 20% (16 pts) + 34.5 banked = 50.5 pts, need 34.5/35 = 98.6%
  const needTurn = parseLocalVoiceCommand(
    'What do I need on the Math final exam to get an 85?',
    state,
    { lastCourseCode: null, whatIfTarget: 80, personaId: 'scarlett' }
  );
  assert.match(needTurn.reply, /98\.6%/);
  assert.match(needTurn.reply, /Final Exam/);
});

test('splitSpeechIntoChunks breaks long Quick-Cast briefings cleanly for iOS WebKit', () => {
  const briefing =
    'Good day, Colin. Today is Week 12 of 14. Your top open item right now is Humanities Research Paper (15%). Looking into Week 13, you have 4 open deliverables headlined by Multidisciplinary Final Research Paper (20%) due Dec 8. Quote of the day: Luck is what happens when preparation meets opportunity.';
  const chunks = splitSpeechIntoChunks(briefing, 155);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 155, `Chunk exceeded 155 chars: ${chunk.length}`);
  }
  assert.equal(chunks.join(' '), briefing);
});

test('selectBrowserVoiceForPersona assigns distinct regional female voices (GB, FR, AU, US) and Scarlett uses Vivienne voice priority', () => {
  const voices = [
    { name: 'Google UK English Male', lang: 'en-GB' },
    { name: 'Microsoft Henri Online (Natural) - French (France)', lang: 'fr-FR' },
    { name: 'Microsoft William Online (Natural) - English (Australia)', lang: 'en-AU' },
    { name: 'Microsoft Sonia Online (Natural) - English (United Kingdom)', lang: 'en-GB' },
    { name: 'Microsoft Libby Online (Natural) - English (United Kingdom)', lang: 'en-GB' },
    { name: 'Microsoft Denise Online (Natural) - French (France)', lang: 'fr-FR' },
    { name: 'Microsoft Natasha Online (Natural) - English (Australia)', lang: 'en-AU' },
    { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' },
  ];

  const profiles = Object.fromEntries(VOICE_PERSONAS.map((p) => [p.id, buildSpeechProfile(voices, p.id)]));
  assert.equal(profiles.scarlett.voice?.name, 'Microsoft Libby Online (Natural) - English (United Kingdom)');
  assert.equal(profiles.camille.voice?.name, 'Microsoft Denise Online (Natural) - French (France)');
  assert.equal(profiles.sienna.voice?.name, 'Microsoft Natasha Online (Natural) - English (Australia)');
  assert.equal(profiles.madison.voice?.name, 'Microsoft Aria Online (Natural) - English (United States)');

  for (const prof of Object.values(profiles)) {
    assert.equal(prof.accentMatched, true);
    assert.ok(!/Male|Henri|William/i.test(prof.voice?.name || ''));
    assert.ok(prof.pitch >= 0.98 && prof.pitch <= 1.05, `Expected natural female pitch, got ${prof.pitch}`);
  }
});

test('buildSpeechProfile avoids duplicating fallback voices when regional accent packs are absent', () => {
  const limitedVoices = [
    { name: 'Google UK English Male', lang: 'en-GB' },
    { name: 'Google UK English Female', lang: 'en-GB' },
    { name: 'Google US English', lang: 'en-US' },
  ];

  const scarlett = buildSpeechProfile(limitedVoices, 'scarlett');
  const madison = buildSpeechProfile(limitedVoices, 'madison');
  const camille = buildSpeechProfile(limitedVoices, 'camille');
  assert.equal(scarlett.voice?.name, 'Google UK English Female');
  assert.equal(scarlett.accentMatched, true);
  assert.equal(madison.voice?.name, 'Google US English');
  assert.equal(madison.accentMatched, true);
  assert.equal(camille.accentMatched, false);
});

test('createSpeechLoopController waits cleanly for pauses and survives premature onend restarts', () => {
  let scheduledFn = null;
  let scheduledMs = 0;
  let restarts = 0;
  const committed = [];
  const transcripts = [];

  const loop = createSpeechLoopController({
    pauseWaitMs: 1750,
    scheduleTimer: (fn, ms) => {
      scheduledFn = fn;
      scheduledMs = ms;
      return 1;
    },
    clearTimer: () => {
      scheduledFn = null;
    },
    onTranscriptUpdate: (t) => transcripts.push(t),
    onRestartRecognition: () => { restarts++; },
    onCommitTurn: (t) => committed.push(t),
  });

  loop.start();
  loop.handleSpeechResult('How am I doing', 'in');
  assert.equal(loop.getTranscript(), 'How am I doing in');
  assert.equal(scheduledMs, 1750);

  const restarted = loop.handleRecognitionEnd();
  assert.equal(restarted, true);
  assert.equal(restarts, 1);
  assert.equal(committed.length, 0);
  assert.equal(loop.isActive(), true);

  loop.handleSpeechResult('Math', 'right now');
  assert.equal(loop.getTranscript(), 'How am I doing Math right now');

  assert.ok(typeof scheduledFn === 'function');
  scheduledFn();
  assert.equal(committed.length, 1);
  assert.equal(committed[0], 'How am I doing Math right now');
  assert.equal(loop.isActive(), false);
});

test('PCM 16-bit base64 encode/decode round-trip stays within quantization bounds', () => {
  const input = new Float32Array([0, 0.5, -0.5, 0.99, -0.99]);
  const b64 = float32ToBase64Pcm16(input);
  const output = base64Pcm16ToFloat32(b64);
  assert.equal(output.length, input.length);
  for (let i = 0; i < input.length; i++) {
    assert.ok(Math.abs(output[i] - input[i]) < 0.001);
  }
});
