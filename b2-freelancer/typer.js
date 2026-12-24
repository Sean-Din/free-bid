// B2: "type it out" paste for Freelancer chat boxes.
// Ctrl+Shift+V (or the ⌨ Type button next to a focused chat box) types the clipboard text
// at a human pace, with an occasional typo that is backspaced and corrected.
// It never presses Enter, so nothing is sent until you send it yourself. Esc stops it.
(() => {
  const prev = window.__fbaTyper;
  if (prev && typeof prev.alive === 'function' && prev.alive()) return;
  // Only the newest copy in this tab reacts. After the extension is reloaded, an already-open tab keeps
  // the old copy (it still types fine, with default settings) until the page is refreshed; if a new
  // copy is added, the old one steps aside so the text isn't typed twice.
  const myGen = (window.__fbaTyperGen || 0) + 1;
  window.__fbaTyperGen = myGen;
  const alive = () => window.__fbaTyperGen === myGen;
  window.__fbaTyper = { alive: () => { try { return !!chrome.runtime.id; } catch (_) { return false; } } };
  // remove the button/badge of a copy from before an extension reload
  document.querySelectorAll('#fba-type-btn, #fba-type-badge').forEach((e) => e.remove());

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.random() * (b - a);

  // ---------- which boxes count as a chat box ----------
  function isEditable(el) {
    return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search)?$/i.test(el.type || '')) || el.isContentEditable);
  }
  function isChatBox(el) {
    if (!isEditable(el)) return false;
    if (el.closest('#fba-panel, #fba-alert')) return false;
    if (el.matches('textarea[placeholder*="best candidate" i], #descriptionTextArea')) return false; // the bid proposal box
    const hint = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('data-placeholder'),
      el.closest('[class*="message" i], [class*="chat" i], [class*="Messag" i]') ? 'message' : ''].join(' ');
    return /message|reply|chat|write/i.test(hint) || /^\/messages/.test(location.pathname);
  }

  // ---------- low-level typing that the page sees as real input ----------
  const KEYS = 'qwertyuiop[asdfghjkl;zxcvbnm,./';
  const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
  function neighbour(ch) {
    const lower = ch.toLowerCase();
    for (const row of ROWS) {
      const i = row.indexOf(lower);
      if (i >= 0) {
        const opts = [row[i - 1], row[i + 1]].filter(Boolean);
        const n = opts[Math.floor(Math.random() * opts.length)] || lower;
        return ch === lower ? n : n.toUpperCase();
      }
    }
    return null;
  }

  function keyEvent(el, type, key) {
    const code = key.length === 1 ? (/[a-z]/i.test(key) ? 'Key' + key.toUpperCase() : /\d/.test(key) ? 'Digit' + key : '') : key;
    el.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, composed: true }));
  }

  function insertChar(el, ch) {
    if (ch === '\n') {
      // a line break without sending (Shift+Enter in most chat boxes)
      if (el.isContentEditable) { if (!document.execCommand('insertLineBreak')) document.execCommand('insertParagraph'); }
      else document.execCommand('insertText', false, '\n') || setValue(el, el.value + '\n');
      return;
    }
    keyEvent(el, 'keydown', ch);
    if (!document.execCommand('insertText', false, ch)) setValue(el, (el.value || '') + ch, ch);
    keyEvent(el, 'keyup', ch);
  }

  function backspace(el) {
    keyEvent(el, 'keydown', 'Backspace');
    if (!document.execCommand('delete', false)) {
      if (!el.isContentEditable) setValue(el, (el.value || '').slice(0, -1), null, 'deleteContentBackward');
    }
    keyEvent(el, 'keyup', 'Backspace');
  }

  function setValue(el, v, data = null, inputType = 'insertText') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data, inputType }));
    return true;
  }

  // ---------- human-like typing ----------
  let running = null; // { stop: bool }

  async function typeText(el, text, opts) {
    if (running) running.stop = true;
    const job = { stop: false };
    running = job;
    el.focus();
    const wpm = Math.max(15, Number(opts.wpm) || 150);
    const perChar = 60000 / (wpm * 5); // ms per character on average
    const f = Math.min(1.5, 70 / wpm);  // extra pauses (punctuation, typos, thinking) shrink as the speed goes up
    const typoRate = opts.typos ? 0.035 : 0;
    text = text.replace(/\r\n?/g, '\n');
    showBadge('Typing… (Esc to stop)');
    let i = 0;
    try {
      while (i < text.length) {
        if (job.stop) return false;
        if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus();
        const ch = text[i];

        // occasional typo: a neighbouring key, maybe 1–2 more letters, then backspace and fix
        const nb = /[a-z]/i.test(ch) ? neighbour(ch) : null;
        if (nb && Math.random() < typoRate) {
          insertChar(el, nb);
          let extra = 0;
          const more = Math.random() < 0.4 ? Math.floor(rnd(1, 3)) : 0;
          for (let k = 0; k < more && i + 1 + k < text.length && /[a-z]/i.test(text[i + 1 + k]); k++) {
            await sleep(perChar * rnd(0.6, 1.3));
            insertChar(el, text[i + 1 + k]);
            extra++;
          }
          await sleep(rnd(250, 700) * f);                      // notice the mistake
          for (let k = 0; k <= extra; k++) { backspace(el); await sleep(rnd(60, 140) * f); }
          await sleep(rnd(80, 200) * f);
        }

        insertChar(el, ch);
        i++;

        let pause = perChar * rnd(0.5, 1.4);
        if (ch === ' ') pause *= rnd(1, 1.4);
        if (/[,;:]/.test(ch)) pause += rnd(150, 400) * f;
        if (/[.!?]/.test(ch)) pause += rnd(300, 800) * f;
        if (ch === '\n') pause += rnd(400, 1100) * f;
        if (ch === ' ' && Math.random() < 0.02) pause += rnd(600, 1600) * f; // a short "thinking" pause
        await sleep(pause);
      }
      return true;
    } finally {
      if (running === job) running = null;
      hideBadge(job.stop ? 'Stopped' : 'Done — press Enter to send');
    }
  }

  async function settings() {
    try { return await chrome.storage.sync.get({ typerWpm: 150, typerTypos: true }); } catch (_) { return { typerWpm: 150, typerTypos: true }; }
  }

  // ---------- triggers ----------
  let shiftPaste = false;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && running) { running.stop = true; return; }
    if (!alive()) return;
    // you typing while it types: stop it (our own events are not "trusted")
    if (running && e.isTrusted && e.key.length === 1) running.stop = true;
    shiftPaste = (e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'v' || e.key === 'V');
  }, true);

  // Ctrl+Shift+V fires a paste event carrying the clipboard text (no clipboard permission needed)
  document.addEventListener('paste', async (e) => {
    if (!shiftPaste || !alive()) return;
    shiftPaste = false;
    const el = e.target.closest ? (e.target.isContentEditable ? (e.target.closest('[contenteditable="true"]') || e.target) : e.target) : null;
    if (!isChatBox(el)) return;
    const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
    if (!text) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const s = await settings();
    typeText(el, text, { wpm: s.typerWpm, typos: s.typerTypos });
  }, true);

  // ⌨ Type button next to a focused chat box
  let btn = null, btnFor = null;
  function placeButton() {
    if (!btn || !btnFor || !document.contains(btnFor)) return hideButton();
    const r = btnFor.getBoundingClientRect();
    if (!r.width) return hideButton();
    btn.style.top = Math.max(4, r.top - 30) + 'px';
    btn.style.left = Math.max(4, r.right - btn.offsetWidth) + 'px';
  }
  function hideButton() { if (btn) btn.style.display = 'none'; btnFor = null; }
  function showButton(el) {
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'fba-type-btn';
      btn.type = 'button';
      btn.textContent = '⌨ Type';
      btn.title = 'Type the copied text like a person (Ctrl+Shift+V). Esc stops.';
      btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the chat box focused
      btn.addEventListener('click', async () => {
        const el = btnFor;
        if (!el) return;
        let text = '';
        try { text = await navigator.clipboard.readText(); } catch (err) { showBadge('Allow clipboard access, or use Ctrl+Shift+V'); hideBadge(); return; }
        if (!text) { showBadge('The clipboard is empty'); hideBadge(); return; }
        const s = await settings();
        typeText(el, text, { wpm: s.typerWpm, typos: s.typerTypos });
      });
      document.body.appendChild(btn);
      window.addEventListener('scroll', placeButton, true);
      window.addEventListener('resize', placeButton);
    }
    btnFor = el;
    btn.style.display = '';
    placeButton();
  }
  document.addEventListener('focusin', (e) => { if (alive() && isChatBox(e.target)) showButton(e.target); }, true);
  document.addEventListener('focusout', () => setTimeout(() => {
    const a = document.activeElement;
    if (!running && !(a && isChatBox(a))) hideButton();
  }, 200), true);

  // ---------- small status badge ----------
  let badge = null, badgeT = null;
  function showBadge(text) {
    if (!badge) { badge = document.createElement('div'); badge.id = 'fba-type-badge'; document.body.appendChild(badge); }
    clearTimeout(badgeT);
    badge.textContent = text;
    badge.style.display = '';
    if (btnFor) {
      const r = btnFor.getBoundingClientRect();
      badge.style.top = Math.max(4, r.top - 30) + 'px';
      badge.style.left = Math.max(4, r.left) + 'px';
    }
  }
  function hideBadge(finalText) {
    if (finalText) showBadge(finalText);
    clearTimeout(badgeT);
    badgeT = setTimeout(() => { if (badge) badge.style.display = 'none'; }, finalText ? 2500 : 2000);
  }
})();
