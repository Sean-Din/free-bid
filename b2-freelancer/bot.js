// B2 background: auto-bid bot + message monitor (MMS).
// Loaded by background.js with importScripts('bot.js').
//
// New projects come from the relay server, which searches Freelancer with your API key and filters them.
// Messages are read through an open freelancer.com tab (same-origin, uses your login).
// Both report to Telegram via tgSend() from background.js.

const BOT_DEFAULTS = {
  botOn: false,
  mmsOn: true,
  minFixedUsd: 260,
  minHourlyUsd: 16,
  allowCountries: FBAFilters.DEFAULT_COUNTRIES,   // only clients from these countries get a bid
  skipCurrencies: FBAFilters.DEFAULT_CURRENCIES,  // e.g. INR
  skipWords: FBAFilters.DEFAULT_SKIP_WORDS,       // title / description / skills
  keywords: '',          // optional search words; empty = all new projects
  pauseMin: 2,           // seconds between actions (random in [min, max])
  pauseMax: 5,
  maxAgeMin: 30,         // ignore projects posted longer ago than this
  checkEverySec: 5,      // timer mode: how often to look for new projects
  detectMode: 'relay',   // 'relay' = the relay server searches, 'live' = Freelancer's real-time feed, 'timer' = check every N s
  watchUrl: 'https://www.freelancer.com/search/projects'
};
const getBot = () => chrome.storage.sync.get(BOT_DEFAULTS);
const F = FBAFilters; // filters.js (the relay uses the same file)
const { num, toUsdRate, budgetResult, apiBudget } = F;
const local = (k) => chrome.storage.local.get(k);
const setLocal = (o) => chrome.storage.local.set(o);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- log (shown in the popup) ----------------
// Log entries older than 1 hour are removed automatically.
const LOG_KEEP_MS = 60 * 60 * 1000;
const freshLog = (list) => (list || []).filter((e) => e && typeof e === 'object' && Date.now() - e.t < LOG_KEEP_MS);

// Log writes run one after another: two lines written at the same moment used to overwrite each other.
let logChain = Promise.resolve();
function log(line) {
  const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const entry = { t: Date.now(), s: `${t}  ${line}` };
  const run = logChain.then(async () => {
    const { botLog = [] } = await local('botLog');
    const list = freshLog(botLog);
    list.push(entry);
    await setLocal({ botLog: list.slice(-500) });
  });
  logChain = run.catch(() => {});
  return run;
}

function pruneLog() {
  const run = logChain.then(async () => {
    const { botLog = [] } = await local('botLog');
    const list = freshLog(botLog);
    if (list.length !== botLog.length) await setLocal({ botLog: list });
  });
  logChain = run.catch(() => {});
  return run;
}
async function setStatus(part, text) { await setLocal({ ['status_' + part]: text }); }

// ---------------- worker tab ----------------
const bidTabs = new Set(); // the bot's bid tab (never used for API calls)

async function workerTab() {
  const { workerTabId, bidTabId } = await local(['workerTabId', 'bidTabId']);
  const ok = (t) => t && !bidTabs.has(t.id) && t.id !== bidTabId && /^https:\/\/www\.freelancer\./.test(t.url || t.pendingUrl || '');
  if (workerTabId) {
    try { const t = await chrome.tabs.get(workerTabId); if (ok(t)) return t; } catch (_) {}
  }
  const open = (await chrome.tabs.query({ url: 'https://www.freelancer.com/*' })).filter(ok);
  let t = open.find((x) => !x.discarded) || open[0];
  if (!t) {
    t = await chrome.tabs.create({ url: 'https://www.freelancer.com/dashboard', active: false });
    await tabLoaded(t.id);
  }
  await setLocal({ workerTabId: t.id });
  return t;
}

function tabLoaded(tabId, timeout = 45000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') done(); }).catch(done);
  });
}

async function tabReady(tabId) {
  let injectError = '';
  for (let i = 0; i < 30; i++) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.discarded) { await chrome.tabs.reload(tabId); await tabLoaded(tabId); }
      const r = await chrome.tabs.sendMessage(tabId, { type: 'FBA_PING' });
      if (r?.ok) return r;
    } catch (_) {}
    // no answer: load the page script into the tab ourselves (tab opened before a reload, script blocked, …)
    if (i === 3 || i === 15) {
      try {
        await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] }).catch(() => {});
        await chrome.scripting.executeScript({ target: { tabId }, files: ['filters.js', 'parse.js', 'content.js'] });
        injectError = '';
      } catch (e) {
        injectError = e.message || String(e);
      }
    }
    await wait(1000);
  }
  // still nothing: say why
  let where = '';
  try {
    const t = await chrome.tabs.get(tabId);
    where = ` Tab: ${t.url || t.pendingUrl || '?'} (${t.status}${t.discarded ? ', discarded' : ''}${t.frozen ? ', frozen' : ''}).`;
  } catch (_) { where = ' The tab was closed.'; }
  throw new Error('The Freelancer tab does not respond.' + where + (injectError ? ' Chrome says: ' + injectError : ' Reload that tab, or check that B2 may run on freelancer.com (chrome://extensions → B2 → Details → Site access).'));
}

async function api(path) {
  const t = await workerTab();
  await tabReady(t.id);
  const r = await chrome.tabs.sendMessage(t.id, { type: 'FBA_API', path });
  if (!r?.ok) throw new Error(`Freelancer API ${path.split('?')[0]}: ${r?.error || 'no answer'}`);
  return r;
}

// ---------------- helpers ----------------
const countryOf = (users, id) => {
  const u = users && (users[id] || users[String(id)]);
  return (u && u.location && u.location.country && u.location.country.name) || '';
};
// Two jobs run side by side:
//   checker: finds new projects every 30 s (also while a bid is running) and PUSHES them on a stack
//   bidder:  POPS the newest project from the stack (last in, first out), removes it, bids, repeats
let polling = false, bidding = false;
Object.defineProperty(globalThis, 'busy', { get: () => polling || bidding }); // used by tests

// ---------------- stack (saved, so nothing is lost if the browser restarts) ----------------
// Stack and seen-list updates run one at a time, so projects arriving together can't overwrite each other.
let lockChain = Promise.resolve();
function locked(fn) {
  const run = lockChain.then(fn, fn);
  lockChain = run.catch(() => {});
  return run;
}

function stackPush(items) { return locked(() => stackPushNow(items)); }
async function stackPushNow(items) {
  if (!items.length) return;
  const { botStack = [] } = await local('botStack');
  const have = new Set(botStack.map((p) => p.id));
  items.slice().sort((x, y) => x.posted - y.posted)        // oldest first, so the newest ends on top
    .forEach((p) => { if (!have.has(p.id)) botStack.push(p); });
  await setLocal({ botStack });
  await log(`Stack +${items.length} → ${botStack.length} waiting`);
}
function stackPop() { return locked(stackPopNow); }
async function stackPopNow() {
  const { botStack = [] } = await local('botStack');
  const p = botStack.pop();            // newest on top
  await setLocal({ botStack });
  return { p, left: botStack.length };
}

// ---------------- MMS: new client messages -> Telegram ----------------
async function checkMessages() {
  const r = await api('/api/messages/0.1/threads/?limit=30&last_message=true&user_details=true&context_details=true');
  const res = r.result || {};
  const threads = res.threads || [];
  const users = res.users || {};
  const { mmsSeen = null, selfId = null } = await local(['mmsSeen', 'selfId']);
  let me = r.userId || selfId;
  if (!me) {
    try { me = (await api('/api/users/0.1/self/')).result.id; await setLocal({ selfId: me }); } catch (_) {}
  }

  const seen = mmsSeen || {};
  const first = !mmsSeen; // first run: remember everything, alert nothing
  const fresh = [];
  for (const th of threads) {
    const msg = th.message || th.last_message || (th.thread && th.thread.message);
    if (!msg || !msg.id) continue;
    const tid = th.id || (th.thread && th.thread.id);
    if (seen[tid] === msg.id) continue;
    seen[tid] = msg.id;
    if (first || String(msg.from_user) === String(me)) continue;
    fresh.push({ th, msg });
  }
  await setLocal({ mmsSeen: seen });

  for (const { th, msg } of fresh) {
    let name = '';
    const u = users[msg.from_user] || users[String(msg.from_user)];
    if (u) name = u.username || u.display_name || '';
    if (!name) {
      try { const ur = await api(`/api/users/0.1/users/?users[]=${msg.from_user}`); const x = (ur.result.users || {})[msg.from_user]; name = (x && x.username) || ''; } catch (_) {}
    }
    if (/recruiter/i.test(name)) { await log(`MMS: skipped message from ${name}`); continue; }

    const ctx = (th.thread && th.thread.context) || th.context || {};
    let title = (th.context_details && th.context_details.title) || '';
    if (!title && ctx.type === 'project' && ctx.id) {
      try { const pr = await api(`/api/projects/0.1/projects/?projects[]=${ctx.id}`); title = ((pr.result.projects || [])[0] || {}).title || ''; } catch (_) {}
    }
    // only the message itself is in code format, so it can be copied with one tap
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const body = String(msg.message || '(attachment)').slice(0, 3500);
    const head = `💬 New message\nProject: ${title || '(no project)'}\nClient: ${name || msg.from_user}`;
    const sent = await tgSend(`${esc(head)}\n\n<code>${esc(body)}</code>`, { html: true, plain: `${head}\n\n${body}` });
    await log(`MMS: message from ${name || msg.from_user}${sent.ok ? ' → Telegram' : ' (Telegram failed: ' + sent.error + ')'}`);
  }
  await setStatus('mms', `checked ${threads.length} chats at ${new Date().toLocaleTimeString()}`);
}

// ---------------- bot: find projects ----------------
async function findProjects(cfg) {
  const q = cfg.keywords.trim() ? '&query=' + encodeURIComponent(cfg.keywords.trim()) : '';
  const r = await api('/api/projects/0.1/projects/active/?limit=50&sort_field=time_submitted&compact=true&job_details=true&owner_info=true&user_details=true&user_country_details=true&full_description=true' + q);
  const projects = (r.result && r.result.projects) || [];
  const users = (r.result && r.result.users) || {};
  const { botSeen = [], botStartedAt = Date.now(), botBaseline = false } = await local(['botSeen', 'botStartedAt', 'botBaseline']);
  const seen = new Set(botSeen);

  // First check after Start: everything already listed is old — remember it, bid on nothing.
  if (!botBaseline) {
    projects.forEach((p) => seen.add(p.id));
    await setLocal({ botSeen: [...seen].slice(-3000), botBaseline: true });
    await setStatus('find', `watching for new projects (ignoring ${projects.length} already posted) — ${new Date().toLocaleTimeString()}`);
    await log(`Watching for projects posted after ${new Date(botStartedAt).toLocaleTimeString()}`);
    return [];
  }

  const fresh = projects.filter((p) => !seen.has(p.id));
  await setLocal({ botSeen: [...seen, ...fresh.map((p) => p.id)].slice(-3000) });
  // posted before Start (when Freelancer tells us the time) -> old
  const current = fresh.filter((p) => !(p.time_submitted && p.time_submitted * 1000 < botStartedAt - 60000));
  const picked = await filterProjects(current, cfg, (p) => (p.owner_info && p.owner_info.country && p.owner_info.country.name) || countryOf(users, p.owner_id));
  await setStatus('find', `${current.length} new, ${picked.length} matched — last check ${new Date().toLocaleTimeString()}`);
  return picked;
}

// Projects from Freelancer's API -> the ones that match the settings (timer mode; the relay does this itself).
async function filterProjects(projects, cfg, countryFor) {
  const picked = [];
  for (const p of projects) {
    const c = F.checkProject(p, countryFor(p), cfg);
    if (c.reason) await log(`Filtered: ${p.title} — ${c.reason}`); else picked.push(c.item);
  }
  return picked;
}

// ---------------- relay mode: the relay server searches and filters, B2 bids ----------------
let relaySearching = false;
let relayPos = { run: '', after: 0, error: '' };   // where we are in the relay's list
let skillCache = { key: null, ids: [], at: 0 };

async function relaySkills(cfg) {
  const key = cfg.watchUrl || '';
  if (skillCache.key !== key || Date.now() - skillCache.at > 10 * 60000) skillCache = { key, ids: await jobIdsFor(cfg), at: Date.now() };
  return skillCache.ids;
}

// The settings are edited in this popup; the relay applies them.
const relayFilters = (cfg) => ({
  minFixedUsd: cfg.minFixedUsd, minHourlyUsd: cfg.minHourlyUsd,
  allowCountries: cfg.allowCountries, skipCurrencies: cfg.skipCurrencies, skipWords: cfg.skipWords
});

async function relayLoop() {
  if (relaySearching) return;
  relaySearching = true;
  // Chrome stops the background after ~30 s without activity; this keeps it alive while the relay is asked
  const awake = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  let lastError = '';
  const wanted = (cfg) => cfg.botOn && cfg.detectMode === 'relay';
  try {
    while (true) {
      const cfg = await settings();
      if (!wanted(cfg) || !(await hasOpenWindow())) break;
      try {
        const relay = await getRelay();
        if (!relay.relayUrl || !relay.relayToken) throw new Error('No pairing code: the relay searches for projects, so paste its code in the B2 popup.');
        const jobs = await relaySkills(cfg);
        const { botStartedAt = Date.now() } = await local('botStartedAt');
        let r;
        try {
          r = await relayJson(relay, '/api/projects/next', {
            method: 'POST', body: JSON.stringify({ jobs, query: cfg.keywords.trim(), filters: relayFilters(cfg), startedAt: botStartedAt, ...relayPos }), signal: AbortSignal.timeout(40000)
          });
        } catch (e) {
          throw /^not found$/i.test(e.message) ? new Error('The relay is an old version without project search. Update it on the VPS.') : e;
        }
        if (!Array.isArray(r.filtered)) throw new Error('The relay is an old version without filters. Update it on the VPS.');
        const after = await settings();
        if (!wanted(after)) break;     // stopped while waiting
        await onRelayProjects(r.projects || [], r.filtered);
        relayPos = { run: r.run, after: r.after, error: r.error || '' };
        if (r.error) throw new Error(r.error);
        if (lastError) { await log('Project search: working again'); lastError = ''; }
        await setStatus('find', `relay search (${jobs.length} skills) — last check ${new Date(r.lastOk || Date.now()).toLocaleTimeString()}`);
      } catch (e) {
        await setStatus('find', '✗ ' + e.message);
        if (e.message !== lastError) { lastError = e.message; await log('Project search error: ' + e.message); }
        await wait(5000);
      }
    }
  } finally {
    clearInterval(awake);
    relaySearching = false;
  }
}

// projects: matched, ready for the stack. filtered: [{id, title, reason}], only for the log.
async function onRelayProjects(projects, filtered) {
  if (!projects.length && !filtered.length) return;
  const isNew = await locked(async () => {
    const { botSeen = [], botStartedAt = Date.now() } = await local(['botSeen', 'botStartedAt']);
    const seen = new Set(botSeen);
    const ids = [...projects, ...filtered].map((p) => p.id).filter((id) => !seen.has(id));
    await setLocal({ botSeen: [...botSeen, ...ids].slice(-3000) });
    const fresh = new Set(ids);
    // the bot may have been restarted while waiting: check the start time again
    return (p) => fresh.has(p.id) && !(p.posted && p.posted * 1000 < botStartedAt - 60000);
  });
  for (const p of filtered.filter(isNew)) await log(`Filtered: ${p.title} — ${p.reason}`);
  await stackPush(projects.filter(isNew));
  work(); // not awaited: searching goes on while bidding
}

// ---------------- bot: bid on one project ----------------
// One bid tab, reused for every project (it is never closed by the bot).
// Separate from the search tab, whose live feed must stay connected.
async function openInBidTab(url) {
  const { bidTabId } = await local('bidTabId');
  let tab = null;
  if (bidTabId) { try { tab = await chrome.tabs.get(bidTabId); } catch (_) { tab = null; } }
  if (tab) {
    bidTabs.add(tab.id);
    // a half-finished bid form could ask "Leave site?" and block the move: switch that off first
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'MAIN',
      func: () => { window.onbeforeunload = null; window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true); }
    }).catch(() => {});
    if (await navigate(tab.id, url)) return tab;
    await log('The bid tab did not move to the next project; opening a new bid tab');
    chrome.tabs.remove(tab.id).catch(() => {});
  }
  tab = await chrome.tabs.create({ url, active: false });
  bidTabs.add(tab.id);
  await setLocal({ bidTabId: tab.id });
  await tabLoaded(tab.id);
  return tab;
}

// go to url in tabId and wait until the new page has loaded (false if it doesn't start within 15 s)
function navigate(tabId, url) {
  return new Promise((resolve) => {
    let started = false;
    const done = (ok) => { chrome.tabs.onUpdated.removeListener(l); clearTimeout(t1); clearTimeout(t2); resolve(ok); };
    const l = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') started = true;
      if (started && info.status === 'complete') done(true);
    };
    const t1 = setTimeout(() => { if (!started) done(false); }, 15000);
    const t2 = setTimeout(() => done(started), 60000);
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.update(tabId, { url }).catch(() => done(false));
  });
}

async function bidOn(p, cfg) {
  await log(`Bidding: ${p.title} (${p.hourly ? 'hourly' : 'fixed'} up to $${p.usd}${p.country ? ', ' + p.country : ''})`);
  const t = await openInBidTab(p.url);
  let r = null;
  // Freelancer can reload / redirect the page while it loads, which cuts the connection: retry then.
  for (let attempt = 1; attempt <= 3 && !r; attempt++) {
    await wait(800);
    await tabLoaded(t.id);
    await tabReady(t.id);
    try {
      r = await chrome.tabs.sendMessage(t.id, {
        type: 'FBA_AUTO_BID',
        opts: {
          pauseMin: cfg.pauseMin, pauseMax: cfg.pauseMax, hourly: !!p.hourly, budgetText: p.budget || '',
          country: p.country || '', allowCountries: cfg.allowCountries, skipCurrencies: cfg.skipCurrencies, skipWords: cfg.skipWords
        }
      });
    } catch (e) {
      if (!/message channel closed|Receiving end does not exist|port closed/i.test(e.message) || attempt === 3) throw e;
      await log(`Page reloaded during the bid, retrying (${attempt}/2)…`);
      await wait(2000);
    }
  }
  if (r?.skipped) { await log(`Skipped: ${p.title} — ${r.reason}`); return; }
  // ✅ placed · 🚫 the project can't take a bid (already bid, closed, not allowed) · ⏭️ the BID chat chose to skip it · ❌ a real failure
  const line = r?.ok
    ? bidReport(`✅ Bid placed${r.sealed ? ' (sealed)' : ''}`, p, r)
    : r?.noForm
      ? bidReport('🚫 Can\'t bid', p, r, r.reason)
      : r?.aiSkip
        ? bidReport('⏭️ Skipped by AI', p, r, r.reason)
        : bidReport('❌ Bid failed', p, r, (r && r.reason) || 'no answer from the page');
  await tgSend(line);
  await log(line.split('\n').slice(0, 2).join(' — ').replace(' — Project:', ':'));
}

// ---------------- Telegram report after each bid ----------------
// ✅ Bid placed (sealed)
// Project: …
// Country: 🇬🇧 United Kingdom
// My bid: $310 (Design profile)
// Deadline: 3 days
// https://www.freelancer.com/projects/…
// Reason: …            (only when it failed / was skipped)
const COUNTRY_CODES = {
  'united states': 'US', 'canada': 'CA', 'mexico': 'MX', 'australia': 'AU', 'new zealand': 'NZ', 'hong kong': 'HK',
  'taiwan': 'TW', 'china': 'CN', 'singapore': 'SG', 'saudi arabia': 'SA', 'united arab emirates': 'AE', 'cyprus': 'CY',
  'georgia': 'GE', 'qatar': 'QA', 'turkey': 'TR', 'turkiye': 'TR', 'south africa': 'ZA', 'morocco': 'MA',
  'albania': 'AL', 'austria': 'AT', 'belgium': 'BE', 'bosnia and herzegovina': 'BA', 'bulgaria': 'BG', 'croatia': 'HR',
  'czechia': 'CZ', 'czech republic': 'CZ', 'denmark': 'DK', 'estonia': 'EE', 'finland': 'FI', 'france': 'FR',
  'germany': 'DE', 'greece': 'GR', 'hungary': 'HU', 'iceland': 'IS', 'ireland': 'IE', 'italy': 'IT', 'latvia': 'LV',
  'liechtenstein': 'LI', 'lithuania': 'LT', 'luxembourg': 'LU', 'malta': 'MT', 'moldova': 'MD', 'monaco': 'MC',
  'montenegro': 'ME', 'netherlands': 'NL', 'north macedonia': 'MK', 'macedonia': 'MK', 'norway': 'NO', 'poland': 'PL',
  'portugal': 'PT', 'romania': 'RO', 'san marino': 'SM', 'serbia': 'RS', 'slovakia': 'SK', 'slovenia': 'SI',
  'spain': 'ES', 'sweden': 'SE', 'switzerland': 'CH', 'united kingdom': 'GB', 'vatican city': 'VA', 'holy see': 'VA',
  'india': 'IN', 'pakistan': 'PK', 'bangladesh': 'BD', 'indonesia': 'ID', 'philippines': 'PH', 'nigeria': 'NG',
  'egypt': 'EG', 'nepal': 'NP', 'sri lanka': 'LK', 'brazil': 'BR', 'argentina': 'AR', 'chile': 'CL', 'colombia': 'CO',
  'peru': 'PE', 'japan': 'JP', 'south korea': 'KR', 'israel': 'IL', 'kenya': 'KE', 'malaysia': 'MY', 'thailand': 'TH',
  'vietnam': 'VN', 'ukraine': 'UA', 'russia': 'RU', 'kuwait': 'KW', 'bahrain': 'BH', 'oman': 'OM', 'jordan': 'JO'
};
const titleCase = (s) => String(s || '').replace(/\b[a-z]/g, (c) => c.toUpperCase());
function countryLine(name) {
  const n = FBAFilters.norm(name);
  if (!n) return '';
  const code = COUNTRY_CODES[n];
  const flag = code ? String.fromCodePoint(...[...code].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65)) + ' ' : '';
  return `Country: ${flag}${/[A-Z]/.test(name) ? name : titleCase(name)}`;
}
const money = (n) => (Number.isInteger(n) ? String(n) : Number(n).toFixed(2));

function bidReport(head, p, r, reason) {
  const lines = [head, `Project: ${p.title}`];
  const c = countryLine(p.country || (r && r.country));
  if (c) lines.push(c);
  if (r && r.amount != null) lines.push(`My bid: $${money(r.amount)}${r.hourly ? '/hr' : ''}${r.profile ? ` (${r.profile} profile)` : ''}`);
  if (r && r.days != null) lines.push(`Deadline: ${r.days} day${r.days === 1 ? '' : 's'}`);
  lines.push(p.url);
  if (reason) lines.push(`Reason: ${reason}`);
  return lines.join('\n');
}

// ---------------- jobs ----------------
async function settings() {
  const cfg = await getBot();
  const { tgToken, tgChatId } = await chrome.storage.sync.get({ tgToken: '', tgChatId: '' });
  cfg.mmsOn = cfg.mmsOn && !!(tgToken && tgChatId); // message alerts need Telegram
  return cfg;
}

// checker: messages + new projects -> stack
async function poll(opts = {}) {
  if (polling) return;
  polling = true;
  try {
    const cfg = await settings();
    const wantProjects = cfg.botOn && (cfg.detectMode === 'timer' || opts.projects);
    if (cfg.mmsOn && (opts.messagesNow || Date.now() - lastMms >= (cfg.detectMode === 'live' ? 55000 : 15000))) {
      lastMms = Date.now();
      try { await checkMessages(); } catch (e) { await setStatus('mms', '✗ ' + e.message); await log('MMS error: ' + e.message); }
    }
    if (wantProjects) {
      try { await stackPush(await findProjects(cfg)); } catch (e) { await setStatus('find', '✗ ' + e.message); await log('Project search error: ' + e.message); }
    }
  } finally {
    polling = false;
  }
}

// bidder: pop newest, bid, repeat until the stack is empty or the bot is stopped
async function work() {
  if (bidding) return;
  bidding = true;
  try {
    while (true) {
      const cfg = await settings();
      if (!cfg.botOn || !(await hasOpenWindow())) break;
      const { p, left } = await stackPop();
      if (!p) break;
      await setStatus('stack', `${left} waiting`);
      try { await bidOn(p, cfg); } catch (e) { await log(`Error on ${p.title}: ${e.message}`); await tgSend(bidReport('❌ Bid failed', p, null, e.message)); }
      await wait((cfg.pauseMin + Math.random() * Math.max(0, cfg.pauseMax - cfg.pauseMin)) * 1000);
    }
  } finally {
    bidding = false;
    const { botStack = [] } = await local('botStack');
    await setStatus('stack', `${botStack.length} waiting`);
  }
}

let lastMms = 0;

async function tick() {
  await poll();
  work(); // not awaited: bidding runs while the next checks keep filling the stack
}

// Fast loop: checks every few seconds while the bot (or MMS) is on.
// The 30 s alarm below only restarts this loop if Chrome ever stopped the background worker.
let looping = false;
async function loop() {
  if (looping) return;
  looping = true;
  try {
    while (true) {
      const cfg = await settings();
      if (!cfg.botOn || cfg.detectMode !== 'timer') break; // live mode: no timer for projects
      await tick();
      await wait(Math.max(3, Number(cfg.botOn ? cfg.checkEverySec : 15) || 5) * 1000);
    }
  } finally {
    looping = false;
  }
}

async function updateBadge() {
  const { botOn } = await getBot();
  chrome.action.setBadgeText({ text: botOn ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#1e8e4e' });
}

// project data from the live feed (fields vary: numbers or text)
function liveBudget(d) {
  const cur = d.currency || {};
  const code = String(cur.code || d.currencyCode || 'USD').toUpperCase();
  const his = [d.maxbudget, d.max_budget, d.budget && d.budget.maximum].map(num).filter((n) => n != null);
  const los = [d.minbudget, d.min_budget, d.budget && d.budget.minimum].map(num).filter((n) => n != null);
  const hi = his.length ? Math.max(...his) : null;
  const lo = los.length ? Math.min(...los) : null;
  return budgetResult(lo, hi != null && lo != null && hi < lo ? lo : hi, code, toUsdRate(code, cur.exchangerate != null ? cur.exchangerate : cur.exchange_rate));
}

// ---------------- live mode: Freelancer's real-time notification feed ----------------
// The same feed freelancer.com uses for "VIEW NEW PROJECTS": wss://notifications.freelancer.com
// It is opened inside a freelancer.com tab (content.js) with your login, subscribed to your skills,
// and pushes every new project as a "projectSearchActive" message — no timer.
const ISO_COUNTRY = { IN: 'India', PK: 'Pakistan', BD: 'Bangladesh', ID: 'Indonesia', US: 'United States', GB: 'United Kingdom', CA: 'Canada', AU: 'Australia', DE: 'Germany', AE: 'United Arab Emirates', PH: 'Philippines', NG: 'Nigeria', EG: 'Egypt', NP: 'Nepal', LK: 'Sri Lanka' };

async function watchTab(cfg) {
  const want = (cfg.watchUrl || BOT_DEFAULTS.watchUrl).split(/[?#]/)[0].replace(/\/$/, '');
  const { watchTabId } = await local('watchTabId');
  const isWatch = (t) => t && (t.url || t.pendingUrl || '').split(/[?#]/)[0].replace(/\/$/, '') === want;
  if (watchTabId) { try { const t = await chrome.tabs.get(watchTabId); if (isWatch(t)) return t; } catch (_) {} }
  let t = (await chrome.tabs.query({ url: 'https://www.freelancer.com/*' })).find(isWatch);
  if (!t) {
    t = await chrome.tabs.create({ url: cfg.watchUrl || BOT_DEFAULTS.watchUrl, active: false });
    await log('Opened a Freelancer search tab for the live feed (keep it open)');
    await tabLoaded(t.id);
  }
  await setLocal({ watchTabId: t.id });
  return t;
}

async function freelancerAuth() {
  const get = (name) => chrome.cookies.get({ url: 'https://www.freelancer.com', name });
  const [h, u] = await Promise.all([get('GETAFREE_AUTH_HASH_V2'), get('GETAFREE_USER_ID')]);
  if (!h || !u) throw new Error('Not logged in to freelancer.com in this Chrome.');
  return { hash2: decodeURIComponent(h.value), userId: Number(u.value) };
}

// skills to listen to: projectSkills=… in the search URL, else the skills on your profile
async function jobIdsFor(cfg) {
  const m = (cfg.watchUrl || '').match(/[?&]projectSkills=([\d,%C]+)/i);
  if (m) {
    const ids = decodeURIComponent(m[1]).split(',').map(Number).filter(Boolean);
    if (ids.length) return ids;
  }
  const r = await api('/api/users/0.1/self/?jobs=true');
  const ids = ((r.result && r.result.jobs) || []).map((j) => j.id).filter(Boolean);
  if (!ids.length) throw new Error('No skills found: add skills to your profile or put projectSkills=… in the search URL.');
  return ids;
}

let liveState = 'off', liveLastProject = 0, liveStarting = false;

async function liveStatus() {
  const parts = [`live feed: ${liveState}`];
  if (liveLastProject) parts.push(`last new project ${new Date(liveLastProject).toLocaleTimeString()}`);
  await setStatus('find', parts.join(' — '));
}

async function liveMode(cfg) {
  if (liveStarting) return;
  liveStarting = true;
  try {
    const t = await watchTab(cfg);
    await tabReady(t.id);
    const st = await chrome.tabs.sendMessage(t.id, { type: 'FBA_WS_STATE' }).catch(() => null);
    // a feed that is (re)connecting by itself is left alone: starting it again made a second connection
    if (st && /^(live|connecting|authenticating|reconnecting)$/.test(st.state)) return;
    const auth = await freelancerAuth();
    const jobIds = await jobIdsFor(cfg);
    await chrome.tabs.sendMessage(t.id, { type: 'FBA_WS_START', ...auth, jobIds });
    await log(`Live feed: connecting (${jobIds.length} skills)`);
  } catch (e) {
    liveState = '✗ ' + e.message;
    await liveStatus();
    await log('Live feed error: ' + e.message);
  } finally {
    liveStarting = false;
  }
}

async function liveStop() {
  const { watchTabId } = await local('watchTabId');
  if (watchTabId) chrome.tabs.sendMessage(watchTabId, { type: 'FBA_WS_STOP' }).catch(() => {});
  liveState = 'off';
}

async function countryOfUser(userId) {
  try {
    const r = await api(`/api/users/0.1/users/?users[]=${userId}&user_details=true&user_location_details=true&compact=true`);
    const u = Object.values((r.result && r.result.users) || {})[0];
    const c = u && u.location && u.location.country;
    return (c && (c.name || ISO_COUNTRY[(c.code || '').toUpperCase()])) || '';
  } catch (_) { return ''; }
}

// all text of a live-feed project that skip words are checked against
const liveText = (d) => [d.title, d.name, d.preview_description, d.description, d.appended_descr, d.jobString,
  ...(Array.isArray(d.jobs) ? d.jobs.map((j) => (j && typeof j === 'object' ? j.name : j)) : [])]
  .filter((x) => typeof x === 'string' && x).join('\n');

async function onLiveProject(d) {
  const cfg = await settings();
  if (!cfg.botOn || cfg.detectMode !== 'live' || !d || !d.id) return;
  const name = d.title || ('Project ' + d.id);
  if (!(await hasOpenWindow())) { await log(`Ignored: ${name} — no Chrome window open`); return; }
  liveLastProject = Date.now();
  const { botStartedAt = Date.now() } = await local('botStartedAt');
  const isNew = await locked(async () => {
    const { botSeen = [] } = await local('botSeen');
    if (botSeen.includes(d.id)) return false;
    await setLocal({ botSeen: [...botSeen, d.id].slice(-3000) });
    return true;
  });
  if (!isNew) return; // the feed sometimes repeats a project
  await log(`Feed: new project "${name}"`);
  await liveStatus();
  // posted before Start? (Freelancer uses time_submitted, time or submitDate)
  const posted = Number(d.time_submitted) || Number(d.time) || (d.submitDate ? Math.floor(Date.parse(d.submitDate) / 1000) : 0);
  if (posted && posted * 1000 < botStartedAt - 60000) {
    await log(`Ignored: ${name} — posted ${new Date(posted * 1000).toLocaleTimeString()}, before Start`);
    return;
  }

  const title = d.title || ('Project ' + d.id);
  const word = F.skipWordHit(liveText(d), cfg.skipWords);
  if (word) { await log(`Filtered: ${title} — skip word "${word}"`); return; }
  const hourly = d.projIsHourly === true || d.projIsHourly === 1 || d.projIsHourly === '1' || /hour/i.test(String(d.type || ''));
  let b = liveBudget(d);
  const min = hourly ? cfg.minHourlyUsd : cfg.minFixedUsd;
  if (b.usdMax == null || b.usdMax <= min) {
    // looks too low (or unreadable): check the project's own data before skipping it
    try {
      const r = await api(`/api/projects/0.1/projects/?projects[]=${d.id}&compact=true`);
      const p = ((r.result && r.result.projects) || [])[0];
      if (p) b = apiBudget(p);
    } catch (_) {}
  }
  if (F.currencySkipped(b.code, cfg.skipCurrencies)) { await log(`Filtered: ${title} — ${b.code} project`); return; }
  const max = b.usdMax;
  if (max == null || max <= min) { await log(`Filtered: ${title} — budget ${b.text}${hourly ? '/h' : ''} (need over $${min}${hourly ? '/h' : ''})`); return; }

  // The client's country from their profile. Unknown here = checked again on the project page.
  // (The currency's country is not used: a USD project can come from anywhere.)
  const owner = d.userId || d.owner_id || d.ownerId;
  const country = owner ? await countryOfUser(owner) : '';
  if (F.countryAllowed(country, cfg.allowCountries) === false) { await log(`Filtered: ${title} — client from ${country} (not an allowed country)`); return; }

  const seo = String(d.seo_url || d.id);
  const url = seo.startsWith('http') ? seo : 'https://www.freelancer.com/projects/' + seo;
  await stackPush([{ id: d.id, title, url, hourly, usd: Math.round(max), budget: b.text + (hourly ? ' per hour' : ''), country, posted: d.time_submitted || Math.floor(Date.now() / 1000) }]);
  work();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'FBA_WS_PROJECT') { onLiveProject(msg.data); return; }
  if (msg?.type === 'FBA_WS_NOTE') { log('Live feed: ' + msg.text); return; }
  if (msg?.type === 'FBA_WS_STATS') {
    const st = msg.stats || {};
    log(`Live feed, last 10 min: ${st.projects || 0} new project${st.projects === 1 ? '' : 's'}${st.oldProjects ? ` (${st.oldProjects} older re-announced project${st.oldProjects === 1 ? '' : 's'} ignored)` : ''}`);
    return;
  }
  if (msg?.type === 'FBA_WS_PAGE_LOADED') {
    // Freelancer reloaded the search page: its page script (and the feed in it) started over
    (async () => {
      const cfg = await settings();
      const { watchTabId } = await local('watchTabId');
      if (!cfg.botOn || cfg.detectMode !== 'live' || !sender.tab || sender.tab.id !== watchTabId) return;
      if (liveState === 'off') return; // first start: heartbeat handles it
      await log('Live feed: the search page reloaded — reconnecting now');
      liveState = 'off'; liveStarting = 0;
      liveMode(cfg);
    })();
    return;
  }
  if (msg?.type === 'FBA_WS_STATE_CHANGED') {
    liveState = msg.state;
    liveStatus();
    if (msg.state === 'live') log(msg.first === false ? 'Live feed: reconnected' : 'Live feed: connected, waiting for new projects');
    return;
  }
  if (msg?.type === 'FBA_WS_MESSAGE') { poll({ messagesNow: true }); return; } // a chat event: check messages now
});

// Chrome often keeps running in the background after its last window is closed. Then the bot must
// do nothing: opening its tabs would make Chrome open a new window by itself.
async function hasOpenWindow() {
  try { return (await chrome.windows.getAll({ windowTypes: ['normal'] })).length > 0; } catch (_) { return true; }
}

async function heartbeat() {
  pruneLog();
  if (!(await hasOpenWindow())) { if (liveState !== 'off') liveStop(); return; }
  const cfg = await settings();
  if (cfg.mmsOn) poll(); // messages: backup check (live feed also triggers it on chat events)
  if (!cfg.botOn) return;
  if (cfg.detectMode === 'live') { await liveMode(cfg); work(); }
  else if (cfg.detectMode === 'relay') { relayLoop(); work(); }
  else loop();
}

chrome.alarms.create('fba-bot', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'fba-bot') heartbeat(); });
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'sync') return;
  if (c.botOn) {
    if (c.botOn.newValue) { await setLocal({ botStartedAt: Date.now(), botBaseline: false, botStack: [] }); await setStatus('stack', '0 waiting'); await log('Bot started'); heartbeat(); }
    else { await log('Bot stopped'); liveStop(); }
    updateBadge();
  }
  if (c.detectMode || c.watchUrl) { await liveStop(); heartbeat(); }
  else if (c.mmsOn && c.mmsOn.newValue) heartbeat();
});
chrome.runtime.onStartup.addListener(async () => {
  // every Chrome start: the bot is off until you press Start
  const { botOn } = await getBot();
  if (botOn) { await chrome.storage.sync.set({ botOn: false }); await log('Chrome started: bot is off (press Start)'); }
  updateBadge(); heartbeat();
});
updateBadge();
(async () => {
  // 1.20.0: searching moved to the relay. Switch saved settings over once; the choice stays free after that.
  const { relaySearchSet } = await chrome.storage.sync.get({ relaySearchSet: false });
  if (!relaySearchSet) await chrome.storage.sync.set({ relaySearchSet: true, detectMode: 'relay' });
  heartbeat();
})();
