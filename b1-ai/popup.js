document.getElementById('ver').textContent = 'v' + chrome.runtime.getManifest().version;
const { SITES, loadSite, saveSite } = BidSites;

// "1.2.3.4:8787/TOKEN" or "https://host/TOKEN"  ->  { relayUrl, relayToken }
function parseCode(code) {
  code = code.trim();
  if (!code) return { relayUrl: '', relayToken: '' };
  const m = code.match(/^(https?:\/\/)?([^/\s]+)\/([A-Za-z0-9_-]{8,})\/?$/);
  if (!m) return null;
  return { relayUrl: (m[1] || 'http://') + m[2], relayToken: m[3] };
}
const toCode = (s) => (s.relayUrl && s.relayToken ? `${s.relayUrl.replace(/^http:\/\//, '')}/${s.relayToken}` : '');

const tabs = {}, forms = {};
function show(id) {
  Object.keys(SITES).forEach((k) => { forms[k].hidden = k !== id; tabs[k].setAttribute('aria-selected', String(k === id)); });
}

async function build(id) {
  const site = SITES[id];
  const tab = tabs[id] = document.createElement('button');
  tab.dataset.site = id;
  tab.setAttribute('role', 'tab');
  tab.onclick = () => show(id);
  document.getElementById('tabs').appendChild(tab);

  const form = forms[id] = document.createElement('div');
  form.dataset.site = id;
  form.appendChild(document.getElementById('form').content.cloneNode(true));
  form.querySelectorAll('.site').forEach((e) => { e.textContent = site.name; });
  document.getElementById('forms').appendChild(form);

  const f = (name) => form.querySelector(`[data-f="${name}"]`);
  const msg = form.querySelector('.msg');
  const say = (t, color = '#6fcf97') => { msg.style.color = color; msg.textContent = t; };
  const label = (on) => { tab.textContent = site.name + (on ? ' · on' : ' · off'); };

  form.querySelector('.current').onclick = async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (site.chatRx.test(t?.url || '')) f('chatUrl').value = t.url.split(/[?#]/)[0];
    else say(`Current tab is not a ${site.name} chat.`, '#eb5757');
  };

  form.querySelector('.save').onclick = async () => {
    const relay = parseCode(f('code').value);
    if (!relay) return say('That pairing code looks wrong. It should look like 1.2.3.4:8787/abc123…', '#eb5757');
    const chatUrl = f('chatUrl').value.trim();
    if (chatUrl && !site.chatRx.test(chatUrl)) return say(`The BID chat link is not a ${site.name} chat.`, '#eb5757');
    await saveSite(id, {
      ...relay,
      on: f('on').checked,
      chatUrl,
      chatName: f('chatName').value.trim() || 'BID',
      promptTemplate: f('promptTemplate').value || '{project}',
      timeoutSec: Math.max(30, Number(f('timeoutSec').value) || 240),
      focusTab: f('focusTab').checked
    });
    label(f('on').checked);
    say('Saved ✓');
  };

  form.querySelector('.test').onclick = async () => {
    say('Testing…', '#9aa0aa');
    const r = await chrome.runtime.sendMessage({ type: 'RELAY_STATUS', site: id });
    const t = r?.text || 'No answer';
    say(t, t.startsWith('✗') ? '#eb5757' : '#6fcf97');
  };

  const s = await loadSite(id);
  f('code').value = toCode(s);
  ['chatUrl', 'chatName', 'promptTemplate', 'timeoutSec'].forEach((k) => { f(k).value = s[k]; });
  ['on', 'focusTab'].forEach((k) => { f(k).checked = s[k]; });
  label(s.on);
  return s.on;
}

(async () => {
  const on = await Promise.all(Object.keys(SITES).map(build));
  show(Object.keys(SITES)[Math.max(0, on.indexOf(true))]);   // open on the site in use
})();
