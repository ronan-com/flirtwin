// Media library: items per creator, files under <dataDir>/media/<creator>/.
import { mkdirSync, copyFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const PREVIEW_STATUSES = ['none', 'made', 'needs_check', 'approved', 'rejected'];
export const CARD_STYLES = ['telegram', 'custom'];
export const TYPES = ['photo', 'video'];
export const MIN_STARS = 1;
export const MAX_STARS = 25000;
const CREATOR_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const EXT = { photo: ['.jpg', '.jpeg', '.png', '.webp'], video: ['.mp4', '.mov', '.m4v', '.webm'] };

export class MediaError extends Error {}

export function normalizeCreator(g) {
  const s = String(g ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!CREATOR_RE.test(s)) throw new MediaError('Creator name must be 1 to 40 letters, numbers, dash or underscore');
  return s;
}
export function parseStars(v) {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  if (!Number.isInteger(n) || n < MIN_STARS || n > MAX_STARS) throw new MediaError(`Price must be a whole number from ${MIN_STARS} to ${MAX_STARS} Stars`);
  return n;
}
export function parseStyle(s) {
  if (!CARD_STYLES.includes(s)) throw new MediaError('Card style must be telegram or custom');
  return s;
}
// Labels can show up in fan text (invoice title), so dashes are replaced by a plain hyphen.
export function cleanLabel(l) {
  const s = String(l ?? '').replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim();
  if (s.length > 32) throw new MediaError('Label can be at most 32 characters');
  return s;
}

export function createMedia(db, { dataDir, now = () => Date.now() }) {
  const root = path.resolve(dataDir, 'media');

  const abs = rel => {
    const p = path.resolve(dataDir, rel);
    if (p !== root && !p.startsWith(root + path.sep)) throw new MediaError('Path outside the media folder');
    return p;
  };
  const get = id => db.prepare('SELECT * FROM items WHERE id=?').get(id);
  const need = id => {
    const it = get(id);
    if (!it) throw new MediaError('Item not found');
    return it;
  };
  const touch = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE items SET ${keys.map(k => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map(k => fields[k]), now(), id);
    return get(id);
  };

  return {
    root,
    abs,
    get,

    // srcPath is a file already on disk (it is copied, or moved when move=true).
    addItem({ creator, type, label = '', stars, cardStyle, srcPath, ext, move = false }) {
      creator = normalizeCreator(creator);
      if (!TYPES.includes(type)) throw new MediaError('Type must be photo or video');
      stars = parseStars(stars);
      cardStyle = parseStyle(cardStyle);
      label = cleanLabel(label);
      ext = String(ext || path.extname(srcPath)).toLowerCase();
      if (!EXT[type].includes(ext)) throw new MediaError(`File type ${ext || '(none)'} is not allowed for a ${type}`);
      const dir = path.join(root, creator);
      mkdirSync(dir, { recursive: true });
      const name = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}${ext}`;
      const dest = path.join(dir, name);
      if (move) renameSync(srcPath, dest); else copyFileSync(srcPath, dest);
      const t = now();
      const r = db.prepare(
        `INSERT INTO items (creator,type,label,stars,card_style,clean_path,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
      ).run(creator, type, label, stars, cardStyle, path.relative(dataDir, dest), t, t);
      return get(Number(r.lastInsertRowid));
    },

    // Where the preview for this item should be written (no extension games: always .jpg).
    previewTarget(id, n) {
      const it = need(id);
      const dir = path.join(root, it.creator);
      mkdirSync(dir, { recursive: true });
      return path.join(dir, `${path.basename(it.clean_path, path.extname(it.clean_path))}-preview-${n ?? it.redo_count}.jpg`);
    },

    // The moving preview of a video, next to its still picture. null when there is none.
    clipPath(it) {
      if (it.type !== 'video' || !it.preview_path) return null;
      const file = abs(it.preview_path.replace(/\.jpg$/, '.mp4'));
      return existsSync(file) ? file : null;
    },

    list(creator) {
      return creator
        ? db.prepare('SELECT * FROM items WHERE creator=? ORDER BY id').all(normalizeCreator(creator))
        : db.prepare('SELECT * FROM items ORDER BY creator, id').all();
    },
    creators() {
      return db.prepare('SELECT creator, COUNT(*) AS items FROM items GROUP BY creator ORDER BY creator').all();
    },

    update(id, { label, stars, cardStyle }) {
      need(id);
      const f = {};
      if (label !== undefined) f.label = cleanLabel(label);
      if (stars !== undefined) f.stars = parseStars(stars);
      if (cardStyle !== undefined) f.card_style = parseStyle(cardStyle);
      return Object.keys(f).length ? touch(id, f) : get(id);
    },

    // A new preview replaces the old one: stored Telegram file ids for the old picture are dropped.
    setPreview(id, { previewPath, status, boxes = null, cover = null, note = null, redo = false }) {
      const it = need(id);
      if (!['made', 'needs_check', 'none'].includes(status)) throw new MediaError('Bad preview status');
      db.prepare("DELETE FROM file_ids WHERE item_id=? AND kind='preview'").run(id);
      return touch(id, {
        preview_path: previewPath ? path.relative(dataDir, previewPath) : null,
        preview_status: status,
        box_count: boxes,
        cover,
        preview_note: note,
        redo_count: it.redo_count + (redo ? 1 : 0),
      });
    },

    approve(id) {
      const it = need(id);
      if (it.preview_status === 'approved') return it;
      if (!['made', 'needs_check'].includes(it.preview_status)) throw new MediaError('Only a made preview can be approved (rejected ones must be redone first)');
      if (!it.preview_path || !existsSync(abs(it.preview_path))) throw new MediaError('The preview file is missing');
      return touch(id, { preview_status: 'approved' });
    },
    reject(id) {
      const it = need(id);
      if (it.preview_status === 'none') throw new MediaError('There is no preview to reject');
      return touch(id, { preview_status: 'rejected' });
    },

    getFileId(itemId, kind, botId) {
      return db.prepare('SELECT file_id FROM file_ids WHERE item_id=? AND kind=? AND bot_id=?').get(itemId, kind, String(botId))?.file_id ?? null;
    },
    setFileId(itemId, kind, botId, fileId) {
      db.prepare('INSERT OR REPLACE INTO file_ids (item_id,kind,bot_id,file_id,created_at) VALUES (?,?,?,?,?)').run(itemId, kind, String(botId), fileId, now());
    },
    dropFileId(itemId, kind, botId) {
      db.prepare('DELETE FROM file_ids WHERE item_id=? AND kind=? AND bot_id=?').run(itemId, kind, String(botId));
    },

    removeFiles(id) {
      const it = need(id);
      for (const p of [it.clean_path, it.preview_path, it.preview_path?.replace(/\.jpg$/, '.mp4')]) if (p) rmSync(abs(p), { force: true });
    },
  };
}
