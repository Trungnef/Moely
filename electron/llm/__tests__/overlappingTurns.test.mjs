// Ported from upstream #775 (e1174756): a mic line said over the interviewer
// is not the user's question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/overlappingTurns.js');
const { wasSpokenOverOtherParty, turnsWithoutUserLines } = await import(pathToFileURL(modPath).href);

const T0 = 1_700_000_000_000;
const interviewer = { text: 'connect with the services from the Java code? What kind of certainly needed', timestamp: T0 };

test('a differently transcribed mic line 251 ms after the interviewer was spoken over them', () => {
  assert.equal(wasSpokenOverOtherParty({ text: 'What kind of certificate may be needed?', timestamp: T0 + 251 }, interviewer), true);
});

test('a user question 2.5 s after the interviewer is the user\'s own', () => {
  assert.equal(wasSpokenOverOtherParty({ text: 'What kind of certificate may be needed?', timestamp: T0 + 2_500 }, interviewer), false);
});

test('a backchannel on the other side never blocks a real user line', () => {
  assert.equal(wasSpokenOverOtherParty({ text: 'So what is the deadline?', timestamp: T0 + 100 }, { text: 'okay right', timestamp: T0 }), false);
});

test('no interviewer final, an earlier user final, or empty text: not overlapped', () => {
  assert.equal(wasSpokenOverOtherParty({ text: 'hello there friend', timestamp: T0 }, null), false);
  assert.equal(wasSpokenOverOtherParty({ text: 'hello there friend', timestamp: T0 - 50 }, interviewer), false);
  assert.equal(wasSpokenOverOtherParty({ text: '  ', timestamp: T0 + 10 }, interviewer), false);
});

test('turnsWithoutUserLines drops only the matching user line', () => {
  const turns = [
    { role: 'interviewer', text: interviewer.text, timestamp: T0 },
    { role: 'user', text: 'What kind of certificate may be needed?', timestamp: T0 + 251 },
    { role: 'user', text: 'What kind of certificate may be needed?', timestamp: T0 + 60_000 },
  ];
  const out = turnsWithoutUserLines(turns, [{ text: 'What kind of certificate may be needed?', timestamp: T0 + 251 }]);
  assert.deepEqual(out.map((t) => t.timestamp), [T0, T0 + 60_000]);
  assert.equal(turnsWithoutUserLines(turns, []), turns);
});
