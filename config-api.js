// Routes under /api/ for settings: creators, templates, versions, log, prompt view, sales, settings.
// upload-server.js calls handle() first; it returns false for paths that are not ours.
import { SCHEMA, validate } from './schema.js';
import { assemblePrompt, rulesInPlainWords } from './prompt.js';
import { ApiError } from './templates.js';

const MAX_BODY = 200000;
const SCOPES = { creators: 'creator', templates: 'template' };

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new ApiError(413, 'Request too large');
    chunks.push(c);
  }
  if (!size) return {};
  let b;
  try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ApiError(400, 'Body must be JSON'); }
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new ApiError(400, 'Body must be a JSON object');
  return b;
}
const intParam = (v, name) => {
  if (v === null || v === undefined || v === '') return undefined;
  if (!/^\d+$/.test(String(v))) throw new ApiError(400, `${name} must be a whole number`);
  return Number(v);
};

export function createConfigApi({ store, media, sales, settings, readOnly = false }) {
  const send = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  // A write is refused for read keys, and for everyone in read-only mode.
  const allowWrite = auth => {
    if (!auth.canWrite) throw new ApiError(403, 'This key can only read.');
    if (readOnly) throw new ApiError(403, 'The server is in read-only mode. Nothing can be saved.');
  };

  function creatorList() {
    const counts = new Map(media.creators().map(r => [r.creator, r.items]));
    const out = store.creators().map(c => ({ ...c, items: counts.get(c.creator) ?? 0 }));
    for (const [creator, items] of counts) if (!out.some(c => c.creator === creator)) out.push({ creator, name: creator, items, configured: false });
    return out.sort((a, b) => a.creator.localeCompare(b.creator));
  }

  function assembleSaved(scope, target, url) {
    const version = intParam(url.searchParams.get('version'), 'version');
    const doc = store.getConfig(scope, target, version);
    const offerDue = url.searchParams.get('offer_due') === '1';
    return { version: doc.version, offer_due: offerDue, prompt: assemblePrompt(doc.config, { offerDue }), rules: rulesInPlainWords(doc.config) };
  }

  return async function handle(req, res, url, auth) {
    const p = url.pathname;
    const method = req.method;
    const get = method === 'GET';
    let m;

    if (get && p === '/api/me') return send(res, 200, { who: auth.who, can_write: auth.canWrite && !readOnly, read_only: readOnly }), true;
    if (get && p === '/api/schema') return send(res, 200, SCHEMA), true;
    if (get && p === '/api/settings') return send(res, 200, settings()), true;
    if (get && p === '/api/sales') return send(res, 200, sales.summary()), true;
    if (get && p === '/api/log') {
      const limit = Math.min(intParam(url.searchParams.get('limit'), 'limit') ?? 100, 100);
      return send(res, 200, { log: store.log(limit) }), true;
    }
    if (method === 'POST' && p === '/api/assemble') {
      const b = await readBody(req);
      if (b.config === null || typeof b.config !== 'object' || Array.isArray(b.config)) throw new ApiError(400, 'config must be an object');
      const r = validate(b.config);
      return send(res, 200, {
        prompt: assemblePrompt(r.clean, { offerDue: b.offer_due === true }), rules: rulesInPlainWords(r.clean),
        errors: r.errors, warnings: r.warnings,
      }), true;
    }

    if (p === '/api/creators') {
      if (get) return send(res, 200, { creators: creatorList() }), true;
      if (method === 'POST') {
        allowWrite(auth);
        const b = await readBody(req);
        return send(res, 200, store.createCreator({ name: b.name, template: b.template ?? 'gold', who: auth.who })), true;
      }
    }
    if (p === '/api/templates') {
      if (get) return send(res, 200, { templates: store.templates() }), true;
      if (method === 'POST') {
        allowWrite(auth);
        const b = await readBody(req);
        return send(res, 200, store.createTemplate({ name: b.name, config: b.config, from_template: b.from_template, note: b.note, who: auth.who })), true;
      }
    }

    if (!(m = /^\/api\/(creators|templates)\/([^/]+)\/([a-z-]+)$/.exec(p))) return false;
    const scope = SCOPES[m[1]];
    let target;
    try { target = decodeURIComponent(m[2]); } catch { throw new ApiError(400, 'Bad name'); }
    const act = m[3];
    target = scope === 'creator' ? store.needCreator(target) : store.needTemplate(target);

    if (get && act === 'config') {
      const d = store.getConfig(scope, target, intParam(url.searchParams.get('version'), 'version'));
      return send(res, 200, d), true;
    }
    if (get && act === 'history') return send(res, 200, { history: store.history(scope, target) }), true;
    if (get && act === 'assemble') return send(res, 200, assembleSaved(scope, target, url)), true;
    if (!get && method !== 'POST') return false;
    if (get) return false;

    const b = await readBody(req);
    if (act === 'check') return send(res, 200, store.check(scope, target, { config: b.config, base_version: b.base_version })), true;
    if (act === 'apply-template' && scope === 'creator') {
      if (b.dry_run !== true) allowWrite(auth);
      return send(res, 200, store.applyTemplate(target, { template: b.template, section: b.section, base_version: b.base_version, note: b.note, dry_run: b.dry_run === true, who: auth.who })), true;
    }
    if (act === 'save') { allowWrite(auth); return send(res, 200, store.save(scope, target, { config: b.config, base_version: b.base_version, note: b.note, who: auth.who })), true; }
    if (act === 'toggle') { allowWrite(auth); return send(res, 200, store.toggle(scope, target, { feature: b.feature, value: b.value, base_version: b.base_version, note: b.note, who: auth.who })), true; }
    if (act === 'rollback') { allowWrite(auth); return send(res, 200, store.rollback(scope, target, { to_version: b.to_version, base_version: b.base_version, note: b.note, who: auth.who })), true; }
    return false;
  };
}
