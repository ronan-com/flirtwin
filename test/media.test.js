import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { makeEnv, JPEG } from '../testlib/util.js';
import { MediaError, parseStars, normalizeCreator, cleanLabel } from '../media.js';

let env;
beforeEach(() => { env = makeEnv(null); });
afterEach(() => env.cleanup());

test('add item stores the clean file under media/<creator>/ and starts with no preview', () => {
  const it = env.item({ creator: 'Amy Lee', preview: 'none', stars: 30, style: 'telegram', type: 'video', label: 'Pool' });
  assert.equal(it.creator, 'amy-lee');
  assert.match(it.clean_path, /^media\/amy-lee\/.+\.mp4$/);
  assert.ok(existsSync(env.media.abs(it.clean_path)));
  assert.equal(it.preview_status, 'none');
  assert.equal(it.preview_path, null);
  assert.equal(it.type, 'video');
  assert.equal(it.stars, 30);
  assert.equal(it.card_style, 'telegram');
  assert.ok(it.created_at && it.updated_at);
});

test('validation: price 1 to 25000 whole numbers, style, creator, label, extension', () => {
  for (const bad of [0, -1, 25001, 1.5, 'abc', '', null, undefined, NaN]) assert.throws(() => parseStars(bad), MediaError, String(bad));
  for (const good of [1, 25000, '50']) assert.ok(parseStars(good));
  for (const bad of ['', '../x', 'a/b', '.hidden', 'x'.repeat(41), null]) assert.throws(() => normalizeCreator(bad), MediaError, String(bad));
  assert.equal(normalizeCreator('  Demo Creator '), 'demo-creator');
  assert.equal(cleanLabel('Pool — day – 1'), 'Pool - day - 1');
  assert.throws(() => cleanLabel('x'.repeat(33)), MediaError);
  const src = path.join(env.dir, 'a.exe');
  writeFileSync(src, 'x');
  assert.throws(() => env.media.addItem({ creator: 'amy', type: 'photo', stars: 5, cardStyle: 'custom', srcPath: src }), /not allowed/);
  const jpg = path.join(env.dir, 'a.jpg');
  writeFileSync(jpg, JPEG);
  assert.throws(() => env.media.addItem({ creator: 'amy', type: 'photo', stars: 0, cardStyle: 'custom', srcPath: jpg }), MediaError);
  assert.throws(() => env.media.addItem({ creator: 'amy', type: 'photo', stars: 5, cardStyle: 'fancy', srcPath: jpg }), MediaError);
  assert.throws(() => env.media.addItem({ creator: 'amy', type: 'gif', stars: 5, cardStyle: 'custom', srcPath: jpg }), MediaError);
  assert.equal(env.media.list().length, 0);
});

test('preview status changes: none, made, needs_check, approved, rejected', () => {
  const it = env.item({ preview: 'none' });
  assert.throws(() => env.media.approve(it.id), MediaError);
  assert.throws(() => env.media.reject(it.id), MediaError);
  const pv = env.media.previewTarget(it.id);
  writeFileSync(pv, JPEG);
  let s = env.media.setPreview(it.id, { previewPath: pv, status: 'needs_check', boxes: 0, cover: 1 });
  assert.equal(s.preview_status, 'needs_check');
  assert.equal(s.box_count, 0);
  assert.equal(s.cover, 1);
  s = env.media.setPreview(it.id, { previewPath: pv, status: 'made', boxes: 3, cover: 0.2 });
  assert.equal(s.preview_status, 'made');
  assert.equal(env.media.approve(it.id).preview_status, 'approved');
  assert.equal(env.media.approve(it.id).preview_status, 'approved'); // idempotent
  assert.equal(env.media.reject(it.id).preview_status, 'rejected');
  assert.throws(() => env.media.approve(it.id), /redone/);
  s = env.media.setPreview(it.id, { previewPath: pv, status: 'made', redo: true });
  assert.equal(s.preview_status, 'made');
  assert.equal(s.redo_count, 1);
  assert.throws(() => env.media.setPreview(it.id, { previewPath: pv, status: 'approved' }), /Bad preview status/);
});

test('approve needs the preview file to exist', () => {
  const it = env.item({ preview: 'made' });
  env.media.removeFiles(it.id);
  assert.throws(() => env.media.approve(it.id), /missing/);
});

test('update validates, list and creators group per creator, paths cannot escape', () => {
  const a = env.item({ creator: 'amy', preview: 'none' });
  env.item({ creator: 'bea', preview: 'none' });
  env.item({ creator: 'amy', preview: 'none' });
  const u = env.media.update(a.id, { label: 'New', stars: 99, cardStyle: 'telegram' });
  assert.deepEqual([u.label, u.stars, u.card_style], ['New', 99, 'telegram']);
  assert.throws(() => env.media.update(a.id, { stars: 25001 }), MediaError);
  assert.throws(() => env.media.update(a.id, { cardStyle: 'x' }), MediaError);
  assert.throws(() => env.media.update(9999, { stars: 5 }), /not found/);
  assert.equal(env.media.list('amy').length, 2);
  assert.equal(env.media.list().length, 3);
  assert.deepEqual(env.media.creators().map(g => [g.creator, g.items]), [['amy', 2], ['bea', 1]]);
  assert.throws(() => env.media.abs('../etc/passwd'), /outside/);
  assert.throws(() => env.media.abs('media/../../x'), /outside/);
});
