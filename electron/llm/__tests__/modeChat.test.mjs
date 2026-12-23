// Overlay chat with an interview profile active (electron/llm/modeChat.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const m = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/modeChat.js')).href);

const modes = (templateType, block = '<reference_file name="facts.md">FACTS</reference_file>') => ({
  getActiveMode: () => (templateType ? { templateType } : null),
  getActiveModeSystemPromptSuffix: () => 'SUFFIX',
  buildActiveModeContextBlock: () => block,
});

test('an interview profile gives the typed chat its instructions and documents', () => {
  const prompt = m.buildModeChatPrompt(false, modes('looking-for-work'));
  assert.match(prompt, /## ACTIVE MODE\nSUFFIX/);
  assert.match(prompt, /FACTS/);
  assert.ok(prompt.indexOf('TYPED IN THE CHAT BOX') > prompt.indexOf('FACTS'));
  assert.equal(m.hasModeChat(modes('looking-for-work')), true);
  assert.match(m.buildModeChatPrompt(true, modes('looking-for-work')), /FACTS/);
});

test('no mode, General, English and a mode without content keep the generic chat', () => {
  for (const mm of [modes(null), modes('general'), modes('english'), modes('looking-for-work', '')]) {
    assert.equal(m.buildModeChatPrompt(false, mm), null);
    assert.equal(m.hasModeChat(mm), false);
  }
});
