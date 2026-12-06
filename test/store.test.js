import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from '../testlib/util.js';
import { createStore, ApiError } from '../templates.js';
import { GOLD } from '../gold.js';

let env, store, clock;
beforeEach(() => {
  env = makeEnv(null);
  clock = env.clock;
  store = createStore(env.db, { now: clock.now, mediaCreator: id => env.media.get(id)?.creator ?? null });
});
afterEach(() => env.cleanup());

const clone = v => JSON.parse(JSON.stringify(v));
const cur = (slug = 'demo-creator') => store.getConfig('creator', slug);
const mk = () => store.createCreator({ name: 'Demo Creator', who: 'dashboard' });
const fails = (fn, status, re) => {
  try { fn(); } catch (e) {
    assert.ok(e instanceof ApiError, String(e.stack));
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return e;
  }
  assert.fail('should have failed');
};

test('gold exists as version 1 of a built-in template, with the bot off', () => {
  const t = store.templates();
  assert.deepEqual(t.map(x => [x.name, x.built_in, x.version]), [['gold', true, 1]]);
  assert.deepEqual(store.getConfig('template', 'gold').config, JSON.parse(JSON.stringify(store.getConfig('template', 'gold').config)));
  assert.equal(store.getConfig('template', 'gold').config.features.bot, false);
  assert.deepEqual(store.getConfig('template', 'gold').config.ladder.steps.map(s => s.stars), GOLD.ladder.steps.map(s => s.stars));
  // opening the store again does not make a second gold
  createStore(env.db);
  assert.equal(store.templates().length, 1);
  assert.equal(store.getConfig('template', 'gold').version, 1);
});

test('a new creator starts with the bot off, at version 1, a copy of the template', () => {
  const c = mk();
  assert.deepEqual([c.creator, c.name, c.version, c.bot_on, c.needs_media], ['demo-creator', 'Demo Creator', 1, false, 6]);
  const d = cur();
  assert.equal(d.config.features.bot, false);
  assert.deepEqual(d.config.prompts, GOLD.prompts);
  assert.equal(d.kind, 'create');
  assert.equal(d.who, 'dashboard');
  fails(() => mk(), 409, /already/);
  fails(() => store.createCreator({ name: '', who: 'api' }), 400);
  fails(() => store.createCreator({ name: 'x', template: 'nope', who: 'api' }), 404);
  fails(() => store.createCreator({ name: '../bad', who: 'api' }), 400);
  assert.equal(store.creators().length, 1);
});

test('save: new version, who and note logged, stale base is 409, no change makes no version', () => {
  mk();
  const c = clone(cur().config);
  c.timing.first_offer_after = 6;
  clock.t += 5000;
  const a = store.save('creator', 'demo-creator', { config: c, base_version: 1, who: 'dashboard', note: 'slower start' });
  assert.deepEqual([a.version, a.unchanged], [2, false]);
  assert.deepEqual(a.diff.map(d => d.path), ['timing.first_offer_after']);
  const h = store.history('creator', 'demo-creator');
  assert.deepEqual(h.map(x => x.version), [2, 1]);
  assert.deepEqual([h[0].who, h[0].kind, h[0].note, h[0].fields[0].path, h[0].created_at > h[1].created_at], ['dashboard', 'save', 'slower start', 'timing.first_offer_after', true]);
  // stale
  const c2 = clone(c); c2.timing.max_per_day = 9;
  const e = fails(() => store.save('creator', 'demo-creator', { config: c2, base_version: 1, who: 'api' }), 409, /Reload/);
  assert.deepEqual([e.extra.code, e.extra.current_version], ['stale', 2]);
  assert.equal(cur().version, 2);
  // base is required
  fails(() => store.save('creator', 'demo-creator', { config: c2, who: 'api' }), 400, /base_version/);
  // saving the same thing again changes nothing
  const same = store.save('creator', 'demo-creator', { config: c, base_version: 2, who: 'api' });
  assert.deepEqual([same.unchanged, same.version], [true, 2]);
  assert.equal(store.history('creator', 'demo-creator').length, 2);
  // an api save is logged as api
  store.save('creator', 'demo-creator', { config: c2, base_version: 2, who: 'api' });
  assert.equal(store.history('creator', 'demo-creator')[0].who, 'api');
});

test('save refuses bad documents with per-field messages and writes nothing', () => {
  mk();
  const c = clone(cur().config);
  c.timing.send_gap_seconds = 10;
  c.tips.amounts = [5, 5];
  const e = fails(() => store.save('creator', 'demo-creator', { config: c, base_version: 1, who: 'api' }), 400);
  assert.deepEqual(e.extra.errors.map(x => x.path).sort(), ['timing.send_gap_seconds', 'tips.amounts']);
  assert.equal(cur().version, 1);
  // check writes nothing and reports the same
  const r = store.check('creator', 'demo-creator', { config: c, base_version: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 2);
  assert.deepEqual(r.diff.map(d => d.path).sort(), ['timing.send_gap_seconds', 'tips.amounts']);
  assert.equal(cur().version, 1);
  const stale = store.check('creator', 'demo-creator', { config: cur().config, base_version: 7 });
  assert.deepEqual([stale.ok, stale.stale, stale.current_version], [false, true, 1]);
});

test('toggle: one field, one new version, shown as a toggle in the log', () => {
  mk();
  const t = store.toggle('creator', 'demo-creator', { feature: 'followups', value: false, who: 'dashboard' });
  assert.equal(t.version, 2);
  assert.deepEqual(t.diff.map(d => d.path), ['features.followups']);
  const h = store.history('creator', 'demo-creator')[0];
  assert.deepEqual([h.kind, h.note, h.fields.map(f => f.path)], ['toggle', 'Follow-ups off', ['features.followups']]);
  // tapping the same value again is not a new version
  assert.equal(store.toggle('creator', 'demo-creator', { feature: 'followups', value: false, who: 'dashboard' }).unchanged, true);
  fails(() => store.toggle('creator', 'demo-creator', { feature: 'nope', value: true, who: 'api' }), 400, /Unknown switch/);
  fails(() => store.toggle('creator', 'demo-creator', { feature: 'tips', value: 'yes', who: 'api' }), 400);
  fails(() => store.toggle('creator', 'demo-creator', { feature: 'tips', value: false, base_version: 1, who: 'api' }), 409);
  fails(() => store.toggle('template', 'gold', { feature: 'bot', value: true, who: 'api' }), 400, /no Bot switch/);
});

test('the bot can only be switched on when the document is complete', () => {
  mk();
  const e = fails(() => store.toggle('creator', 'demo-creator', { feature: 'bot', value: true, who: 'dashboard' }), 400, /needs media/);
  assert.ok(e.extra.errors.length >= 6);
  assert.equal(cur().config.features.bot, false);
  // give every step and the bundle media from the creator's own library
  const items = [1, 2, 3].map(() => env.item({ creator: 'demo-creator', preview: 'none' }).id);
  const c = clone(cur().config);
  c.ladder.steps.forEach(s => { s.media = [items[0]]; });
  c.bundle.media = [items[1], items[2]];
  store.save('creator', 'demo-creator', { config: c, base_version: 1, who: 'dashboard' });
  const on = store.toggle('creator', 'demo-creator', { feature: 'bot', value: true, who: 'dashboard' });
  assert.deepEqual([on.version, cur().config.features.bot], [3, true]);
  assert.equal(store.creators()[0].bot_on, true);
  assert.equal(store.creators()[0].needs_media, 0);
  // an item from another creator is refused
  const other = env.item({ creator: 'someone-else', preview: 'none' }).id;
  const c3 = clone(cur().config); c3.bundle.media = [items[1], other];
  const e2 = fails(() => store.save('creator', 'demo-creator', { config: c3, base_version: 3, who: 'dashboard' }), 400);
  assert.equal(e2.extra.errors[0].path, 'bundle.media');
  // with the bot on, a save that leaves a step without media is refused
  const c4 = clone(cur().config); c4.ladder.steps[0].media = [];
  fails(() => store.save('creator', 'demo-creator', { config: c4, base_version: 3, who: 'dashboard' }), 400, /needs media/);
  // turning the bot off is always fine
  assert.equal(store.toggle('creator', 'demo-creator', { feature: 'bot', value: false, who: 'dashboard' }).version, 4);
});

test('rollback to version k makes a NEW version equal to k; history is never lost', () => {
  mk();
  const base = clone(cur().config);
  const c2 = clone(base); c2.timing.first_offer_after = 9;
  store.save('creator', 'demo-creator', { config: c2, base_version: 1, who: 'dashboard' });
  const c3 = clone(c2); c3.timing.max_per_day = 3; c3.prompts.style = 'Very short.';
  store.save('creator', 'demo-creator', { config: c3, base_version: 2, who: 'dashboard' });
  const r = store.rollback('creator', 'demo-creator', { to_version: 1, who: 'dashboard' });
  assert.equal(r.version, 4);
  assert.deepEqual(cur().config, base);
  assert.deepEqual(store.getConfig('creator', 'demo-creator', 3).config, c3);
  assert.deepEqual(store.getConfig('creator', 'demo-creator', 2).config, c2);
  const h = store.history('creator', 'demo-creator');
  assert.deepEqual(h.map(x => x.version), [4, 3, 2, 1]);
  assert.deepEqual([h[0].kind, h[0].note], ['rollback', 'Rolled back to version 1']);
  fails(() => store.rollback('creator', 'demo-creator', { to_version: 4, who: 'api' }), 400, /already/);
  fails(() => store.rollback('creator', 'demo-creator', { to_version: 99, who: 'api' }), 404);
  fails(() => store.rollback('creator', 'demo-creator', { to_version: 'x', who: 'api' }), 400);
  fails(() => store.rollback('creator', 'demo-creator', { to_version: 1, base_version: 2, who: 'api' }), 409);
  // templates roll back the same way
  const t = clone(store.getConfig('template', 'gold').config); t.timing.first_offer_after = 12;
  store.save('template', 'gold', { config: t, base_version: 1, who: 'dashboard' });
  assert.equal(store.rollback('template', 'gold', { to_version: 1, who: 'dashboard' }).version, 3);
  assert.equal(store.getConfig('template', 'gold').config.timing.first_offer_after, 4);
});

test('versions can not be edited or deleted in the database', () => {
  mk();
  assert.throws(() => env.db.exec("UPDATE config_versions SET who='api'"), /can not be changed/);
  assert.throws(() => env.db.exec('DELETE FROM config_versions'), /can not be deleted/);
});

test('templates: save as, edit, history; templates never keep media ids or the bot switch', () => {
  const doc = clone(store.getConfig('template', 'gold').config);
  doc.ladder.steps[0].media = [5, 6]; doc.bundle.media = [7, 8]; doc.features.bot = true; doc.timing.first_offer_after = 7;
  const n = store.createTemplate({ name: 'Slow Start', config: doc, who: 'dashboard' });
  assert.equal(n.name, 'slow-start');
  const t = store.getConfig('template', 'slow-start');
  assert.deepEqual([t.config.ladder.steps[0].media, t.config.bundle.media, t.config.features.bot, t.config.timing.first_offer_after], [[], [], false, 7]);
  fails(() => store.createTemplate({ name: 'slow-start', config: doc, who: 'api' }), 409);
  const copy = store.createTemplate({ name: 'copy', from_template: 'gold', who: 'api' });
  assert.equal(copy.version, 1);
  fails(() => store.createTemplate({ name: 'bad', config: { nope: 1 }, who: 'api' }), 400);
  fails(() => store.createTemplate({ name: 'bad2', who: 'api' }), 400);
  const edit = clone(t.config); edit.prompts.style = 'Brief.';
  assert.equal(store.save('template', 'slow-start', { config: edit, base_version: 1, who: 'dashboard' }).version, 2);
  fails(() => store.save('template', 'slow-start', { config: edit, base_version: 1, who: 'dashboard' }), 409);
  assert.deepEqual(store.templates().map(x => x.name), ['gold', 'copy', 'slow-start']);
  fails(() => store.getConfig('template', 'missing'), 404);
});

test('apply template: everything, prompts only, switches only, offers only', () => {
  mk();
  const t = clone(store.getConfig('template', 'gold').config);
  t.prompts.style = 'Template style.';
  t.features.tips = false; t.features.selling = true; t.features.credits = true;
  t.ladder.steps = [{ media: [], stars: 77, line: 'hi', card: 'telegram' }];
  t.bundle.stars = 333; t.tips.amounts = [10, 20]; t.credits.pack_stars = 55;
  t.timing.first_offer_after = 11; t.model.reply_words = 30;
  store.save('template', 'gold', { config: t, base_version: 1, who: 'dashboard' });
  const paths = r => r.diff.map(d => d.path);

  // a dry run writes nothing
  const dry = store.applyTemplate('demo-creator', { template: 'gold', section: 'prompts', dry_run: true });
  assert.deepEqual([paths(dry), dry.ok], [['prompts.style'], true]);
  assert.equal(cur().version, 1);

  const p = store.applyTemplate('demo-creator', { template: 'gold', section: 'prompts', who: 'dashboard' });
  assert.deepEqual(paths(p), ['prompts.style']);
  assert.equal(p.version, 2);
  assert.equal(store.history('creator', 'demo-creator')[0].kind, 'apply');
  assert.match(store.history('creator', 'demo-creator')[0].note, /prompts only/);

  const s = store.applyTemplate('demo-creator', { template: 'gold', section: 'switches', who: 'dashboard' });
  assert.deepEqual(paths(s).sort(), ['features.credits', 'features.tips']);

  const o = store.applyTemplate('demo-creator', { template: 'gold', section: 'offers', who: 'dashboard' });
  assert.deepEqual(paths(o).filter(x => !x.startsWith('ladder.steps')).sort(), ['bundle.stars', 'credits.pack_stars', 'tips.amounts']);
  assert.equal(cur().config.ladder.steps.length, 1);
  assert.equal(cur().config.timing.first_offer_after, 4); // timing untouched by "offers"

  const a = store.applyTemplate('demo-creator', { template: 'gold', section: 'all', who: 'api' });
  assert.deepEqual(paths(a), ['timing.first_offer_after', 'model.reply_words']);
  assert.deepEqual(cur().config, { ...store.getConfig('template', 'gold').config, features: { ...store.getConfig('template', 'gold').config.features, bot: false } });

  fails(() => store.applyTemplate('demo-creator', { template: 'gold', section: 'nope', who: 'api' }), 400);
  fails(() => store.applyTemplate('demo-creator', { template: 'missing', section: 'all', who: 'api' }), 404);
  fails(() => store.applyTemplate('nobody', { template: 'gold', section: 'all', who: 'api' }), 404);
  fails(() => store.applyTemplate('demo-creator', { template: 'gold', section: 'all', base_version: 1, who: 'api' }), 409);
});

test('apply never changes the Bot switch, and is refused for a live creator when it would leave offers without media', () => {
  mk();
  const ids = [1, 2, 3].map(() => env.item({ creator: 'demo-creator', preview: 'none' }).id);
  const c = clone(cur().config);
  c.ladder.steps.forEach(s => { s.media = [ids[0]]; }); c.bundle.media = [ids[1], ids[2]];
  store.save('creator', 'demo-creator', { config: c, base_version: 1, who: 'dashboard' });
  store.toggle('creator', 'demo-creator', { feature: 'bot', value: true, who: 'dashboard' });
  const sw = store.applyTemplate('demo-creator', { template: 'gold', section: 'switches', who: 'dashboard' });
  assert.equal(sw.unchanged, true);
  assert.equal(cur().config.features.bot, true);
  const e = fails(() => store.applyTemplate('demo-creator', { template: 'gold', section: 'offers', who: 'dashboard' }), 400, /needs media/);
  assert.ok(e.extra.errors.length);
  const dry = store.applyTemplate('demo-creator', { template: 'gold', section: 'offers', dry_run: true });
  assert.equal(dry.ok, false);
  assert.equal(cur().config.features.bot, true);
});

test('the change log: newest first, at most 100, with who and fields', () => {
  mk();
  for (let i = 0; i < 105; i++) store.toggle('creator', 'demo-creator', { feature: 'tips', value: i % 2 === 1, who: i === 104 ? 'api' : 'dashboard' });
  const log = store.log(100);
  assert.equal(log.length, 100);
  assert.equal(log[0].who, 'api');
  assert.ok(log[0].version > log[1].version);
  assert.deepEqual(log[0].fields.map(f => f.label), ['Switch: Tips']);
  assert.equal(store.log(500).length, 100);
  assert.equal(log[0].scope, 'creator');
  assert.ok(!('config' in log[0]));
});
