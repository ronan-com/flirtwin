// Dashboard and API server. Listens on V4_UPLOAD_HOST (default 127.0.0.1), every API call needs V4_UPLOAD_TOKEN.
import http from 'node:http';
import net from 'node:net';
import { createWriteStream, readFileSync, existsSync, mkdirSync, rmSync, createReadStream, statSync, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, loadConfig, loadEnvFile } from './config.js';
import { openDb } from './db.js';
import { createMedia, MediaError, normalizeCreator, parseStars, parseStyle, cleanLabel } from './media.js';
import { createPreviewRunner } from './preview.js';
import { createStore, ApiError } from './templates.js';
import { createConfigApi } from './config-api.js';
import { createSales } from './sales.js';
import { createRuntime } from './runtime.js';
import { createBotApi } from './bot-api.js';
import { createIntake } from './intake.js';
import { createShopServer } from './shop-server.js';

export const LIMITS = { photo: 10 * 1024 * 1024, video: 50 * 1024 * 1024 }; // Telegram bot upload limits
const PAGE_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function pageMap(dir) {
  const map = {};
  for (const f of readdirSync(dir)) {
    const type = PAGE_TYPES[path.extname(f)];
    if (type) map['/' + f] = [f, type];
  }
  if (map['/index.html']) map['/'] = map['/index.html'];
  return map;
}
const EXT_TYPE = { '.jpg': 'photo', '.jpeg': 'photo', '.png': 'photo', '.webp': 'photo', '.mp4': 'video', '.mov': 'video', '.m4v': 'video', '.webm': 'video' };
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.webm': 'video/webm' };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function magicOk(file, type) {
  const fd = openSync(file, 'r');
  const b = Buffer.alloc(16);
  const n = readSync(fd, b, 0, 16, 0);
  closeSync(fd);
  if (n < 12) return false;
  const jpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const png = b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const webp = b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
  const mp4 = b.toString('latin1', 4, 8) === 'ftyp';
  const webm = b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  return type === 'photo' ? jpeg || png || webp : mp4 || webm;
}

export function createUploadServer({ media, runPreview, token, host = '127.0.0.1', port = 3100, allowedHosts = [], tmpDir, publicDir = path.join(ROOT, 'public'), log = () => {},
  store, apiReadKey = '', apiWriteKey = '', readOnly = false, settingsInfo = {}, runtime, intake = {} }) {
  if (typeof token !== 'string' || token.length < 8) throw new Error('V4_UPLOAD_TOKEN must be set (at least 8 characters)');
  for (const [name, k] of [['V4_API_READ_KEY', apiReadKey], ['V4_API_WRITE_KEY', apiWriteKey]]) {
    if (k && (k.length < 16 || k === token)) throw new Error(`${name} must be at least 16 characters and different from V4_UPLOAD_TOKEN`);
  }
  if (apiReadKey && apiReadKey === apiWriteKey) throw new Error('V4_API_READ_KEY and V4_API_WRITE_KEY must differ');
  mkdirSync(tmpDir, { recursive: true });
  const pages = pageMap(publicDir);
  const dataDir = path.dirname(media.root);
  const settings = () => ({
    data_dir: dataDir, read_only: readOnly, upload_token_set: true, api_read_key_set: Boolean(apiReadKey),
    api_write_key_set: Boolean(apiWriteKey), bot_token_set: Boolean(settingsInfo.botTokenSet), host: settingsInfo.host ?? null, port: settingsInfo.port ?? null,
  });
  const configApi = store ? createConfigApi({ store, media, sales: createSales(store.db), settings, readOnly }) : null;
  const intakeApi = store ? createIntake({ ...intake, dir: path.join(dataDir, 'intake'), store, readOnly }) : null;
  const tokenBuf = Buffer.from(token);
  const okHosts = new Set(['127.0.0.1', 'localhost', '[::1]', ...allowedHosts]);
  const hostOk = h => okHosts.has(String(h ?? '').toLowerCase().replace(/:\d+$/, ''));

  let queue = Promise.resolve(); // one preview run at a time
  const serial = fn => { const r = queue.then(fn, fn); queue = r.catch(() => {}); return r; };

  const view = it => ({
    id: it.id, creator: it.creator, type: it.type, label: it.label, stars: it.stars, card_style: it.card_style,
    preview_status: it.preview_status, box_count: it.box_count, cover: it.cover, redo_count: it.redo_count,
    preview_note: it.preview_note, has_preview: Boolean(it.preview_path), has_clip: Boolean(media.clipPath(it)), created_at: it.created_at, updated_at: it.updated_at,
  });

  const same = (a, b) => { const x = Buffer.from(a); return x.length === b.length && timingSafeEqual(x, b); };
  const writeBuf = apiWriteKey ? Buffer.from(apiWriteKey) : null;
  const readBuf = apiReadKey ? Buffer.from(apiReadKey) : null;
  // Who is calling: the dashboard token, or a Bearer key from an outside tool.
  function authed(req) {
    if (same(String(req.headers['x-v4-token'] ?? ''), tokenBuf)) return { who: 'dashboard', canWrite: true };
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
    if (m && writeBuf && same(m[1], writeBuf)) return { who: 'api', canWrite: true };
    if (m && readBuf && same(m[1], readBuf)) return { who: 'api', canWrite: false };
    return null;
  }
  const json = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 10000) throw new HttpError(413, 'Request too large');
      chunks.push(c);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Body must be JSON'); }
  }
  const botApi = runtime && store ? createBotApi({ runtime, store, readOnly, readJson }) : null;
  const item = id => {
    const it = media.get(id);
    if (!it) throw new HttpError(404, 'Item not found');
    return it;
  };

  async function runAndStore(it, { redo }) {
    const target = media.previewTarget(it.id, redo ? it.redo_count + 1 : undefined);
    const r = await serial(() => runPreview({ input: media.abs(it.clean_path), output: target, type: it.type, strength: redo ? 1 + (it.redo_count + 1) * 0.5 : 1 })).catch(e => ({ status: 'not_done', note: `preview failed: ${e.message}` }));
    const old = it.preview_path ? media.abs(it.preview_path) : null;
    if (r.status === 'not_done') {
      rmSync(target, { force: true });
      rmSync(target.replace(/\.jpg$/, '.mp4'), { force: true });
      // A failed redo keeps the previous preview and status.
      if (redo && it.preview_path) return media.get(it.id);
      return media.setPreview(it.id, { previewPath: null, status: 'none', note: r.note, redo });
    }
    const out = media.setPreview(it.id, { previewPath: target, status: r.status, boxes: r.boxes, cover: r.cover, note: r.note ?? null, redo });
    if (old && old !== target) {
      rmSync(old, { force: true });
      rmSync(old.replace(/\.jpg$/, '.mp4'), { force: true });
    }
    return out;
  }

  async function upload(req, res, url) {
    const q = url.searchParams;
    let creator, stars, style, label;
    try {
      creator = normalizeCreator(q.get('creator'));
      stars = parseStars(q.get('stars'));
      style = parseStyle(q.get('style'));
      label = cleanLabel(q.get('label') ?? '');
    } catch (e) { throw new HttpError(400, e.message); }
    const name = String(q.get('name') ?? '');
    const ext = path.extname(name).toLowerCase();
    const type = EXT_TYPE[ext];
    if (!type) throw new HttpError(400, 'File must be a jpg, png, webp, mp4, mov, m4v or webm');
    const declared = Number(req.headers['content-length']);
    if (declared > LIMITS[type]) throw new HttpError(413, `A ${type} can be at most ${LIMITS[type] / 1048576} MB`);
    const tmp = path.join(tmpDir, `up-${randomBytes(6).toString('hex')}${ext}`);
    let size = 0;
    try {
      await new Promise((resolve, reject) => {
        const out = createWriteStream(tmp);
        req.on('data', c => {
          size += c.length;
          if (size > LIMITS[type]) { req.unpipe(out); out.destroy(); reject(new HttpError(413, `A ${type} can be at most ${LIMITS[type] / 1048576} MB`)); }
        });
        req.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        req.pipe(out);
      });
      if (!size) throw new HttpError(400, 'The file is empty');
      if (!magicOk(tmp, type)) throw new HttpError(400, `That file does not look like a real ${type}`);
      const it = media.addItem({ creator, type, label, stars, cardStyle: style, srcPath: tmp, ext, move: true });
      return { item: view(await runAndStore(it, { redo: false })) };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  function sendFile(res, file, type) {
    if (!existsSync(file)) throw new HttpError(404, 'File not found');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': statSync(file).size });
    createReadStream(file).pipe(res);
  }

  async function api(req, res, url) {
    const auth = authed(req);
    if (!auth) throw new HttpError(401, 'Token missing or wrong');
    if (intakeApi && await intakeApi(req, res, url, auth)) return;
    if (configApi && await configApi(req, res, url, auth)) return;
    if (botApi && await botApi(req, res, url, auth)) return;
    const p = url.pathname;
    const get = req.method === 'GET';
    let m;
    if (!get) { // every media change is a write
      if (!auth.canWrite) throw new HttpError(403, 'This key can only read.');
      if (readOnly) throw new HttpError(403, 'The server is in read-only mode. Nothing can be saved.');
    }
    if (get && p === '/api/items') {
      let items;
      try { items = media.list(url.searchParams.get('creator') || undefined); } catch (e) { throw new HttpError(400, e.message); }
      return json(res, 200, { items: items.map(view) });
    }
    if (req.method === 'POST' && p === '/api/upload') return json(res, 200, await upload(req, res, url));
    if ((m = /^\/api\/items\/(\d+)(?:\/(preview|clip|clean|approve|redo|reject|update))?$/.exec(p))) {
      const id = Number(m[1]);
      const act = m[2];
      if (get && !act) return json(res, 200, { item: view(item(id)) });
      if (get && act === 'preview') {
        const it = item(id);
        if (!it.preview_path) throw new HttpError(404, 'No preview yet');
        return sendFile(res, media.abs(it.preview_path), 'image/jpeg');
      }
      if (get && act === 'clip') {
        const file = media.clipPath(item(id));
        if (!file) throw new HttpError(404, 'No moving preview');
        return sendFile(res, file, 'video/mp4');
      }
      if (get && act === 'clean') {
        const it = item(id);
        return sendFile(res, media.abs(it.clean_path), MIME[path.extname(it.clean_path).toLowerCase()] ?? 'application/octet-stream');
      }
      if (req.method === 'POST' && act) {
        const it = item(id);
        if (act === 'approve') return json(res, 200, { item: view(media.approve(id)) });
        if (act === 'reject') return json(res, 200, { item: view(media.reject(id)) });
        if (act === 'redo') return json(res, 200, { item: view(await runAndStore(it, { redo: true })) });
        if (act === 'update') {
          const b = await readJson(req);
          return json(res, 200, { item: view(media.update(id, { label: b.label, stars: b.stars, cardStyle: b.card_style })) });
        }
      }
    }
    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
    try {
      if (!hostOk(req.headers.host)) throw new HttpError(403, 'Host not allowed');
      if (req.method !== 'GET' && req.headers.origin) {
        let oh = '';
        try { oh = new URL(req.headers.origin).host; } catch { /* bad origin */ }
        if (!hostOk(oh)) throw new HttpError(403, 'Origin not allowed');
      }
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && pages[url.pathname]) {
        const [file, type] = pages[url.pathname];
        res.writeHead(200, { 'Content-Type': type });
        return res.end(readFileSync(path.join(publicDir, file)));
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e instanceof HttpError || e instanceof ApiError ? e.status : e instanceof MediaError ? (e.message === 'Item not found' ? 404 : 400) : 500;
      if (status === 500) log(`upload server error: ${e.stack}`);
      if (!res.headersSent) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...(status === 413 || status === 400 ? { Connection: 'close' } : {}) });
        res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong' : e.message, ...(e instanceof ApiError ? e.extra : {}) }));
      } else res.destroy();
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server.address()));
    }),
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// ---- start from the command line ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Node's 250 ms per address is too short on slow links and made every Telegram call time out.
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  loadEnvFile();
  const cfg = loadConfig();
  const db = openDb(cfg.dbFile);
  const media = createMedia(db, { dataDir: cfg.dataDir });
  const store = createStore(db, { mediaCreator: id => media.get(id)?.creator ?? null });
  const runPreview = createPreviewRunner({ python: cfg.previewPython, ffmpeg: process.env.V4_FFMPEG });
  const log = m => console.error(`${new Date().toISOString()} ${m}`);
  const runtime = createRuntime({ cfg, db, media, store, log });
  const app = createUploadServer({
    media, runPreview, store, runtime, token: cfg.uploadToken, apiReadKey: cfg.apiReadKey, apiWriteKey: cfg.apiWriteKey, readOnly: cfg.readOnly,
    settingsInfo: { botTokenSet: Boolean(cfg.botToken), host: cfg.host, port: cfg.port }, host: cfg.host, port: cfg.port, allowedHosts: cfg.allowedHosts,
    tmpDir: path.join(cfg.dataDir, 'tmp'), log: console.error, intake: { url: cfg.intakeUrl },
  });
  const addr = await app.listen();
  if (!['127.0.0.1', '::1', 'localhost'].includes(cfg.host)) console.log(`WARNING: bound to ${cfg.host}. Only publish this port to a trusted network.`);
  console.log(`Dashboard: http://${addr.address === '::1' ? '[::1]' : addr.address}:${addr.port}/  (data: ${cfg.dataDir})`);
  const { bot, control, model } = runtime;
  if (!bot) console.log('Bot: not started (V4_BOT_TOKEN is not set).');
  else {
    console.log(`Bot: starting. Test mode ${control.testMode().on ? 'on' : 'OFF'}${control.stopped() ? ', emergency stop ON' : ''}.`);
    if (!model.ready) console.log('Bot: V4_MODEL_API_KEY is not set, so it cannot write replies.');
    bot.run().catch(e => { log(`bot stopped: ${e.message}`); process.exit(1); });
  }
  let shop = null;
  if (cfg.shopPort && bot) {
    shop = createShopServer({ db, media, accounts: runtime.accounts, control, cards: bot.cards, botToken: cfg.botToken, openerToken: cfg.shopBotToken || cfg.botToken, dataDir: cfg.dataDir, log });
    shop.listen(cfg.shopPort, '127.0.0.1', () => console.log(`Shop page: http://127.0.0.1:${cfg.shopPort}/`));
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await bot?.stop();
    shop?.closeAllConnections();
    shop?.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
