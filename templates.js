// Settings store: creators, one config document per creator, named templates, immutable numbered versions
// for both, and the change log (the log is the versions table read newest first).
// Everything is in the same sqlite file as the media library.
import { tx } from './db.js';
import { normalizeCreator } from './media.js';
import { SCHEMA, FEATURES, validate, diffConfig, clone, isObj, pathLabel } from './schema.js';
import { GOLD } from './gold.js';

export class ApiError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
export const SECTIONS = ['all', 'prompts', 'switches', 'offers'];
export const WHO = ['dashboard', 'api'];

const TABLES = `
CREATE TABLE IF NOT EXISTS creators (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
  name TEXT PRIMARY KEY,
  built_in INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS config_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK (scope IN ('creator','template')),
  target TEXT NOT NULL,
  version INTEGER NOT NULL,
  config TEXT NOT NULL,
  who TEXT NOT NULL CHECK (who IN ('dashboard','api')),
  kind TEXT NOT NULL CHECK (kind IN ('create','save','toggle','rollback','apply')),
  fields TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (scope, target, version)
);
CREATE INDEX IF NOT EXISTS config_versions_log ON config_versions (id DESC);
CREATE TRIGGER IF NOT EXISTS config_versions_no_update BEFORE UPDATE ON config_versions BEGIN SELECT RAISE(ABORT, 'versions can not be changed'); END;
CREATE TRIGGER IF NOT EXISTS config_versions_no_delete BEFORE DELETE ON config_versions BEGIN SELECT RAISE(ABORT, 'versions can not be deleted'); END;
`;

const cleanName = s => {
  const t = String(s ?? '').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
  if (!t) throw new ApiError(400, 'A name is needed.');
  if (t.length > 40) throw new ApiError(400, 'The name can be at most 40 characters.');
  return t;
};
const slugOf = s => {
  try { return normalizeCreator(s); } catch { throw new ApiError(400, 'Use 1 to 40 letters, numbers, dash or underscore.'); }
};
const cleanNote = n => {
  if (n === undefined || n === null || n === '') return null;
  if (typeof n !== 'string') throw new ApiError(400, 'The note must be text.');
  const t = n.replace(/[–—]/g, '-').trim();
  if (t.length > 300) throw new ApiError(400, 'The note can be at most 300 characters.');
  return t || null;
};

// Templates never hold media ids or the Bot switch (each creator picks their own media; Bot is per creator).
function forTemplate(cfg) {
  const c = clone(cfg);
  if (isObj(c.features)) c.features.bot = false;
  if (Array.isArray(c.ladder?.steps)) c.ladder.steps.forEach(s => { if (isObj(s)) s.media = []; });
  if (isObj(c.bundle)) c.bundle.media = [];
  return c;
}

export function createStore(db, { now = () => Date.now(), mediaCreator = () => null } = {}) {
  db.exec(TABLES);
  // mediaCreator(id) returns the creator slug an item belongs to, or null when there is no such item.
  const mediaOkFor = creator => id => mediaCreator(id) === creator;

  const row = (scope, target, version) => (version === undefined
    ? db.prepare('SELECT * FROM config_versions WHERE scope=? AND target=? ORDER BY version DESC LIMIT 1').get(scope, target)
    : db.prepare('SELECT * FROM config_versions WHERE scope=? AND target=? AND version=?').get(scope, target, version));
  const pack = r => r && ({
    scope: r.scope, target: r.target, version: r.version, config: JSON.parse(r.config), who: r.who, kind: r.kind,
    fields: JSON.parse(r.fields).map(p => ({ path: p, label: pathLabel(p) })), note: r.note, created_at: r.created_at,
  });
  const insert = (scope, target, version, config, { who, kind, fields, note }) => {
    db.prepare('INSERT INTO config_versions (scope,target,version,config,who,kind,fields,note,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(scope, target, version, JSON.stringify(config), who, kind, JSON.stringify(fields), note, now());
  };
  const checkWho = who => { if (!WHO.includes(who)) throw new ApiError(500, 'Missing who'); };
  const checkBase = base => {
    if (!Number.isInteger(base) || base < 1) throw new ApiError(400, 'base_version is needed: the version number you started from.');
  };
  const latest = (scope, target) => {
    const r = row(scope, target);
    if (!r) throw new ApiError(404, scope === 'creator' ? 'No such creator.' : 'No such template.');
    return pack(r);
  };
  const stale = cur => new ApiError(409, `This changed since you opened it. It is now version ${cur.version}. Reload to see it.`, { code: 'stale', current_version: cur.version });
  const ctxFor = (scope, target) => (scope === 'creator' ? { mediaOk: mediaOkFor(target) } : {});
  // Prepare a document for the scope and check it. Throws 400 with the messages when it has errors.
  function prepare(scope, target, doc, { allowErrors = false } = {}) {
    const input = scope === 'template' && isObj(doc) ? forTemplate(doc) : doc;
    const r = validate(input, ctxFor(scope, target));
    if (r.errors.length && !allowErrors) throw new ApiError(400, r.errors[0].message, { errors: r.errors, warnings: r.warnings });
    return r;
  }

  function writeNew(scope, target, cur, config, meta) {
    const version = cur.version + 1;
    insert(scope, target, version, config, meta);
    return pack(row(scope, target, version));
  }

  function save(scope, target, { config, base_version, who, note, kind = 'save', summary }) {
    checkWho(who);
    note = cleanNote(note);
    return tx(db, () => {
      const cur = latest(scope, target);
      checkBase(base_version);
      if (base_version !== cur.version) throw stale(cur);
      const r = prepare(scope, target, config);
      const diff = diffConfig(cur.config, r.clean);
      if (!diff.length) return { unchanged: true, version: cur.version, config: cur.config, warnings: r.warnings, diff, needs_media: r.needs_media };
      const out = writeNew(scope, target, cur, r.clean, { who, kind, fields: diff.map(d => d.path), note: note ?? summary ?? null });
      return { unchanged: false, version: out.version, config: out.config, warnings: r.warnings, diff, needs_media: r.needs_media };
    });
  }

  // Shows what a save would do. Writes nothing.
  function check(scope, target, { config, base_version }) {
    const cur = latest(scope, target);
    const r = prepare(scope, target, config, { allowErrors: true });
    const diff = diffConfig(cur.config, r.clean);
    const isStale = Number.isInteger(base_version) && base_version !== cur.version;
    const errors = [...r.errors];
    if (isStale) errors.unshift({ path: '', message: `This changed since you opened it. It is now version ${cur.version}. Reload to see it.` });
    return { ok: errors.length === 0, errors, warnings: r.warnings, diff, needs_media: r.needs_media, current_version: cur.version, stale: isStale };
  }

  function toggle(scope, target, { feature, value, base_version, who, note }) {
    if (!FEATURES.includes(feature)) throw new ApiError(400, `Unknown switch "${feature}".`);
    if (typeof value !== 'boolean') throw new ApiError(400, 'The value must be true or false.');
    if (scope === 'template' && feature === 'bot') throw new ApiError(400, 'A template has no Bot switch. Each creator has their own.');
    const cur = latest(scope, target);
    const cfg = clone(cur.config);
    cfg.features[feature] = value;
    const label = SCHEMA.features.find(f => f.key === feature).label;
    return save(scope, target, { config: cfg, base_version: base_version ?? cur.version, who, note, kind: 'toggle', summary: `${label} ${value ? 'on' : 'off'}` });
  }

  function rollback(scope, target, { to_version, base_version, who, note }) {
    if (!Number.isInteger(to_version) || to_version < 1) throw new ApiError(400, 'to_version is needed: the version to go back to.');
    const cur = latest(scope, target);
    const old = row(scope, target, to_version);
    if (!old) throw new ApiError(404, `There is no version ${to_version}.`);
    if (to_version === cur.version) throw new ApiError(400, `Version ${to_version} is already the running one.`);
    return save(scope, target, { config: JSON.parse(old.config), base_version: base_version ?? cur.version, who, note, kind: 'rollback', summary: `Rolled back to version ${to_version}` });
  }

  function history(scope, target, limit = 100) {
    latest(scope, target);
    return db.prepare('SELECT * FROM config_versions WHERE scope=? AND target=? ORDER BY version DESC LIMIT ?').all(scope, target, limit)
      .map(r => { const p = pack(r); delete p.config; return p; });
  }
  function log(limit = 100) {
    return db.prepare('SELECT * FROM config_versions ORDER BY id DESC LIMIT ?').all(Math.min(limit, 100))
      .map(r => { const p = pack(r); delete p.config; return p; });
  }

  function getConfig(scope, target, version) {
    if (version === undefined) return latest(scope, target);
    latest(scope, target);
    const r = row(scope, target, version);
    if (!r) throw new ApiError(404, `There is no version ${version}.`);
    return pack(r);
  }

  // ---- creators ----
  function creatorSummary(slug) {
    const g = db.prepare('SELECT * FROM creators WHERE slug=?').get(slug);
    const cur = pack(row('creator', slug));
    const nm = validate(cur.config, {}).needs_media;
    return { creator: slug, name: g.name, version: cur.version, bot_on: cur.config.features.bot === true, needs_media: nm.length, configured: true };
  }
  function creators() {
    return db.prepare('SELECT slug FROM creators ORDER BY slug').all().map(r => creatorSummary(r.slug));
  }
  function createCreator({ name, template = 'gold', who }) {
    checkWho(who);
    const display = cleanName(name);
    const slug = slugOf(display);
    return tx(db, () => {
      if (db.prepare('SELECT 1 FROM creators WHERE slug=?').get(slug)) throw new ApiError(409, `There is already a creator called ${slug}.`, { code: 'exists' });
      const t = latest('template', slugOf(template));
      const cfg = clone(t.config);
      cfg.features.bot = false; // a new creator always starts with the bot off
      db.prepare('INSERT INTO creators (slug,name,created_at) VALUES (?,?,?)').run(slug, display, now());
      insert('creator', slug, 1, cfg, { who, kind: 'create', fields: [], note: `Created from template ${t.target} version ${t.version}` });
      return { ...creatorSummary(slug) };
    });
  }
  const needCreator = slug => {
    const s = slugOf(slug);
    if (!db.prepare('SELECT 1 FROM creators WHERE slug=?').get(s)) throw new ApiError(404, 'No such creator.');
    return s;
  };

  // ---- templates ----
  function templates() {
    return db.prepare('SELECT name, built_in FROM templates ORDER BY built_in DESC, name').all().map(t => {
      const cur = latest('template', t.name);
      return { name: t.name, built_in: !!t.built_in, version: cur.version, updated_at: cur.created_at };
    });
  }
  // Save as: a new template from a document (or from an existing template).
  function createTemplate({ name, config, from_template, who, note }) {
    checkWho(who);
    const slug = slugOf(cleanName(name));
    return tx(db, () => {
      if (db.prepare('SELECT 1 FROM templates WHERE name=?').get(slug)) throw new ApiError(409, `There is already a template called ${slug}.`, { code: 'exists' });
      let doc = config;
      if (doc === undefined) {
        if (!from_template) throw new ApiError(400, 'Give a config or a from_template.');
        doc = latest('template', slugOf(from_template)).config;
      }
      const r = prepare('template', slug, doc);
      db.prepare('INSERT INTO templates (name,built_in,created_at) VALUES (?,0,?)').run(slug, now());
      insert('template', slug, 1, r.clean, { who, kind: 'create', fields: [], note: cleanNote(note) ?? (from_template ? `Copy of ${from_template}` : 'Created') });
      return { name: slug, version: 1, config: r.clean, warnings: r.warnings };
    });
  }
  const needTemplate = n => { const s = slugOf(n); latest('template', s); return s; };

  // ---- apply a template to a creator ----
  function applyTemplate(creator, { template, section = 'all', base_version, who, note, dry_run = false }) {
    if (!SECTIONS.includes(section)) throw new ApiError(400, `section must be one of ${SECTIONS.join(', ')}.`);
    const slug = needCreator(creator);
    const t = latest('template', slugOf(template ?? ''));
    const cur = latest('creator', slug);
    const cfg = clone(cur.config);
    const src = t.config;
    const take = keys => keys.forEach(k => { cfg[k] = clone(src[k]); });
    if (section === 'prompts') take(['prompts']);
    else if (section === 'offers') take(['ladder', 'bundle', 'tips', 'credits']);
    else if (section === 'switches') FEATURES.filter(k => k !== 'bot').forEach(k => { cfg.features[k] = src.features[k]; });
    else { take(Object.keys(SCHEMA.blocks)); FEATURES.filter(k => k !== 'bot').forEach(k => { cfg.features[k] = src.features[k]; }); }
    const label = { all: 'everything', prompts: 'prompts only', switches: 'switches only', offers: 'offers only' }[section];
    if (dry_run) return check('creator', slug, { config: cfg, base_version: base_version ?? cur.version });
    return save('creator', slug, { config: cfg, base_version: base_version ?? cur.version, who, note, kind: 'apply', summary: `Applied template ${t.target} version ${t.version} (${label})` });
  }

  // The built-in default. Created once, then it is an ordinary template that can be edited.
  tx(db, () => {
    if (!db.prepare("SELECT 1 FROM templates WHERE name='gold'").get()) {
      db.prepare("INSERT INTO templates (name,built_in,created_at) VALUES ('gold',1,?)").run(now());
      insert('template', 'gold', 1, validate(forTemplate(GOLD)).clean, { who: 'dashboard', kind: 'create', fields: [], note: 'Built-in default' });
    }
  });

  return {
    db, creators, createCreator, needCreator, templates, createTemplate, needTemplate,
    getConfig, save, check, toggle, rollback, history, log, applyTemplate,
  };
}
