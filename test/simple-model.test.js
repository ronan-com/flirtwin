import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEnv } from '../testlib/util.js';
import { createStore } from '../templates.js';
import { diffConfig } from '../schema.js';

// the simple page's rules are a plain script in public/; load it the way a browser would
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'simple-model.js');
const sandbox = {};
sandbox.globalThis = sandbox;
vm.runInNewContext(readFileSync(file, 'utf8'), sandbox);
const clone = v => JSON.parse(JSON.stringify(v));
// results come out of the other context: copy them so they compare as plain objects
const SM = Object.fromEntries(Object.entries(sandbox.SimpleModel).map(([k, v]) => [k, typeof v === 'function' ? (...a) => clone(v(...a)) : clone(v)]));

let env, store;
beforeEach(() => {
  env = makeEnv(null);
  store = createStore(env.db, { now: env.clock.now, mediaCreator: id => env.media.get(id)?.creator ?? null });
  store.createCreator({ name: 'Demo Creator', who: 'dashboard' });
});
afterEach(() => env.cleanup());
const cur = () => store.getConfig('creator', 'demo-creator');
const item = () => env.item({ creator: 'demo-creator', preview: 'approved' }).id;

test('suggested prices follow the default ladder and skip the ones in use', () => {
  assert.deepEqual(SM.DEFAULT_PRICES, [199, 299, 399, 999, 2400]);
  assert.equal(SM.suggestPrice([]), 199);
  assert.equal(SM.suggestPrice([{ stars: 199 }]), 299);
  assert.equal(SM.suggestPrice([{ stars: 199 }, { stars: 299 }, { stars: 399 }]), 999);
  assert.equal(SM.suggestPrice([{ stars: 199 }, { stars: 299 }, { stars: 399 }, { stars: 999 }]), 2400);
  assert.equal(SM.suggestPrice([199, 299, 399, 999, 2400].map(stars => ({ stars }))), 2400);
  const rows = [];
  for (const id of [11, 12, 13]) rows.push(SM.newRow(id, rows, 'k' + id));
  assert.deepEqual(rows.map(r => r.stars), [199, 299, 399]);
  assert.deepEqual([rows[0].line, rows[0].card, rows[0].extra], ['', 'custom', []]);
});

test('a fresh creator shows no rows; empty template steps are not listed', () => {
  const s = SM.fromConfig(cur().config);
  assert.deepEqual([s.rows.length, s.hadMediaSteps, s.hasExtra, s.bundle.ids, s.bundle.stars], [0, false, false, [], 250]);
  assert.match(s.persona, /You chat as the creator/);
});

test('rows are saved sorted by price, cheapest first, one item per step; media-less template steps are dropped', () => {
  const [a, b, c] = [item(), item(), item()];
  const base = cur().config;
  const s = SM.fromConfig(base);
  s.rows.push({ key: 'x1', id: a, extra: [], stars: 999, line: '', card: 'custom' }, { key: 'x2', id: b, extra: [], stars: 199, line: '', card: 'custom' }, { key: 'x3', id: c, extra: [], stars: 399, line: '', card: 'custom' });
  const doc = SM.buildDoc(base, s);
  assert.deepEqual(doc.ladder.steps.map(x => [x.media, x.stars, x.line, x.card]), [[[b], 199, '', 'custom'], [[c], 399, '', 'custom'], [[a], 999, '', 'custom']]);
  assert.equal(doc.features.ladder, true);
  const out = store.save('creator', 'demo-creator', { config: doc, base_version: 1, who: 'dashboard' });
  assert.equal(out.version, 2);
  // the page reads it back as the same three rows
  assert.deepEqual(SM.fromConfig(cur().config).rows.map(r => [r.id, r.stars]), [[b, 199], [c, 399], [a, 999]]);
  assert.equal(SM.sortRows([{ stars: null }, { stars: 5 }, { stars: 2 }]).map(r => r.stars).join(), '2,5,');
});

test('bundle: two or more items switch it on with its price, empty switches it off', () => {
  const [a, b] = [item(), item()];
  const base = cur().config;
  const s = SM.fromConfig(base);
  s.bundle.ids = [a, b];
  const on = SM.buildDoc(base, s);
  assert.deepEqual([on.features.bundle, on.bundle.media, on.bundle.stars], [true, [a, b], 250]);
  s.bundle.stars = 300;
  assert.equal(SM.buildDoc(base, s).bundle.stars, 300);
  s.bundle.ids = [a];
  assert.deepEqual(SM.localProblems(s).map(p => p.path), ['bundle.media']);
  s.bundle.ids = [];
  const off = SM.buildDoc(base, s);
  assert.deepEqual([off.features.bundle, off.bundle.media], [false, []]);
  assert.deepEqual(SM.localProblems(s), []);
});

test('a simple save keeps every advanced value: only bot, persona, ladder items and prices and the bundle can change', () => {
  // set advanced values in the full editor way
  const [a, b, c, d] = [item(), item(), item(), item()];
  const adv = clone(cur().config);
  Object.assign(adv.features, { credits: true, free_media: true, intent_boost: false, takeover_pause: false, welcome_back: false, tips: true, followups: true });
  adv.prompts.selling = 'My own selling text.'; adv.prompts.style = 'My own style.'; adv.prompts.rules = 'Rule one.\nRule two.';
  adv.tips = { amounts: [50, 75, 125], allow_custom: false, line: 'tip me' };
  adv.credits = { free_messages: 12, pack_messages: 40, pack_stars: 150, wall_text: 'wall' };
  adv.timing = { first_offer_after: 9, offer_every: 7, min_minutes_between: 33, max_per_day: 4, send_gap_seconds: 45, reply_delay_min: 1, reply_delay_max: 15 };
  adv.followups = { steps: [{ after_minutes: 10, text: 'one' }, { after_minutes: 60, text: 'two' }], max_per_fan: 2 };
  adv.welcome_back = { quiet_hours: 12, text: 'back' };
  adv.model.reply_words = 40;
  // a step with two items, a custom line and a telegram card, which the simple list cannot show
  adv.ladder.steps = [{ media: [a, b], stars: 500, line: 'special line', card: 'telegram' }, { media: [c], stars: 100, line: '', card: 'custom' }, { media: [], stars: 77, line: 'empty placeholder', card: 'custom' }];
  adv.bundle = { media: [a, c], stars: 321, caption: 'bundle cap', after_ignored: 4 };
  const v = store.save('creator', 'demo-creator', { config: adv, base_version: 1, who: 'dashboard' }).version;

  const base = cur().config;
  const s = SM.fromConfig(base);
  assert.equal(s.hasExtra, true); // the page shows "Some steps have extra settings in Advanced"
  assert.deepEqual(s.rows.map(r => [r.id, r.extra, r.stars]), [[a, [b], 500], [c, [], 100]]);
  // the owner types a new persona, adds an item and changes one price
  s.persona = 'A brand new persona written in the simple box, long enough to pass.';
  s.rows.push(SM.newRow(d, s.rows, 'n1'));
  s.rows.find(r => r.id === c).stars = 150;
  const doc = SM.buildDoc(base, s);
  const out = store.save('creator', 'demo-creator', { config: doc, base_version: v, who: 'dashboard' });
  const changed = diffConfig(base, out.config).map(x => x.path);
  // only the simple fields moved (the empty placeholder step is gone)
  for (const p of changed) assert.ok(/^(prompts\.persona|ladder\.steps)/.test(p), 'unexpected change: ' + p);
  assert.ok(changed.includes('prompts.persona'));
  const after = out.config;
  for (const k of ['credits', 'timing', 'followups', 'welcome_back', 'model', 'tips']) assert.deepEqual(after[k], base[k], k);
  for (const k of ['selling', 'style', 'rules']) assert.equal(after.prompts[k], base.prompts[k], 'prompts.' + k);
  assert.deepEqual(after.features, base.features);
  assert.deepEqual(after.bundle, base.bundle);
  // extra data of the first step survives: second item, line and card
  const first = after.ladder.steps.find(x => x.media[0] === a);
  assert.deepEqual([first.media, first.line, first.card, first.stars], [[a, b], 'special line', 'telegram', 500]);
  assert.deepEqual(after.ladder.steps.map(x => x.stars), [150, 199, 500].sort((x, y) => x - y));
  assert.ok(after.ladder.steps.every(x => x.media.length > 0));
});

test('emptying the list switches the ladder off, so the save is valid; adding the first item switches it on', () => {
  const a = item();
  const s0 = SM.fromConfig(cur().config);
  s0.rows.push(SM.newRow(a, s0.rows, 'n1'));
  const v2 = store.save('creator', 'demo-creator', { config: SM.buildDoc(cur().config, s0), base_version: 1, who: 'dashboard' });
  assert.equal(cur().config.features.ladder, true);
  const s1 = SM.fromConfig(cur().config);
  s1.rows = [];
  const doc = SM.buildDoc(cur().config, s1);
  assert.equal(doc.features.ladder, false);
  assert.equal(store.save('creator', 'demo-creator', { config: doc, base_version: v2.version, who: 'dashboard' }).version, 3);
  // a ladder switched off in Advanced with items present stays off after a simple save
  const keep = clone(cur().config);
  keep.ladder.steps = [{ media: [a], stars: 199, line: '', card: 'custom' }];
  keep.features.ladder = false;
  const v4 = store.save('creator', 'demo-creator', { config: keep, base_version: 3, who: 'dashboard' }).version;
  const s2 = SM.fromConfig(cur().config);
  s2.persona = s2.persona + ' More.';
  assert.equal(SM.buildDoc(cur().config, s2).features.ladder, false);
  assert.ok(v4 > 3);
});

test('after a simple save the bot can be switched on, and a simple save then undo is a rollback', () => {
  const [a, b] = [item(), item()];
  const s = SM.fromConfig(cur().config);
  s.rows.push(SM.newRow(a, s.rows, 'n1'));
  s.bundle.ids = [a, b];
  const saved = store.save('creator', 'demo-creator', { config: SM.buildDoc(cur().config, s), base_version: 1, who: 'dashboard' });
  assert.equal(store.toggle('creator', 'demo-creator', { feature: 'bot', value: true, who: 'dashboard' }).version, saved.version + 1);
  // the page's Undo is a rollback to the version before the save
  const back = store.rollback('creator', 'demo-creator', { to_version: 1, base_version: saved.version + 1, who: 'dashboard' });
  assert.equal(back.version, saved.version + 2);
  assert.equal(cur().config.features.bot, false);
  assert.deepEqual(cur().config.ladder.steps.map(x => x.media), [[], [], [], [], []]);
});
