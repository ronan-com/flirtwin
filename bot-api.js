// Routes under /api/ for the running bot: status, test mode, emergency stop and Business accounts.
import { ApiError } from './templates.js';
import { AccountsError } from './accounts.js';
import { ControlError } from './control.js';
import { audit } from './db.js';

export function createBotApi({ runtime, store, readOnly = false, readJson }) {
  const { accounts, control, model, bot } = runtime;
  const send = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
    return true;
  };
  const view = () => ({
    bot: bot ? bot.status() : null,
    model_key_set: model.ready,
    stopped: control.stopped(),
    test_mode: control.testMode(),
    max_accounts: accounts.maxAccounts,
    accounts: accounts.list().map(a => ({ account_user_id: a.account_user_id, creator: a.creator, connected: a.active === 1 })),
  });
  const routes = {
    '/api/bot/test-mode': b => { control.setTestMode(b); return ['test-mode', JSON.stringify(control.testMode())]; },
    '/api/bot/stop': b => { control.setStop(b.on); return ['stop', String(b.on)]; },
    '/api/accounts': b => {
      accounts.add({ accountUserId: b.account_user_id, creator: store.needCreator(String(b.creator ?? '')), agreed: b.agreed });
      return ['account-add', String(b.account_user_id)];
    },
    '/api/accounts/remove': b => {
      if (!accounts.remove(Number(b.account_user_id))) throw new ApiError(404, 'No such account');
      return ['account-remove', String(b.account_user_id)];
    },
  };

  return async function handle(req, res, url, auth) {
    if (req.method === 'GET' && url.pathname === '/api/bot') return send(res, 200, view());
    const change = req.method === 'POST' && Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : null;
    if (!change) return false;
    if (!auth.canWrite) throw new ApiError(403, 'This key can only read.');
    if (readOnly) throw new ApiError(403, 'The server is in read-only mode. Nothing can be saved.');
    const body = await readJson(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Body must be a JSON object');
    try {
      const [kind, note] = change(body);
      audit(store.db, { who: auth.who, scope: 'bot', target: 'bot', kind, note });
    } catch (e) {
      if (e instanceof AccountsError || e instanceof ControlError) throw new ApiError(400, e.message);
      throw e;
    }
    return send(res, 200, view());
  };
}
