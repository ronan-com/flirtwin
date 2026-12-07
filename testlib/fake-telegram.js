// A fake Telegram Bot API server for tests. Records every request.
import http from 'node:http';

const tryJson = v => { try { return JSON.parse(v); } catch { return v; } };

export async function startFakeTelegram() {
  const requests = [];
  const scripts = new Map(); // method -> queue of responses/handlers
  let n = 0;

  const defaults = {
    sendPhoto: () => ({ message_id: ++n, photo: [{ file_id: `small${n}` }, { file_id: `PHOTO${n}` }] }),
    sendVideo: () => ({ message_id: ++n, video: { file_id: `VIDEO${n}` } }),
    sendPaidMedia: () => ({ message_id: ++n, paid_media: { star_count: 1, paid_media: [{ type: 'photo', photo: [{ file_id: `PAID${n}` }] }] } }),
    createInvoiceLink: () => `https://t.me/$fakeinvoice${++n}`,
    answerPreCheckoutQuery: () => true,
    sendMessage: () => ({ message_id: ++n }),
    getMe: () => ({ id: 4242, username: 'test_bot' }),
    getUpdates: () => [],
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const method = req.url.split('/').pop();
    const ct = req.headers['content-type'] ?? '';
    const rec = { method, token: req.url.split('/')[1], fields: {}, files: [], multipart: ct.startsWith('multipart/') };
    if (rec.multipart) {
      const fd = await new Response(raw, { headers: { 'content-type': ct } }).formData();
      for (const [k, v] of fd.entries()) {
        if (typeof v === 'string') rec.fields[k] = tryJson(v);
        else rec.files.push({ field: k, filename: v.name, size: v.size });
      }
    } else if (raw.length) rec.fields = JSON.parse(raw.toString('utf8'));
    requests.push(rec);

    let r = scripts.get(method)?.shift();
    if (typeof r === 'function') r = await r(rec);
    if (r?.hang) return; // never answer: the client times out
    if (r?.status) {
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}));
    }
    if (!defaults[method]) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: r?.result ?? defaults[method]() }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    requests,
    calls: method => requests.filter(r => r.method === method),
    script: (method, ...items) => { scripts.set(method, [...(scripts.get(method) ?? []), ...items]); },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const apiError = (status, description, extra = {}) => ({ status, body: { ok: false, error_code: status, description, ...extra } });
export const rateLimit = seconds => apiError(429, 'Too Many Requests: retry after ' + seconds, { parameters: { retry_after: seconds } });
