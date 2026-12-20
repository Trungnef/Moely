// English mode: Listening switch, listening transcript block, Speaking notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = (p) => pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron', p)).href;
const exam = await import(dist('services/EnglishExamState.js'));
const hq = await import(dist('llm/heardQuestion.js'));
const { SessionTracker } = await import(dist('SessionTracker.js'));

const { EnglishExamState, buildListeningTranscriptBlock } = exam;

test('Listening switch: on records when, toggle flips, changes are emitted', () => {
  const state = new EnglishExamState();
  const seen = [];
  state.on('changed', s => seen.push(s));
  assert.deepEqual(state.getState(), { listening: false, since: null });
  assert.deepEqual(state.setListening(true, 1000), { listening: true, since: 1000 });
  // Switching on again starts a new recording window.
  assert.deepEqual(state.setListening(true, 5000), { listening: true, since: 5000 });
  assert.deepEqual(state.toggle(9000), { listening: false, since: null });
  assert.deepEqual(state.toggle(9500), { listening: true, since: 9500 });
  assert.equal(seen.length, 4);
});

test('listening block carries the recording lines in order and says where they came from', () => {
  const now = 10 * 60_000;
  const block = buildListeningTranscriptBlock(
    [{ text: 'Good morning, Riverside Hotel.', timestamp: 1 }, { text: '  The room is   on Tuesday, no, Thursday. ', timestamp: 2 }],
    { listening: true, since: now - 3 * 60_000, now },
  );
  assert.match(block, /^<listening_audio_transcript source="recording captured since Listening was switched on \(3 min ago\)">/);
  assert.ok(block.includes('Good morning, Riverside Hotel.\nThe room is on Tuesday, no, Thursday.'));
  assert.ok(block.endsWith('</listening_audio_transcript>'));
});

test('listening block: empty audio is said explicitly; switch off is labelled', () => {
  const block = buildListeningTranscriptBlock([], { listening: false, since: 0, now: 10 * 60_000 });
  assert.ok(block.includes('Listening switch is off'));
  assert.ok(block.includes('(no audio captured)'));
});

test('listening block keeps the newest part of a long recording', () => {
  const lines = Array.from({ length: 200 }, (_, i) => ({ text: `line ${i} ` + 'x'.repeat(40), timestamp: i }));
  const block = buildListeningTranscriptBlock(lines, { listening: true, since: 0, now: 60_000, maxChars: 1000 });
  assert.ok(block.includes('truncated="oldest part dropped"'));
  assert.ok(block.includes('line 199'));
  assert.ok(!block.includes('line 0 '));
});

test('SessionTracker returns only computer-audio lines since the switch, plus the open interim', () => {
  const session = new SessionTracker();
  const t = Date.now();
  session.addTranscript({ speaker: 'interviewer', text: 'Before the recording.', timestamp: t - 5000, final: true });
  session.addTranscript({ speaker: 'interviewer', text: 'Questions one to five.', timestamp: t - 1000, final: true });
  session.addTranscript({ speaker: 'user', text: 'my own mic line', timestamp: t - 900, final: true });
  session.handleTranscript({ speaker: 'interviewer', text: 'The man wants to book', timestamp: t - 100, final: false });
  const lines = session.getSystemAudioLinesSince(t - 2000).map(l => l.text);
  assert.deepEqual(lines, ['Questions one to five.', 'The man wants to book']);
});

test('English Speaking: the examiner is named and no "state nothing about the user" note is added', () => {
  const block = hq.buildCurrentTurnBlock({ question: 'Where do you live?', grounded: false, modeType: 'english' });
  assert.ok(block.includes('the examiner'));
  assert.ok(block.includes('the test taker'));
  assert.ok(!block.includes('state nothing about it as certain fact'));
  // Other modes keep the note.
  const job = hq.buildCurrentTurnBlock({ question: 'Where do you live?', grounded: false, modeType: 'looking-for-work' });
  assert.ok(job.includes('state nothing about it as certain fact'));
});
