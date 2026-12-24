#!/usr/bin/env node
// Bid Assistant relay: lets B2 (your PC) talk to B1 (Chrome on the VPS) over HTTP.
// No dependencies. Easiest: sudo bash setup.sh <name> <port>
// One process per person: node server.js <name> (private files in data/<name>/, see person.js)
//
// Protocol (all requests need "Authorization: Bearer <token>", JSON bodies):
//   B2  POST /api/jobs                {text}            -> {id}
//   B2  GET  /api/jobs/:id?since=N    (long-poll 25 s)  -> {id, state, status, bid, error, version}
//   B1  GET  /api/next                (long-poll 25 s)  -> {id, text}   or 204 when nothing to do
//   B1  POST /api/jobs/:id/status     {status}
//   B1  POST /api/jobs/:id/result     {bid} | {error}
//   B2  POST /api/jobs/:id/cancel     (B2 stopped waiting; a queued job is dropped)
//   B2  POST /api/projects/next       {jobs, query, filters, startedAt, run, after} (long-poll 25 s)
//                                     -> {run, after, projects, filtered, error}: found and filtered by search.js
//   any GET  /api/health                                -> {ok, b1Online, b1LastSeenSec, queued, search}
//   browser GET /                                      -> dashboard (dashboard.js, needs its own password)
// state: queued -> working -> done | error

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const person = require('./person.js');
const search = require('./search.js');

const PORT = person.port;
const HOST = process.env.HOST || '0.0.0.0';
const WAIT_MS = 25000;            // long-poll length
const PICKUP_TIMEOUT_MS = Number(process.env.PICKUP_MS) || 90000;  // B1 counts as offline after this long without contact (and not busy)
const QUEUE_TIMEOUT_MS = 15 * 60000; // a job may wait this long behind other jobs
const WORK_TIMEOUT_MS = 10 * 60000;
const KEEP_MS = 30 * 60000;

let TOKEN = process.env.RELAY_TOKEN;
if (!TOKEN) {
  const f = person.file('token.txt');
  if (fs.existsSync(f)) TOKEN = fs.readFileSync(f, 'utf8').trim();
  else { TOKEN = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(f, TOKEN + '\n', { mode: 0o600 }); }
}

const BUSY_STATUS = 'Waiting for B1 (busy with another bid)…';
const jobs = new Map();     // id -> job
const queue = [];           // ids waiting for B1
const history = [];         // last bids for the dashboard, newest first
const jobWaiters = new Map(); // id -> Set(fn)
const workerWaiters = new Set();
let b1LastSeen = 0;

const now = () => Date.now();

// ---------- job record (one line per event, in the service's log file) ----------
// created: project title + URL · done: Claude's Profile line (+ the 2 lines after it) · error / canceled
const oneLine = (s, max = 300) => String(s || '').replace(/\s*\n\s*/g, ' ⏎ ').replace(/\s+/g, ' ').trim().slice(0, max);
const field = (text, name) => { const m = String(text || '').match(new RegExp('^' + name + ':\\s*(.+)$', 'mi')); return m ? m[1].trim() : ''; };
function profileLines(reply) {
  const lines = String(reply || '').split('\n');
  const i = lines.findIndex((l) => /^\W*profile\s*[:\-–]/i.test(l.trim()));
  return i < 0 ? '(no Profile line)' : lines.slice(i, i + 3).join('\n');
}
function record(j, event, detail) {
  console.log(`${new Date().toISOString()}  job ${j.id.slice(0, 8)}  ${event.padEnd(8)}  ${j.title || '?'}  ${j.url || ''}${detail ? '\n    ' + oneLine(detail) : ''}`);
}
const view = (j) => ({ id: j.id, state: j.state, status: j.status, bid: j.bid, error: j.error, version: j.version });

function touch(j) {
  j.version++;
  j.updated = now();
  const ws = jobWaiters.get(j.id);
  if (ws) { jobWaiters.delete(j.id); ws.forEach((fn) => fn()); }
}

function fail(j, error) {
  if (j.state === 'done' || j.state === 'error') return;
  j.state = 'error'; j.error = error;
  record(j, 'error', error);
  const i = queue.indexOf(j.id); if (i >= 0) queue.splice(i, 1);
  touch(j);
}

function nextJob() {
  while (queue.length) {
    const j = jobs.get(queue.shift());
    if (j && j.state === 'queued') { j.state = 'working'; j.status = 'B1 picked up the job'; j.picked = now(); touch(j); return j; }
  }
  return null;
}

setInterval(() => {
  const t = now();
  for (const j of jobs.values()) {
    if (j.state === 'queued') {
      // B1 handles one bid at a time: while it is busy, queued jobs wait (B1 doesn't poll then).
      const busy = [...jobs.values()].some((x) => x.state === 'working');
      const silent = t - Math.max(j.created, b1LastSeen) > PICKUP_TIMEOUT_MS;
      if (!busy && silent) fail(j, 'B1 did not pick up the job. Is Chrome with B1 running on the VPS, with the pairing code saved in the B1 popup?');
      else if (t - j.created > QUEUE_TIMEOUT_MS) fail(j, 'The job waited too long behind other bids.');
      else if (busy && j.status !== BUSY_STATUS) { j.status = BUSY_STATUS; touch(j); }
      else if (!busy && j.status === BUSY_STATUS) { j.status = 'Waiting for B1 on the VPS…'; touch(j); }
    }
    if (j.state === 'working' && t - j.picked > WORK_TIMEOUT_MS) fail(j, 'B1 took too long to answer.');
    if (t - j.updated > KEEP_MS) jobs.delete(j.id);
  }
}, 5000);

function send(res, code, body) {
  if (res.headersSent) { res.end(); return; }   // an error after the answer started must not stop the relay
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function authorized(req) {
  const h = req.headers.authorization || '';
  const got = Buffer.from(h.replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const showDashboard = require('./dashboard.js')({
  port: PORT, token: TOKEN, readBody,
  status: () => ({
    // B1 does not poll while it writes a bid, so a bid in progress also counts as connected
    aiOnline: [...jobs.values()].some((x) => x.state === 'working') || (b1LastSeen > 0 && now() - b1LastSeen < 70000),
    queued: queue.length, search: search.health(), projects: search.recent(),
    jobs: history.map((j) => ({ t: j.created, title: j.title, url: j.url, state: j.state, status: j.status, error: j.error, profile: j.state === 'done' ? oneLine(profileLines(j.bid).split('\n')[0]) : '' }))
  })
});

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '');
  if (!p.startsWith('/api/')) {
    try { if (await showDashboard(req, res, p)) return; } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
    return send(res, 404, { error: 'not found' });
  }
  if (!authorized(req)) return send(res, 401, { error: 'Wrong relay token' });

  try {
    if (req.method === 'GET' && p === '/api/health') {
      const age = b1LastSeen ? Math.round((now() - b1LastSeen) / 1000) : null;
      return send(res, 200, { ok: true, b1Online: age !== null && age < 70, b1LastSeenSec: age, queued: queue.length, search: search.health() });
    }

    if (req.method === 'POST' && p === '/api/jobs') {
      const { text } = await readBody(req);
      if (!text || typeof text !== 'string') return send(res, 400, { error: 'text required' });
      const busyNow = [...jobs.values()].some((x) => x.state === 'working');
      const j = { id: crypto.randomBytes(16).toString('hex'), text, state: 'queued', status: busyNow ? BUSY_STATUS : 'Waiting for B1 on the VPS…', bid: null, error: null, version: 1, created: now(), updated: now() };
      j.title = field(text, 'Project title'); j.url = field(text, 'URL');
      jobs.set(j.id, j);
      history.unshift(j); history.length = Math.min(history.length, 50);
      queue.push(j.id);
      record(j, 'created', field(text, 'Budget') && 'Budget: ' + field(text, 'Budget'));
      const w = [...workerWaiters][0];
      if (w) w();
      return send(res, 200, { id: j.id });
    }

    if (req.method === 'POST' && p === '/api/projects/next') {
      const body = await readBody(req);
      const cancel = search.next(body, WAIT_MS, (r) => send(res, 200, r));
      res.on('close', cancel);
      return;
    }

    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([\w-]+)$/))) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: 'job not found (expired?)' });
      const since = Number(url.searchParams.get('since')) || 0;
      if (j.version > since) return send(res, 200, view(j));
      let done = false;
      const fn = () => { if (!done) { done = true; clearTimeout(t); send(res, 200, view(j)); } };
      const t = setTimeout(() => { done = true; (jobWaiters.get(j.id) || new Set()).delete(fn); send(res, 200, view(j)); }, WAIT_MS);
      if (!jobWaiters.has(j.id)) jobWaiters.set(j.id, new Set());
      jobWaiters.get(j.id).add(fn);
      req.on('close', () => { done = true; clearTimeout(t); (jobWaiters.get(j.id) || new Set()).delete(fn); });
      return;
    }

    if (req.method === 'GET' && p === '/api/next') {
      b1LastSeen = now();
      const j = nextJob();
      if (j) return send(res, 200, { id: j.id, text: j.text });
      let done = false;
      const fn = () => {
        if (done) return;
        const job = nextJob();
        if (!job) return;
        done = true; clearTimeout(t); workerWaiters.delete(fn); b1LastSeen = now();
        send(res, 200, { id: job.id, text: job.text });
      };
      const t = setTimeout(() => { done = true; workerWaiters.delete(fn); b1LastSeen = now(); send(res, 204); }, WAIT_MS);
      workerWaiters.add(fn);
      req.on('close', () => { if (!done) { done = true; clearTimeout(t); workerWaiters.delete(fn); } });
      return;
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/))) {
      const j = jobs.get(m[1]);
      if (j && j.state === 'queued') fail(j, 'Canceled.');   // never handed to B1
      else if (j && j.state === 'working') { j.canceled = true; record(j, 'canceled', 'B2 stopped waiting (B1 was already writing)'); } // the result is just not used
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([\w-]+)\/(status|result)$/))) {
      b1LastSeen = now();
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: 'job not found' });
      const body = await readBody(req);
      if (m[2] === 'status') { if (j.state === 'working') { j.status = String(body.status || ''); touch(j); } }
      else if (body.error) fail(j, String(body.error));
      else if (j.state !== 'done') { j.state = 'done'; j.bid = String(body.bid || ''); j.status = 'Done'; touch(j); record(j, 'done', profileLines(j.bid)); }
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Bid Assistant relay (${person.name}) listening on http://${HOST}:${PORT}`);
  console.log(`Dashboard: http://${HOST === '0.0.0.0' ? 'SERVER-IP' : HOST}:${PORT}/`);
  console.log('Token: ' + (process.env.RELAY_TOKEN ? 'from RELAY_TOKEN' : 'in ' + person.file('token.txt')));
});
