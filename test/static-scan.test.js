import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEND_METHODS = /\b(send(Message|Photo|Video|Document|Animation|Audio|Voice|VideoNote|MediaGroup|PaidMedia|Sticker|Invoice|Location|Venue|Contact|Poll|Dice|ChatAction|Gift|Checklist|MessageDraft)|copyMessages?|forwardMessages?)\b/;
const ONLY_SENDER = 'send.js';

// Returns a list of problems found in one file's text.
export function scanSource(name, text) {
  const problems = [];
  if (name !== ONLY_SENDER) {
    text.split('\n').forEach((line, i) => {
      if (SEND_METHODS.test(line)) problems.push(`${name}:${i + 1} names a Telegram send method`);
    });
    if (name !== 'telegram.js') {
      // every client call outside send.js must use a plain string literal method that is not send-like
      for (const m of text.matchAll(/\.call\(\s*([^,)\s][^,)]*)/g)) {
        const arg = m[1].trim();
        const lit = /^(['"`])([A-Za-z]+)\1$/.exec(arg);
        if (!lit || /^(send|copy|forward)/i.test(lit[2])) problems.push(`${name}: .call(${arg}) is not a safe literal method`);
      }
    }
  }
  return problems;
}

const files = readdirSync(ROOT).filter(f => f.endsWith('.js'));

test('the scan sees the real files', () => {
  assert.ok(files.includes('send.js') && files.includes('cards.js') && files.includes('upload-server.js'));
  assert.ok(SEND_METHODS.test(readFileSync(path.join(ROOT, 'send.js'), 'utf8')), 'send.js should name the methods');
});

test('no v4/*.js file other than send.js calls or names a Telegram send method', () => {
  const all = files.flatMap(f => scanSource(f, readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepEqual(all, []);
});

test('the scanner itself catches violations', () => {
  assert.equal(scanSource('cards.js', "await tg.call('sendPhoto', {})").length >= 1, true);
  assert.equal(scanSource('x.js', "await tg.call(method, {})").length, 1);
  assert.equal(scanSource('x.js', "fetch(url + 'sendMessage')").length, 1);
  assert.equal(scanSource('x.js', "tg.call('copyMessage', {})").length >= 1, true);
  assert.deepEqual(scanSource('x.js', "tg.call('createInvoiceLink', {})"), []);
  assert.deepEqual(scanSource('send.js', "tg.call(method, fields)"), []);
});
