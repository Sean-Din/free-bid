// Project search for the relay: looks for new projects on Freelancer's official API
// and filters them (budget, country, currency, skip words: filters.js). B2 gets the matching ones and bids.
// The filter settings are edited in the B2 popup and arrive with every request.
//
// API key: freelancer-token.txt in data/<name>/ (or the FREELANCER_TOKEN environment variable).
// It searches all the time, also while the bot is stopped, with the skills and filters B2 sent last
// (search-settings.json). Before B2 has sent any: the skills of the API key's account and the default filters.
// Freelancer allows about 1000 project searches per hour per key, shared by everything that uses the key.

const http = require('http');
const https = require('https');
const fs = require('fs');
const filters = require('./filters.js');
const alwaysSkip = require('./always-skip.js');
const person = require('./person.js');

const API = process.env.FREELANCER_API || 'https://www.freelancer.com/api';
const EVERY_MS = Math.max(Number(process.env.SEARCH_EVERY_SEC) || 15, 5) * 1000;
const RATE_LIMIT_PAUSE_MS = 60000;
const IDLE_MS = 60000;           // B2 counts as stopped when it has not asked for this long
const FORGET_MS = 60 * 60000;    // drop an unused search completely
const KEEP_ITEMS = 300;
const KEEP_SEEN = 5000;
const RUN = String(Date.now());  // changes when the relay restarts, so B2 knows its position is outdated

const now = () => Date.now();
const recentList = [];           // last projects with their filter result, for the dashboard, newest first
const searches = new Map();      // "skills|words" -> search

// read each time, so adding or changing the key needs no restart
function apiKey() {
  if (process.env.FREELANCER_TOKEN) return process.env.FREELANCER_TOKEN.trim();
  try { return fs.readFileSync(person.file('freelancer-token.txt'), 'utf8').trim(); } catch (_) { return ''; }
}

// ---------- settings of the search that always runs ----------
const SETTINGS_FILE = person.file('search-settings.json');
const DEFAULT_FILTERS = {
  minFixedUsd: 260, minHourlyUsd: 16,
  allowCountries: filters.DEFAULT_COUNTRIES, skipCurrencies: filters.DEFAULT_CURRENCIES, skipWords: filters.DEFAULT_SKIP_WORDS
};
let current = null;              // {jobs, query, filters, fromB2}
let startError = '';
let lastAsked = 0;               // when B2 last asked (0 = never)

function setCurrent(c) {
  const before = current && getSearch(current.jobs, current.query);
  current = c;
  const s = getSearch(c.jobs, c.query);
  if (before && before !== s) before.always = false;
  s.always = true;
  schedule(s);
}

// B2's settings, kept for when the bot is stopped or the relay restarts
function saveSettings(jobs, query, cfg) {
  const c = { jobs, query, filters: {}, fromB2: true };
  Object.keys(DEFAULT_FILTERS).forEach((k) => { c.filters[k] = cfg[k]; });
  if (JSON.stringify(c) === JSON.stringify(current)) return;
  setCurrent(c);
  try {
    fs.writeFileSync(SETTINGS_FILE + '.tmp', JSON.stringify(c, null, 2), { mode: 0o600 });
    fs.renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
  } catch (e) { console.log(new Date().toISOString() + '  search    could not save the settings: ' + e.message); }
}

async function start() {
  try {
    const c = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    readFilters(c.filters);
    if (Array.isArray(c.jobs)) { setCurrent({ jobs: c.jobs, query: c.query || '', filters: c.filters, fromB2: true }); return; }
  } catch (_) {}
  try {
    const key = apiKey();
    if (!key) throw new Error(NO_KEY);
    const r = await getJson(API + '/users/0.1/self/?jobs=true', { 'freelancer-oauth-v1': key, 'User-Agent': 'bid-relay/1.0' });
    if (r.status !== 200) throw new Error('Freelancer API: ' + (r.body.message || 'HTTP ' + r.status));
    const jobs = cleanJobs(((r.body.result && r.body.result.jobs) || []).map((j) => j.id));
    if (!jobs.length) throw new Error('No skills known yet: start the bot once so the relay gets your skills.');
    startError = '';
    if (!current) setCurrent({ jobs, query: '', filters: DEFAULT_FILTERS, fromB2: false });
  } catch (e) {
    startError = String(e.message || e);
    if (!current) setTimeout(() => { if (!current) start(); }, 60000);
  }
}

const NO_KEY = 'No Freelancer API key on the relay: put it in relay/data/' + person.name + '/freelancer-token.txt.';
const cleanJobs = (list) => Array.from(new Set((Array.isArray(list) ? list : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b).slice(0, 300);

function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).get(url, { headers, timeout: 20000 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('error', reject);
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 20 s')));
    req.on('error', reject);
  });
}

// only what the filters need (skip: the relay's own rules, which need the full data)
function slim(p) {
  const cur = p.currency || {};
  const country = (p.owner_info && p.owner_info.country) || {};
  return {
    id: p.id, title: p.title, seo_url: p.seo_url, type: p.type,
    budget: p.budget || {}, currency: { code: cur.code, exchange_rate: cur.exchange_rate },
    description: p.description || p.preview_description || '',
    jobs: (p.jobs || []).map((j) => j.name).filter(Boolean),
    country: country.name || '', time_submitted: p.time_submitted || 0,
    skip: alwaysSkip(p)
  };
}

// the relay's own rules first, then the settings from B2
const check = (p, cfg) => (p.skip ? { reason: p.skip } : filters.checkProject(p, p.country, cfg));

async function fetchProjects(s) {
  const key = apiKey();
  if (!key) throw new Error(NO_KEY);
  // newest first is the default order (reverse_sort=true would give the oldest)
  const q = ['limit=50', 'sort_field=time_submitted', 'compact=true', 'job_details=true', 'full_description=true', 'owner_info=true']
    .concat(s.jobs.map((id) => 'jobs[]=' + id));
  if (s.query) q.push('query=' + encodeURIComponent(s.query));
  const r = await getJson(API + '/projects/0.1/projects/active/?' + q.join('&'), { 'freelancer-oauth-v1': key, 'User-Agent': 'bid-relay/1.0' });
  if (r.status === 429) { const e = new Error('Freelancer API limit reached, waiting a minute.'); e.rateLimited = true; throw e; }
  if (r.status === 401 || r.status === 403) throw new Error('Freelancer refused the API key (HTTP ' + r.status + ').');
  if (r.status !== 200 || r.body.status !== 'success') throw new Error('Freelancer API: ' + (r.body.message || 'HTTP ' + r.status));
  return (r.body.result && r.body.result.projects) || [];
}

async function run(s) {
  s.timer = null;
  let pause = EVERY_MS;
  try {
    const projects = await fetchProjects(s);
    const fresh = projects.filter((p) => p && p.id && !s.seen.has(p.id));
    fresh.reverse().forEach((p) => { s.seen.add(p.id); s.items.push({ seq: ++s.seq, project: slim(p) }); });
    s.items = s.items.slice(-KEEP_ITEMS);
    if (s.always) fresh.forEach((p) => { const x = slim(p); remember(x, check(x, current.filters)); });
    if (s.seen.size > KEEP_SEEN) s.seen = new Set(Array.from(s.seen).slice(-KEEP_SEEN / 2));
    if (s.error || !s.lastOk) console.log(new Date().toISOString() + '  search    working (' + s.jobs.length + ' skills)');
    s.error = ''; s.lastOk = now();
    if (fresh.length) wake(s);
  } catch (e) {
    const error = String(e.message || e);
    if (error !== s.error) console.log(new Date().toISOString() + '  search    error: ' + error);
    s.error = error;
    if (e.rateLimited) pause = RATE_LIMIT_PAUSE_MS;
    wake(s);
  }
  s.nextAt = now() + pause;
  schedule(s);
}

function schedule(s) {
  if (s.timer || s.running) return;
  if (!s.always && !s.waiters.size && now() - s.asked > IDLE_MS) return;   // an older search nobody uses any more
  s.timer = setTimeout(() => {
    s.running = true;
    run(s).then(() => { s.running = false; schedule(s); });
  }, Math.max(0, s.nextAt - now()));
}

function wake(s) {
  const all = Array.from(s.waiters);
  s.waiters.clear();
  all.forEach((fn) => fn());
}

function getSearch(jobs, query) {
  const key = jobs.join(',') + '|' + query;
  if (!searches.has(key)) {
    searches.set(key, { jobs, query, items: [], seen: new Set(), seq: 0, waiters: new Set(), asked: now(), nextAt: 0, timer: null, running: false, always: false, error: '', lastOk: 0 });
  }
  searches.forEach((s, k) => { if (k !== key && !s.always && !s.waiters.size && now() - s.asked > FORGET_MS) { clearTimeout(s.timer); searches.delete(k); } });
  return searches.get(key);
}

// body: {jobs: [skill ids], query, filters, startedAt, run, after}. Calls done({run, after, projects, filtered, error, lastOk}) when there are
// new projects or an error B2 has not been told about, or after waitMs. Returns a function that cancels the wait.
function next(body, waitMs, done) {
  const cfg = readFilters(body.filters);
  const startedAt = Number(body.startedAt) || 0;
  const jobs = cleanJobs(body.jobs);
  const query = String(body.query || '').trim().slice(0, 200);
  const s = getSearch(jobs, query);
  const after = body.run === RUN + '|' + jobs.join(',') + '|' + query ? Number(body.after) || 0 : 0;
  const knownError = String(body.error || '');
  s.asked = lastAsked = now();
  saveSettings(jobs, query, cfg);
  const answer = () => done(Object.assign({
    run: RUN + '|' + jobs.join(',') + '|' + query, after: s.seq, error: s.error, lastOk: s.lastOk
  }, applyFilters(s.items.filter((x) => x.seq > after).map((x) => x.project), cfg, startedAt)));
  // An old error is retried first when the search was asleep; a current one is reported once.
  if (s.seq > after || (s.error && s.error !== knownError && (s.timer || s.running))) { answer(); schedule(s); return () => {}; }
  const finish = () => {
    if (s.seq <= after && s.error && s.error === knownError && now() < deadline) { s.waiters.add(finish); return; }
    clearTimeout(t); s.waiters.delete(finish); s.asked = lastAsked = now(); answer();
  };
  const deadline = now() + waitMs - 50;
  const t = setTimeout(finish, waitMs);
  s.waiters.add(finish);
  schedule(s);
  return () => { clearTimeout(t); s.waiters.delete(finish); };
}

// The settings from B2, checked: a missing setting must never mean "bid on everything".
function readFilters(f) {
  const ok = f && ['minFixedUsd', 'minHourlyUsd'].every((k) => typeof f[k] === 'number' && isFinite(f[k])) &&
    ['allowCountries', 'skipCurrencies', 'skipWords'].every((k) => typeof f[k] === 'string');
  if (!ok) throw new Error('B2 did not send its filter settings. Update the Freelancer extension (B2) to 1.21.0 or later.');
  return f;
}

function remember(p, c) {
  if (recentList.some((x) => x.id === p.id)) return;
  recentList.unshift({ id: p.id, t: p.time_submitted ? p.time_submitted * 1000 : now(), title: p.title, url: 'https://www.freelancer.com/projects/' + (p.seo_url || p.id),
    reason: c.reason || '', budget: c.item ? c.item.budget : '', country: p.country });
  recentList.sort((a, b) => b.t - a.t);   // a project can go live later than it was posted
  recentList.length = Math.min(recentList.length, 100);
}

// projects -> {projects: matched, filtered: [{id, title, reason, posted}]}; posted before Start = left out
function applyFilters(list, cfg, startedAt) {
  const out = { projects: [], filtered: [] };
  list.forEach((p) => {
    if (p.time_submitted && p.time_submitted * 1000 < startedAt - 60000) return;
    const c = check(p, cfg);
    remember(p, c);
    if (c.reason) out.filtered.push({ id: p.id, title: p.title, reason: c.reason, posted: p.time_submitted });
    else out.projects.push(c.item);
  });
  return out;
}

// active: the bot is asking for projects. searching: the relay searches (always, once it has settings).
function health() {
  const s = current && getSearch(current.jobs, current.query);
  return {
    hasKey: !!apiKey(), searching: !!s, active: lastAsked > 0 && now() - lastAsked < IDLE_MS,
    lastOk: s ? s.lastOk : 0, error: s ? s.error : startError,
    skills: s ? current.jobs.length : 0, ownSettings: !!(current && current.fromB2)
  };
}

start();
module.exports = { next, health, recent: () => recentList };
