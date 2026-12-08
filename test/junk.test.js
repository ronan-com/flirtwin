import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanReply } from '../model.js';

test('model tokens and markup are never sent, hearts are', () => {
  for (const bad of ['<\uFF5Cbegin\u2581of\u2581sentence\uFF5C><?xml version="1.0"?>', 'hey <br> you', '<|im_end|>']) {
    assert.ok(cleanReply(bad).problem, bad);
  }
  assert.equal(cleanReply('miss you <3').text, 'miss you <3');
});
