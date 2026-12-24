// B1 content script on chatgpt.com: low-level primitives used by background.js.
// Same messages as content-claude.js (plus DONE), with ChatGPT's page selectors.
// Selectors have fallbacks because chatgpt.com changes its markup from time to time.
(() => {
  if (window.__bidAssistantB1) return;
  window.__bidAssistantB1 = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => !!el && el.getClientRects().length > 0;

  function findInput() {
    return (
      document.querySelector('#prompt-textarea[contenteditable="true"]') ||
      document.querySelector('div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('form [contenteditable="true"]') ||
      document.querySelector('textarea#prompt-textarea') ||
      document.querySelector('div[contenteditable="true"]') ||
      document.querySelector('form textarea')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('button[data-testid="send-button"]') ||
      document.querySelector('#composer-submit-button') ||
      document.querySelector('button[aria-label="Send prompt" i]') ||
      document.querySelector('button[aria-label*="Send" i]')
    );
  }

  // Only the real "stop the answer" button counts — not voice / dictation buttons.
  const STOP_RX = /^stop( streaming| generating| response| answering)?$/i;
  // Each signal separately, so a timeout can report which one kept B1 waiting.
  function streamingSignals() {
    const stopLabels = Array.from(document.querySelectorAll('button[aria-label]'))
      .filter((b) => STOP_RX.test(b.getAttribute('aria-label').trim()) && visible(b))
      .map((b) => b.getAttribute('aria-label').trim());
    // new layout (2026): each turn has data-talvt-turn-state, "complete" when the answer is done
    const states = Array.from(document.querySelectorAll('[data-talvt-turn-state]')).map((e) => e.getAttribute('data-talvt-turn-state'));
    const lastState = states[states.length - 1] || null;
    return {
      stopButton: visible(document.querySelector('[data-testid="stop-button"]')),
      streamingClass: !!document.querySelector('.result-streaming'),
      turnState: lastState,
      turnBusy: !!lastState && lastState !== 'complete',
      stopLabels
    };
  }
  function isStreaming() {
    const s = streamingSignals();
    return s.stopButton || s.streamingClass || s.turnBusy || s.stopLabels.length > 0;
  }

  // ChatGPT's replies: the 2026 layout first, then older markup, then any rendered reply block.
  const MSG_SELECTORS = [
    '[data-chatgpt-assistant-response]',
    '[data-turn-response="answer"]',
    '[data-markdown-text-style="assistant-message"]'
  ];
  function assistantMessages() {
    for (const sel of MSG_SELECTORS) {
      const found = Array.from(document.querySelectorAll(sel)).filter((e) => !e.parentElement?.closest(sel));
      if (found.length) return found;
    }
    let list = document.querySelectorAll('[data-message-author-role="assistant"]');
    if (!list.length) list = document.querySelectorAll('[data-turn="assistant"]');
    if (!list.length) list = document.querySelectorAll('article[data-testid^="conversation-turn"] .markdown');
    if (!list.length) list = Array.from(document.querySelectorAll('.markdown')).filter((b) => !b.parentElement?.closest('.markdown'));
    return Array.from(list);
  }

  function messageText(el) {
    if (!el) return '';
    // Prefer the rendered markdown blocks, skipping reasoning ("Thought for …") panels.
    const BLOCK = '[data-markdown-text-style="assistant-message"], .markdown';
    const blocks = Array.from(el.querySelectorAll(BLOCK))
      .filter((b) => !b.closest('details, [class*="thinking" i], [class*="reasoning" i], [data-testid*="thinking" i]'))
      .filter((b) => !b.parentElement?.closest(BLOCK));
    const parts = blocks.length ? blocks : [el];
    const text = parts.map(withFences).join('\n\n');
    return (text || '').trim();
  }

  // The code of a code box, without ChatGPT's header (language name, "Copy code", "Edit").
  const HEADER_RX = /^(copy( code)?|copied!?|edit|run|plain ?text|[a-z0-9#+.-]{1,20})$/i;
  function codeOf(pre) {
    const el = pre.tagName === 'CODE' ? pre : (pre.querySelector('code') || pre.querySelector('.cm-content') || null);
    if (el) return el.innerText.replace(/\n+$/, '');
    const lines = pre.innerText.replace(/\n+$/, '').split('\n');
    while (lines.length > 1 && HEADER_RX.test(lines[0].trim())) lines.shift();
    return lines.join('\n');
  }

  // innerText of a block, with each code box wrapped in ``` so B2 can tell where it starts and ends.
  // The full response is still returned unchanged otherwise.
  // Code boxes: <pre> in older layouts; in the 2026 layout a block <code> (or a code component).
  // Inline `code` inside a sentence is not a code box.
  const BOX = 'pre, [data-d-component*="code" i], [class*="code-block" i], code';
  function codeBoxes(block) {
    return Array.from(block.querySelectorAll(BOX))
      .filter((b) => !b.parentElement?.closest(BOX))
      .filter((b) => {
        if (b.tagName !== 'CODE') return true;               // <pre> / code component: always a box
        if (b.innerText.includes('\n')) return true;         // several lines: a box
        return !b.closest('p, li, h1, h2, h3, h4, h5, h6, td, th, a'); // code in a sentence: inline
      });
  }

  function withFences(block) {
    let text = block.innerText || '';
    codeBoxes(block).forEach((pre) => {
      const code = codeOf(pre);
      if (!code.trim()) return;
      const whole = pre.innerText.replace(/\n+$/, '');
      const target = text.includes(whole) ? whole : code;
      const i = text.indexOf(target);
      if (i >= 0) text = text.slice(0, i) + '\n```\n' + code + '\n```\n' + text.slice(i + target.length);
    });
    return text;
  }

  // chatgpt.com lets you chat logged out, so look for the login buttons too.
  const isLoggedOut = () =>
    /^\/(auth|login|logout|signup)/.test(location.pathname) ||
    visible(document.querySelector('[data-testid="login-button"]'));

  function state() {
    const msgs = assistantMessages();
    return {
      loggedOut: isLoggedOut(),
      hasInput: !!findInput(),
      streaming: isStreaming(),
      msgCount: msgs.length,
      lastText: messageText(msgs[msgs.length - 1]),
      debug: {
        newMsgs: document.querySelectorAll('[data-chatgpt-assistant-response]').length,
        roleMsgs: document.querySelectorAll('[data-message-author-role="assistant"]').length,
        turnMsgs: document.querySelectorAll('[data-turn="assistant"]').length,
        markdown: document.querySelectorAll('.markdown').length,
        ...streamingSignals()
      }
    };
  }

  function editorText(el) {
    return (el.value ?? el.innerText ?? '').trim();
  }

  async function insertText(text) {
    const el = findInput();
    if (!el) throw new Error('ChatGPT input box not found.');
    el.focus();

    if (el.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }

    // clear anything already typed
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);

    // 1) synthetic paste: ProseMirror keeps line breaks properly
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (_) {}
    await sleep(400);
    const btn = findSendButton();
    if (editorText(el) || (btn && !btn.disabled)) return; // text or a pasted-text attachment is in

    // 2) fallback: insertText line by line
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (line) document.execCommand('insertText', false, line);
      if (i < lines.length - 1) document.execCommand('insertParagraph', false, null);
    });
    await sleep(200);
    if (!editorText(el)) throw new Error('Could not type into the ChatGPT input box.');
  }

  async function send(text) {
    await insertText(text);
    for (let i = 0; i < 20; i++) {
      const btn = findSendButton();
      if (btn && !btn.disabled) { btn.click(); return; }
      await sleep(250);
    }
    // fallback: press Enter in the editor
    const el = findInput();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }

  const chatHref = (id) => `${location.origin}/c/${id}`;

  async function findChatLink(name) {
    const want = name.trim().toLowerCase();
    // 1) sidebar link (only present when the sidebar is open)
    const links = Array.from(document.querySelectorAll('a[href*="/c/"]'));
    const label = (a) => a.innerText.trim().toLowerCase();
    const link = links.find((a) => label(a) === want) ||
                 links.find((a) => label(a).startsWith(want + ' ') || label(a).startsWith(want + '\n'));
    if (link) return link.href.split(/[?#]/)[0];
    // 2) ChatGPT's own chat list (works with the sidebar collapsed or on a small window)
    try {
      const session = await (await fetch('/api/auth/session', { credentials: 'include' })).json();
      const headers = session?.accessToken ? { Authorization: 'Bearer ' + session.accessToken } : {};
      for (let offset = 0; offset < 500; offset += 100) {
        const res = await fetch(`/backend-api/conversations?offset=${offset}&limit=100&order=updated`, { credentials: 'include', headers });
        if (!res.ok) break;
        const data = await res.json();
        const list = Array.isArray(data) ? data : (data.items || []);
        const named = list.filter((c) => (c.title || '').trim().toLowerCase() === want);
        const hit = named.find((c) => c.is_starred || c.pinned_time) || named[0];
        if (hit?.id) return chatHref(hit.id);
        if (list.length < 100) break;
      }
    } catch (_) {}
    return null;
  }

  // Small badge so you can see B1 is active on chatgpt.com (click to hide it).
  function badge(text, color) {
    let b = document.getElementById('fba-b1-badge');
    if (!b) {
      b = document.createElement('div');
      b.id = 'fba-b1-badge';
      b.title = 'Bid Assistant B1 is active (click to hide)';
      b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:8px;z-index:2147483000;padding:3px 10px;border-radius:999px;font:600 11px system-ui,sans-serif;color:#fff;cursor:pointer;opacity:.85;box-shadow:0 1px 4px rgba(0,0,0,.3)';
      b.onclick = () => b.remove();
      document.body.appendChild(b);
    }
    b.textContent = text;
    b.style.background = color;
  }
  const ready = () => badge('B1 ready', '#2e7d4f');
  BidSites.loadSite('chatgpt').then((s) => { if (s.on && !isLoggedOut()) ready(); }).catch(() => {});

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'PING': sendResponse({ ok: true, url: location.href }); return;
      case 'STATE': sendResponse(state()); return;
      case 'DONE': if (document.getElementById('fba-b1-badge')) ready(); sendResponse({ ok: true }); return;
      case 'FIND_CHAT_LINK':
        if (isLoggedOut()) { sendResponse({ loggedOut: true }); return; }
        findChatLink(msg.name || 'BID').then((href) => sendResponse({ href }), () => sendResponse({ href: null }));
        return true; // async
      case 'SEND':
        badge('B1: writing bid…', '#10a37f');
        setTimeout(() => document.getElementById('fba-b1-badge') && ready(), 120000);
        send(msg.text).then(() => sendResponse({ ok: true }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // async
    }
  });
})();
