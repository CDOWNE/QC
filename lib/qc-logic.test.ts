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
  float32ToBase64Pcm16,
  base64Pcm16ToFloat32,
} from './qc-logic.js';

const sampleCourses = [
  { code: 'MATS2000', nickname: 'Math', name: 'Business Mathematics', goal: 85 },
  { code: 'HUMA1012', nickname: 'Humanities', name: 'Intro to Humanities', goal: 80 },
];

const makeSampleState = () => ({
  termConfig: { termName: 'Fall 2026 Term', currentWeek: 12, totalWeeks: 14 },
  courses: JSON.parse(JSON.stringify(sampleCourses)),
  deliverables: [
    { id: 14, course: 'MATS2000', title: 'Test 1', week: 4, due: '2026-10-01', weight: 20, status: 'Graded', grade: 85 },
    { id: 55, course: 'MATS2000', title: 'Assignment 7', week: 12, due: '2026-12-03', weight: 4, status: 'Not Started', grade: null },
    { id: 58, course: 'HUMA1012', title: 'Presentations', week: 12, due: '2026-12-06', weight: 20, status: 'Not Started', grade: null },
  ],
  personalGoals: [
    { id: 1, title: 'Book VIA Rail tickets', category: 'Admin', done: false },
  ],
});

test('computeCourseMetrics computes banked points, average, and projected final', () => {
  const state = makeSampleState();
  const m = computeCourseMetrics('MATS2000', state.deliverables, 80);
  assert.equal(m.gradedWeight, 20);
  assert.equal(m.earnedPoints, 17);
  assert.equal(m.currentAvg, 85);
  assert.equal(m.ptsRemaining, 80);
  assert.equal(Math.round(m.projectedFinal * 10) / 10, 81);
});

test('applyQcAction marks deliverable status, records grade, and adds todo', () => {
  const state = makeSampleState();

  const statusRes = applyQcAction(state, {
    type: 'mark_deliverable_status',
    query: 'Humanities presentation',
    status: 'Submitted',
  });
  assert.equal(statusRes.applied, true);
  assert.equal(state.deliverables[2].status, 'Submitted');

  const gradeRes = applyQcAction(state, {
    type: 'record_grade',
    query: 'Math Assignment 7',
    grade: 94,
  });
  assert.equal(gradeRes.applied, true);
  assert.equal(state.deliverables[1].status, 'Graded');
  assert.equal(state.deliverables[1].grade, 94);

  const todoRes = applyQcAction(state, {
    type: 'add_todo',
    title: 'Review accounting ratios',
  });
  assert.equal(todoRes.applied, true);
  assert.equal(state.personalGoals[0].title, 'Review accounting ratios');
});

test('parseLocalVoiceCommand preserves course context across multi-turn follow-ups and delivers distinct bold persona banter', () => {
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
  assert.equal(state.deliverables[1].status, 'Submitted');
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

  // Simulate premature browser onend mid-sentence
  const restarted = loop.handleRecognitionEnd();
  assert.equal(restarted, true);
  assert.equal(restarts, 1);
  assert.equal(committed.length, 0);
  assert.equal(loop.isActive(), true);

  // User continues speaking after brief breath
  loop.handleSpeechResult('Math', 'right now');
  assert.equal(loop.getTranscript(), 'How am I doing Math right now');

  // Now simulate natural silence pause expiring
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
