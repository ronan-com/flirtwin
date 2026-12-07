import test from 'node:test';
import assert from 'node:assert/strict';
import { assemblePrompt, rulesInPlainWords } from '../prompt.js';
import { GOLD } from '../gold.js';
import { FEATURES } from '../schema.js';

const cfg = on => ({ ...GOLD, features: { ...GOLD.features, ai_disclosure: on } });

test('ai_disclosure is a real switch and gold defaults it off', () => {
  assert.ok(FEATURES.includes('ai_disclosure'));
  assert.equal(GOLD.features.ai_disclosure, false);
});

test('OFF is strict: never volunteers, no creator name, still honest if asked', () => {
  const p = assemblePrompt(cfg(false));
  assert.match(p, /AI disclosure is OFF/);
  assert.match(p, /never tie it to the creator's name/);
  assert.match(p, /Never deny it and never claim to be human/);
  assert.doesNotMatch(p, /AI disclosure is ON/);
});

test('ON lets her mention it and changes the prompt', () => {
  const on = assemblePrompt(cfg(true));
  assert.match(on, /AI disclosure is ON/);
  assert.notEqual(on, assemblePrompt(cfg(false)));
  assert.match(rulesInPlainWords(cfg(true)).join('\n'), /AI disclosure is on/);
  assert.match(rulesInPlainWords(cfg(false)).join('\n'), /AI disclosure is off/);
});
