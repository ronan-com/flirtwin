import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.js';
import { createMedia } from '../media.js';
import { createTelegram } from '../telegram.js';
import { createCards } from '../cards.js';

export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0'), Buffer.alloc(64, 7), Buffer.from([0xff, 0xd9])]);
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(40, 1)]);

export function tempDir(prefix = 'v4test-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Fake clock: sleep() moves time forward instead of waiting.
export function fakeClock(start = 1_000_000) {
  const c = { t: start, sleeps: [], now: () => c.t, sleep: async ms => { c.sleeps.push(ms); c.t += ms; } };
  return c;
}

export function makeEnv(fake, { cardOpts = {}, tgOpts = {}, dir } = {}) {
  const t = dir ? { dir, cleanup() {} } : tempDir();
  const clock = fakeClock();
  const db = openDb(path.join(t.dir, 'v4.sqlite'));
  const media = createMedia(db, { dataDir: t.dir, now: clock.now });
  const logs = [];
  const log = m => logs.push(m);
  const tg = createTelegram({ token: '4242:TESTTOKEN', baseUrl: fake?.url ?? 'http://127.0.0.1:1', timeoutMs: 2000, sleep: clock.sleep, log, ...tgOpts });
  const cards = createCards({ db, media, tg, now: clock.now, sleep: clock.sleep, log, ...cardOpts });
  const env = { dir: t.dir, db, media, tg, cards, clock, logs, cleanup: t.cleanup };

  // Make an item with a clean file, optionally with an approved preview.
  env.item = ({ creator = 'amy', type = 'photo', stars = 50, style = 'custom', preview = 'approved', label = 'Test' } = {}) => {
    const src = path.join(t.dir, `src-${Math.random().toString(36).slice(2)}.${type === 'photo' ? 'jpg' : 'mp4'}`);
    writeFileSync(src, type === 'photo' ? JPEG : MP4);
    const it = media.addItem({ creator, type, label, stars, cardStyle: style, srcPath: src });
    if (preview === 'none') return it;
    const pv = media.previewTarget(it.id);
    writeFileSync(pv, JPEG);
    media.setPreview(it.id, { previewPath: pv, status: ['approved', 'rejected'].includes(preview) ? 'made' : preview, boxes: 2, cover: 0.1 });
    if (preview === 'approved') media.approve(it.id);
    if (preview === 'rejected') media.reject(it.id);
    return media.get(it.id);
  };
  env.target = { chatId: 777, connectionId: 'bc_1' };
  return env;
}
