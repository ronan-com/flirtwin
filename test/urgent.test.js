import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createPacer } from '../send.js';

test('a paid delivery does not wait, and the next normal send still does', async () => {
  const sleeps = [];
  const pacer = createPacer({ db: openDb(':memory:'), now: () => 1000000, sleep: async ms => { sleeps.push(ms); } });
  await pacer.run('c', async () => {});
  await pacer.run('c', async () => {}, undefined, true);
  assert.deepEqual(sleeps, []);
  await pacer.run('c', async () => {});
  assert.deepEqual(sleeps, [20000]);
});
