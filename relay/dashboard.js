// Relay dashboard: http://<server>:<port>/ — status, recent projects and bids, pairing code, Telegram token.
// Settings are in dashboard.json in data/<name>/: {"name", "password", "telegramToken"}.
// Without a password there, the dashboard stays closed. Changes need no restart.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const person = require('./person.js');

const SESSION_MS = 7 * 24 * 3600 * 1000;
const MAX_WRONG = 5;                 // wrong passwords per address …
const BLOCK_MS = 15 * 60000;         // … before a 15-minute pause

const sessions = new Map();          // session id -> expires
const wrong = new Map();             // address -> {n, until}

function config() {
  try { return JSON.parse(fs.readFileSync(person.file('dashboard.json'), 'utf8')); } catch (_) { return {}; }
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// opts: {port, token, readBody, status()}. Returns a handler: true when it answered the request.
module.exports = function dashboard(opts) {
  // both relays can be on one address, and browsers share cookies between ports: one cookie name per port
  const COOKIE = 'relay_' + opts.port;

  const reply = (res, code, body, headers) => {
    res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers));
    res.end(JSON.stringify(body));
  };
  const sessionOf = (req) => {
    const m = ('; ' + (req.headers.cookie || '')).match(new RegExp('; ' + COOKIE + '=([a-f0-9]{64})(?:;|$)'));
    if (!m) return null;
    const until = sessions.get(m[1]);
    if (!until || until < Date.now()) { sessions.delete(m[1]); return null; }
    return m[1];
  };

  return async function handle(req, res, p) {
    if (req.method === 'GET' && p === '') {
      const page = fs.readFileSync(path.join(__dirname, 'dashboard.html'));   // before the headers: it can fail
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
      });
      res.end(page);
      return true;
    }
    if (!p.startsWith('/dashboard/')) return false;

    if (req.method === 'POST' && p === '/dashboard/login') {
      const ip = req.socket.remoteAddress || '?';
      const w = wrong.get(ip);
      if (w && w.n >= MAX_WRONG && w.until > Date.now()) { reply(res, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.' }); return true; }
      const { password } = await opts.readBody(req);
      const cfg = config();
      if (!cfg.password) { reply(res, 403, { error: 'No dashboard password is set on the relay (dashboard.json).' }); return true; }
      if (typeof password !== 'string' || !same(password, cfg.password)) {
        wrong.forEach((v, k) => { if (v.until < Date.now()) wrong.delete(k); });
        const prev = wrong.get(ip);
        wrong.set(ip, { n: (prev ? prev.n : 0) + 1, until: Date.now() + BLOCK_MS });
        reply(res, 401, { error: 'Wrong password.' });
        return true;
      }
      wrong.delete(ip);
      sessions.forEach((until, k) => { if (until < Date.now()) sessions.delete(k); });
      const id = crypto.randomBytes(32).toString('hex');
      sessions.set(id, Date.now() + SESSION_MS);
      reply(res, 200, { ok: true }, { 'Set-Cookie': COOKIE + '=' + id + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + SESSION_MS / 1000 });
      return true;
    }

    const session = sessionOf(req);
    if (!session) { reply(res, 401, { error: 'Log in first.' }); return true; }

    if (req.method === 'POST' && p === '/dashboard/logout') {
      sessions.delete(session);
      reply(res, 200, { ok: true }, { 'Set-Cookie': COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    } else if (req.method === 'GET' && p === '/dashboard/data') {
      reply(res, 200, Object.assign({ name: config().name || '' }, opts.status()));
    } else if (req.method === 'GET' && p === '/dashboard/codes') {
      // the address you opened the dashboard with is the one the extensions can use too
      reply(res, 200, { pairingCode: (req.headers.host || 'SERVER-IP:' + opts.port) + '/' + opts.token, telegramToken: config().telegramToken || '' });
    } else reply(res, 404, { error: 'not found' });
    return true;
  };
};
