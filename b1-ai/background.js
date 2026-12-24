// B1 background: receives project details from B2 (directly, or through the relay server),
// drives the BID chat on claude.ai or chatgpt.com via the content script, returns the reply.
importScripts('sites.js');

const { SITES, loadSite, saveSite } = BidSites;
const B2_ID = 'dnhclafledhggcfaalfkfeaefpnjgkne';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One worker per site: its own queue and its own connection to the relay.
const workers = Object.entries(SITES).map(([id, site]) => ({
  site: { id, ...site }, queue: Promise.resolve(), looping: false, relayError: ''
}));

// one bid at a time per site
function enqueue(w, text, status) {
  const result = w.queue.then(() => generate(w.site, text, status));
  w.queue = result.catch(() => {});
  return result;
}

// ---------- direct mode: B2 is in this same Chrome ----------

// Accept B2 by its fixed ID, or by name (its ID can differ, e.g. when loaded from another copy).
async function isB2(id) {
  if (id === B2_ID) return true;
  try { return (await chrome.management.get(id)).name.startsWith('Bid Assistant B2'); } catch (_) { return false; }
}

// Claude when it is on, else ChatGPT.
async function directWorker() {
  for (const w of workers) if ((await loadSite(w.site.id)).on) return w;
  throw new Error('Claude and ChatGPT are both turned off in the B1 popup. Turn one on.');
}

chrome.runtime.onConnectExternal.addListener(async (port) => {
  const queued = [];
  const early = (m) => queued.push(m);
  port.onMessage.addListener(early);       // don't lose messages sent while we verify the sender
  if (!(await isB2(port.sender?.id))) { port.disconnect(); return; }
  port.onMessage.removeListener(early);
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  const post = (m) => { if (alive) { try { port.postMessage(m); } catch (_) {} } };

  const handle = async (msg) => {
    if (msg?.type !== 'DIAG' && msg?.type !== 'GENERATE') return; // PINGs just keep the worker alive
    try {
      const w = await directWorker();
      if (msg.type === 'DIAG') post({ type: 'DIAG', ...(await diagnose(w.site)) });
      else post({ type: 'RESULT', bid: await enqueue(w, msg.text, (s) => post({ type: 'STATUS', text: s })) });
    } catch (e) {
      post({ type: 'ERROR', error: String(e?.message || e) });
    }
  };
  port.onMessage.addListener(handle);
  queued.forEach(handle);
});

// ---------- tab handling ----------

function waitForTabComplete(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') done(); }).catch(done);
  });
}

// A frozen / throttled background tab may never answer: give up after a few seconds
// (callers retry), so B1's own timeout still works.
async function ask(tabId, msg, ms = msg?.type === 'SEND' || msg?.type === 'FIND_CHAT_LINK' ? 30000 : 5000) {
  let t;
  const timeout = new Promise((_, reject) => { t = setTimeout(() => reject(new Error('The chat tab did not answer.')), ms); });
  try { return await Promise.race([chrome.tabs.sendMessage(tabId, msg), timeout]); }
  finally { clearTimeout(t); }
}

// Chrome's Memory Saver unloads background tabs; reload such a tab before using it.
async function wakeTab(tab) {
  const t = await chrome.tabs.get(tab.id);
  if (t.discarded || t.frozen) {
    await chrome.tabs.reload(t.id);
    await sleep(500);
    await waitForTabComplete(t.id);
  }
  return chrome.tabs.get(tab.id);
}

async function ensureContentScript(site, tabId) {
  for (let i = 0; i < 10; i++) {
    try { const r = await ask(tabId, { type: 'PING' }); if (r?.ok) return; } catch (_) {}
    if (i === 3) {
      try { await chrome.scripting.executeScript({ target: { tabId }, files: ['sites.js', site.script] }); } catch (_) {}
    }
    await sleep(500);
  }
  throw new Error(`Could not talk to the ${site.host} page. Reload the ${site.name} tab and try again.`);
}

async function getBidTab(site, settings, status) {
  const tabs = await chrome.tabs.query({ url: site.urls });
  const target = site.sameChat(settings.chatUrl);

  // 1) explicit chat URL from settings
  if (target) {
    let tab = tabs.find((t) => site.sameChat(t.url) === target);
    if (!tab) {
      status('Opening BID chat…');
      tab = await chrome.tabs.create({ url: settings.chatUrl, active: false });
    }
    await waitForTabComplete(tab.id);
    return wakeTab(tab);
  }

  // 2) an open tab whose title is the chat name
  const name = (settings.chatName || 'BID').trim().toLowerCase();
  let tab = tabs.find((t) => site.titleIs((t.title || '').trim().toLowerCase().split(/\s+[-|–]\s+/), name));
  if (tab) return wakeTab(tab);

  // 3) open the site and look for the chat named BID
  tab = tabs[0];
  if (!tab) {
    status(`Opening ${site.host}…`);
    tab = await chrome.tabs.create({ url: site.newUrl, active: false });
  }
  await waitForTabComplete(tab.id);
  tab = await wakeTab(tab);
  await ensureContentScript(site, tab.id);
  let href = null;
  for (let i = 0; i < 10 && !href; i++) {
    let r = null;
    try { r = await ask(tab.id, { type: 'FIND_CHAT_LINK', name: settings.chatName || 'BID' }); } catch (_) {}
    if (r?.loggedOut) throw new Error(`You are not logged in to ${site.host} in this Chrome. Log in, then try again.`);
    href = r?.href;
    if (!href) await sleep(700);
  }
  if (!href) {
    throw new Error(`Could not find a chat named "${settings.chatName || 'BID'}" in the ${site.name} sidebar. Set the BID chat link in the B1 popup.`);
  }
  // remember it for next time
  await saveSite(site.id, { chatUrl: href });
  status('Opening BID chat…');
  await chrome.tabs.update(tab.id, { url: href });
  await sleep(500);
  await waitForTabComplete(tab.id);
  return tab;
}

// Reload the chat tab and wait until its messages are on the page again.
async function reloadTab(site, tabId) {
  await chrome.tabs.reload(tabId);
  await sleep(1000);
  await waitForTabComplete(tabId);
  await ensureContentScript(site, tabId);
  for (let i = 0; i < 20; i++) {           // the conversation loads after the page itself
    try { const st = await ask(tabId, { type: 'STATE' }); if (st?.hasInput && st.msgCount > 0) break; } catch (_) {}
    await sleep(500);
  }
  await sleep(1500);                        // let the last messages finish rendering
}

// ---------- main flow ----------

async function generate(site, projectText, status) {
  if (!projectText || !projectText.trim()) throw new Error('No project details received.');
  if (!(await hasOpenWindow())) throw new Error('Chrome with B1 has no open window. Open Chrome on that computer.');
  const settings = await loadSite(site.id);

  const tab = await getBidTab(site, settings, status);
  if (settings.focusTab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  if (site.reloadFirst) {
    // fresh page first: after a reload every finished reply is on the page
    status('Reloading the BID chat…');
    await reloadTab(site, tab.id);
  } else await ensureContentScript(site, tab.id);

  status(`Waiting for ${site.name} input box…`);
  let st = null;
  for (let i = 0; i < 60; i++) {
    try { st = await ask(tab.id, { type: 'STATE' }); } catch (_) { st = null; }
    if (st?.hasInput && !st.streaming) break;
    await sleep(500);
  }
  if (!st?.hasInput) {
    if (st?.loggedOut) throw new Error(`You are not logged in to ${site.host} in this Chrome. Log in, then try again.`);
    throw new Error(`${site.name} input box not found. Open the BID chat on ${site.host} once, then try again.`);
  }
  if (st.streaming) throw new Error(`${site.name} is still answering in the BID chat. Try again when it is done.`);

  const before = st;
  const prompt = (settings.promptTemplate || '{project}').includes('{project}')
    ? settings.promptTemplate.replace('{project}', () => projectText)   // a function: "$" signs in the project stay as they are
    : `${settings.promptTemplate}\n\n${projectText}`;

  status(`Sending project to ${site.name}…`);
  const sent = await ask(tab.id, { type: 'SEND', text: prompt });
  if (!sent?.ok) throw new Error(sent?.error || `Failed to send the message to ${site.name}.`);

  status(`${site.name} is writing the bid…`);
  try {
    return await waitForReply(site, tab, settings, before);
  } finally {
    ask(tab.id, { type: 'DONE' }).catch(() => {}); // badge on the page back to "B1 ready"
  }
}

async function waitForReply(site, tab, settings, before) {
  const deadline = Date.now() + (Number(settings.timeoutSec) || 240) * 1000;
  let lastText = null;
  let stableCount = 0;
  let s = null;
  const startedAt = Date.now();
  let reloaded = false;
  while (Date.now() < deadline) {
    await sleep(1000);
    try { s = await ask(tab.id, { type: 'STATE' }); } catch (_) { continue; } // page may be re-rendering
    // a new reply = the last reply's text changed, or (where that is reliable) there is one more reply
    const started = (!!s.lastText && s.lastText !== before.lastText) || (site.countReplies && s.msgCount > before.msgCount);
    // nothing new for a while: the page may not be updating itself; a reload shows the reply
    if (!started && !reloaded && site.reloadIfSilentMs && Date.now() - startedAt > site.reloadIfSilentMs) {
      reloaded = true;
      try { await reloadTab(site, tab.id); } catch (_) {}
      continue;
    }
    if (!started || !s.lastText || (s.streaming && !site.stuckAfter)) { stableCount = 0; lastText = s.lastText; continue; }
    if (s.lastText === lastText) stableCount++; else stableCount = 0;
    lastText = s.lastText;
    if (!s.streaming && stableCount >= 2) return s.lastText.trim();
    if (site.stuckAfter && stableCount >= site.stuckAfter) return s.lastText.trim();
  }
  if (lastText && lastText !== before.lastText) return lastText.trim();
  if (!s?.debug) throw new Error(`Timed out waiting for ${site.name}'s reply.`);
  const d = s.debug;
  throw new Error(`Timed out waiting for ${site.name}'s reply. B1 saw: ` +
    `replies ${s?.msgCount ?? '?'} (before ${before.msgCount}; new ${d.newMsgs}, role ${d.roleMsgs}, turn ${d.turnMsgs}, markdown ${d.markdown}, state ${d.turnState}), ` +
    `reply text ${s?.lastText ? s.lastText.length + ' chars' : 'empty'}, still-writing signals: ` +
    ([d.stopButton && 'stop button', d.streamingClass && 'streaming class', ...(d.stopLabels || [])].filter(Boolean).join(', ') || 'none'));
}

// ---------- setup check (B2 popup "Check setup") ----------

async function diagnose(site) {
  const lines = [];
  const settings = await loadSite(site.id);
  lines.push(`✓ B1 is installed and reachable, using ${site.name}`);
  lines.push(settings.chatUrl ? `✓ BID chat URL set: ${settings.chatUrl}` : `• No BID chat URL set — B1 will look for a chat named "${settings.chatName}"`);
  const tabs = await chrome.tabs.query({ url: site.urls });
  if (!tabs.length) {
    lines.push(`• No ${site.host} tab open — B1 will open one when you click Write bid`);
    return { ok: true, lines };
  }
  let tab = tabs.find((t) => site.sameChat(t.url) === site.sameChat(settings.chatUrl)) || tabs[0];
  try {
    tab = await wakeTab(tab);
    await ensureContentScript(site, tab.id);
    const st = await ask(tab.id, { type: 'STATE' });
    if (st.loggedOut) { lines.push(`✗ Not logged in to ${site.host} in this Chrome`); return { ok: false, lines }; }
    lines.push(`✓ ${site.host} tab reachable (${tab.title || tab.url})`);
    if (!settings.chatUrl) {
      const r = await ask(tab.id, { type: 'FIND_CHAT_LINK', name: settings.chatName || 'BID' });
      lines.push(r?.href ? `✓ Found "${settings.chatName}" chat: ${r.href}` : `✗ No chat named "${settings.chatName}" in this ${site.name} account — set the BID chat link in the B1 popup`);
      if (r?.href) await saveSite(site.id, { chatUrl: r.href });
      return { ok: !!r?.href, lines };
    }
    return { ok: true, lines };
  } catch (e) {
    lines.push('✗ ' + (e?.message || e));
    return { ok: false, lines };
  }
}

// ---------- remote mode: take jobs from the relay server ----------
// B2 (on another PC) posts jobs to the relay; we long-poll /api/next, run them, post the result.

const usesRelay = (s) => s.on && s.relayUrl && s.relayToken;

function relayFetch(settings, path, opts = {}) {
  return fetch(settings.relayUrl.trim().replace(/\/+$/, '') + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + settings.relayToken.trim(), 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
}

// Chrome may keep running in the background with no window open: then B1 takes no jobs
// (opening the chat tab would make Chrome open a new window by itself).
async function hasOpenWindow() {
  try { return (await chrome.windows.getAll({ windowTypes: ['normal'] })).length > 0; } catch (_) { return true; }
}

async function relayLoop(w) {
  if (w.looping) return;
  w.looping = true;
  try {
    while (true) {
      const settings = await loadSite(w.site.id);
      if (!usesRelay(settings)) break;
      if (!(await hasOpenWindow())) break; // restarted by the alarm once a window is open again
      let res;
      try {
        res = await relayFetch(settings, '/api/next');
      } catch (e) {
        w.relayError = 'Cannot reach relay: ' + (e?.message || e);
        await sleep(5000);
        continue;
      }
      if (res.status === 401) { w.relayError = 'Relay says the token is wrong'; await sleep(15000); continue; }
      if (res.status === 204) { w.relayError = ''; continue; }
      if (!res.ok) { w.relayError = 'Relay error ' + res.status; await sleep(5000); continue; }
      w.relayError = '';
      const job = await res.json();
      const post = (kind, body) => relayFetch(settings, `/api/jobs/${job.id}/${kind}`, { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
      try {
        const bid = await enqueue(w, job.text, (st) => post('status', { status: st }));
        await post('result', { bid });
      } catch (e) {
        await post('result', { error: String(e?.message || e) });
      }
    }
  } finally {
    w.looping = false;
  }
}
const relayLoops = () => workers.forEach((w) => relayLoop(w).catch(() => {}));

// Keep B1 awake while it serves the relay: Chrome stops an extension's background after ~30 s
// without activity, and then a new job would wait on the relay until the alarm below wakes B1
// (B2 shows "Preparing…" meanwhile). A small extension call every 20 s counts as activity.
setInterval(async () => {
  for (const w of workers) {
    if (usesRelay(await loadSite(w.site.id))) { chrome.runtime.getPlatformInfo(() => {}); relayLoop(w).catch(() => {}); }
  }
}, 20000);

// The service worker can still be stopped (Chrome restart, crash); the alarm restarts the loops every 30 s.
chrome.alarms.create('relay', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'relay') relayLoops(); });
chrome.runtime.onStartup.addListener(relayLoops);
chrome.runtime.onInstalled.addListener(relayLoops);
chrome.storage.onChanged.addListener((c) => { if (Object.keys(SITES).some((id) => c[id])) relayLoops(); });
relayLoops();

// popup "Test" button
chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (msg?.type !== 'RELAY_STATUS') return;
  (async () => {
    const w = workers.find((x) => x.site.id === msg.site);
    const settings = await loadSite(w.site.id);
    if (!settings.on) return sendResponse({ text: `${w.site.name} is turned off.` });
    if (!settings.relayUrl) return sendResponse({ text: 'No pairing code saved (fine if B2 is in this same Chrome).' });
    try {
      const r = await relayFetch(settings, '/api/health');
      if (r.status === 401) return sendResponse({ text: '✗ The pairing code is wrong (token mismatch).' });
      await r.json();
      sendResponse({ text: w.looping && !w.relayError
        ? '✓ Connected — waiting for bids from B2'
        : '✗ Not connected yet' + (w.relayError ? ': ' + w.relayError : ' — try again in 30 s') });
    } catch (e) {
      sendResponse({ text: '✗ Cannot reach relay: ' + (e?.message || e) });
    }
  })();
  return true;
});
