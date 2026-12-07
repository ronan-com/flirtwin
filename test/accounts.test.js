import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createAccounts, AccountsError } from '../accounts.js';
import { loadConfig } from '../config.js';

const mk = (max = 3) => createAccounts(openDb(':memory:'), { maxAccounts: max, now: () => 1000 });
const bc = (id, userId, extra = {}) => ({ id, user: { id: userId }, is_enabled: true, ...extra });
const code = fn => { try { fn(); } catch (e) { assert.ok(e instanceof AccountsError, String(e)); return e.code; } assert.fail('should throw'); };

test('default is one account per bot, and V4_MAX_ACCOUNTS is validated', () => {
  assert.equal(loadConfig({}).maxAccounts, 1);
  assert.equal(loadConfig({ V4_MAX_ACCOUNTS: '5' }).maxAccounts, 5);
  for (const bad of ['0', '11', 'x', '2.5']) assert.throws(() => loadConfig({ V4_MAX_ACCOUNTS: bad }), /V4_MAX_ACCOUNTS/);
});

test('three accounts share one bot, each resolves to its own creator by connection id', () => {
  const a = mk(3);
  [[111, 'amy'], [222, 'beth'], [333, 'cleo']].forEach(([u, c]) => a.add({ accountUserId: u, creator: c, agreed: true }));
  [['c1', 111], ['c2', 222], ['c3', 333]].forEach(([id, u]) => assert.equal(a.onConnection(bc(id, u)).active, true));
  assert.deepEqual(['c1', 'c2', 'c3'].map(id => a.creatorFor(id)), ['amy', 'beth', 'cleo']);
});

test('the cap holds: a fourth account is refused when the bot allows three', () => {
  const a = mk(3);
  [1, 2, 3].forEach(u => a.add({ accountUserId: u, creator: `c${u}`, agreed: true }));
  assert.equal(code(() => a.add({ accountUserId: 4, creator: 'c4', agreed: true })), 'bot_full');
});

test('an account must have agreed, and cannot be added twice', () => {
  const a = mk();
  assert.equal(code(() => a.add({ accountUserId: 1, creator: 'amy' })), 'not_agreed');
  assert.equal(code(() => a.add({ accountUserId: 1, creator: 'amy', agreed: 'yes' })), 'not_agreed');
  a.add({ accountUserId: 1, creator: 'amy', agreed: true });
  assert.equal(code(() => a.add({ accountUserId: 1, creator: 'amy', agreed: true })), 'exists');
});

test('a connection from an account that was not registered is ignored and never serves', () => {
  const a = mk();
  a.add({ accountUserId: 1, creator: 'amy', agreed: true });
  assert.deepEqual(a.onConnection(bc('cX', 999)), { ok: false, reason: 'unknown_account' });
  assert.equal(a.creatorFor('cX'), null);
  assert.equal(a.list().length, 1);
});

test('switching the connection off, or removing the bot permission, stops serving it', () => {
  const a = mk();
  a.add({ accountUserId: 1, creator: 'amy', agreed: true });
  a.onConnection(bc('c1', 1));
  assert.equal(a.creatorFor('c1'), 'amy');
  assert.equal(a.onConnection(bc('c1', 1, { is_enabled: false })).active, false);
  assert.equal(a.creatorFor('c1'), null);
  a.onConnection(bc('c1', 1));
  a.onConnection(bc('c1', 1, { rights: { can_reply: false } }));
  assert.equal(a.creatorFor('c1'), null);
});

test('removing an account frees its slot and its connection stops resolving', () => {
  const a = mk(1);
  a.add({ accountUserId: 1, creator: 'amy', agreed: true });
  a.onConnection(bc('c1', 1));
  assert.equal(a.remove(1), true);
  assert.equal(a.creatorFor('c1'), null);
  a.add({ accountUserId: 2, creator: 'beth', agreed: true });
});
