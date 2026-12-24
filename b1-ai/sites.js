// What differs between Claude and ChatGPT, and the settings of each.
// Used by background.js, popup.js and both content scripts.
// Each site has its own on/off switch, pairing code and chat, so they run separately, also side by side.
(function (root) {
  const cut = (u) => (u || '').split(/[?#]/)[0].replace(/\/$/, '');

  const SITES = {
    claude: {
      name: 'Claude', host: 'claude.ai', newUrl: 'https://claude.ai/new',
      urls: ['https://claude.ai/*'],
      script: 'content-claude.js',
      chatRx: /^https:\/\/claude\.ai\/chat\/[\w-]+/,
      sameChat: cut,
      titleIs: (parts, name) => parts[0] === name,          // "BID - Claude", "BID"
      countReplies: true                                    // one more reply on the page = a new reply
    },
    chatgpt: {
      name: 'ChatGPT', host: 'chatgpt.com', newUrl: 'https://chatgpt.com/',
      urls: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
      script: 'content-chatgpt.js',
      chatRx: /^https:\/\/(chatgpt\.com|chat\.openai\.com)\/(.*\/)?c\/[\w-]+/,
      // The same chat can be at chatgpt.com/c/<id>, chat.openai.com/c/<id> or in a project (chatgpt.com/g/g-p-…/c/<id>).
      sameChat: (u) => { const m = cut(u).match(/\/c\/([\w-]+)$/); return m ? 'c/' + m[1] : cut(u); },
      titleIs: (parts, name) => parts.includes(name),       // "BID", "ChatGPT - BID"
      countReplies: false,       // ChatGPT keeps only some of a long chat on the page: the number is not reliable
      reloadFirst: true,         // it can show a reply late, which would return the previous project's bid
      reloadIfSilentMs: 60000,   // nothing new for this long: a reload shows the reply
      stuckAfter: 8              // its "still writing" signal can stick: unchanged for 8 s = done
    }
  };

  const DEFAULTS = {
    on: false,
    chatUrl: '',                 // the pinned BID chat; empty = found by name
    chatName: 'BID',
    promptTemplate: '{project}',
    focusTab: false,
    timeoutSec: 240,
    relayUrl: '',                // from the pairing code
    relayToken: ''
  };
  const defaultsOf = (id) => ({ ...DEFAULTS, on: id === 'claude' });

  // Up to 1.3.x the Claude settings were saved one by one, not per site.
  async function loadSite(id) {
    const all = await chrome.storage.sync.get(null);
    if (all[id]) return { ...defaultsOf(id), ...all[id] };
    const old = {};
    if (id === 'claude') Object.keys(DEFAULTS).forEach((k) => { if (k !== 'on' && all[k] !== undefined) old[k] = all[k]; });
    return { ...defaultsOf(id), ...old };
  }
  async function saveSite(id, change) {
    await chrome.storage.sync.set({ [id]: { ...(await loadSite(id)), ...change } });
  }

  root.BidSites = { SITES, loadSite, saveSite };
})(typeof self !== 'undefined' ? self : this);
