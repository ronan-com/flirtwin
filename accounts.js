// Which Business accounts one bot serves, and which creator each one belongs to.
// The owner pre-registers each account by its Telegram user id and confirms the account's owner agreed.
// A connection from any other account is ignored. The bot never starts serving an account by itself.
export class AccountsError extends Error {
  constructor(code, message) { super(message); this.name = 'AccountsError'; this.code = code; }
}

export function createAccounts(db, { maxAccounts = 1, now = () => Date.now() } = {}) {
  if (!Number.isInteger(maxAccounts) || maxAccounts < 1) throw new Error('maxAccounts must be 1 or more');
  const q = {
    count: db.prepare('SELECT COUNT(*) AS n FROM accounts'),
    byUser: db.prepare('SELECT * FROM accounts WHERE account_user_id = ?'),
    byConn: db.prepare('SELECT * FROM accounts WHERE connection_id = ? AND active = 1'),
    list: db.prepare('SELECT * FROM accounts ORDER BY created_at, account_user_id'),
    insert: db.prepare('INSERT INTO accounts (account_user_id, creator, agreed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
    connect: db.prepare('UPDATE accounts SET connection_id = ?, active = ?, updated_at = ? WHERE account_user_id = ?'),
    remove: db.prepare('DELETE FROM accounts WHERE account_user_id = ?'),
  };

  return {
    maxAccounts,

    // Owner action. agreed must be true: the account's owner has been told and said yes.
    add({ accountUserId, creator, agreed }) {
      if (!Number.isInteger(accountUserId) || accountUserId <= 0) throw new AccountsError('bad_account', 'accountUserId must be a Telegram user id');
      if (typeof creator !== 'string' || !creator) throw new AccountsError('bad_creator', 'creator is required');
      if (agreed !== true) throw new AccountsError('not_agreed', 'The account owner must have agreed before the account is added');
      if (q.byUser.get(accountUserId)) throw new AccountsError('exists', 'That account is already registered');
      if (q.count.get().n >= maxAccounts) throw new AccountsError('bot_full', `This bot already serves ${maxAccounts} account${maxAccounts === 1 ? '' : 's'}`);
      const t = now();
      q.insert.run(accountUserId, creator, t, t, t);
      return q.byUser.get(accountUserId);
    },

    remove(accountUserId) { return q.remove.run(accountUserId).changes > 0; },

    // Feed it update.business_connection. Returns what happened; unknown accounts are ignored, never added.
    onConnection(bc) {
      const userId = bc?.user?.id;
      const row = Number.isInteger(userId) ? q.byUser.get(userId) : null;
      if (!row) return { ok: false, reason: 'unknown_account' };
      if (typeof bc.id !== 'string' || !bc.id) return { ok: false, reason: 'bad_connection' };
      // Telegram leaves a right out when it is not granted, so a rights object must say can_reply: true.
      const mayReply = bc.rights ? bc.rights.can_reply === true : bc.can_reply !== false;
      const active = bc.is_enabled === true && mayReply ? 1 : 0;
      q.connect.run(active ? bc.id : null, active, now(), userId);
      return { ok: true, creator: row.creator, active: active === 1 };
    },

    // The creator slug for a connection id, or null when unknown, switched off or disconnected.
    creatorFor(connectionId) {
      if (typeof connectionId !== 'string' || !connectionId) return null;
      return q.byConn.get(connectionId)?.creator ?? null;
    },

    // The whole account row for a live connection id, or null.
    byConnection(connectionId) {
      if (typeof connectionId !== 'string' || !connectionId) return null;
      return q.byConn.get(connectionId) ?? null;
    },
    get(accountUserId) { return q.byUser.get(accountUserId) ?? null; },

    list() { return q.list.all(); },
  };
}
