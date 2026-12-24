// B2 project filters, shared by bot.js (background), content.js (project page) and popup.js.
//   - allowed client countries (only these get a bid)
//   - skipped currencies (e.g. INR)
//   - skip words (title / description / skills)
(function (root) {
  // ---------------- defaults ----------------
  const DEFAULT_COUNTRIES = [
    '# America', 'United States', 'Canada', 'Mexico',
    '', '# Asia & Oceania', 'Australia', 'New Zealand', 'Hong Kong', 'Taiwan', 'China', 'Singapore',
    'Saudi Arabia', 'United Arab Emirates', 'Cyprus', 'Georgia', 'Qatar', 'Turkey',
    '', '# Africa', 'South Africa', 'Morocco',
    '', '# Europe', 'Albania', 'Austria', 'Belgium', 'Bosnia and Herzegovina', 'Bulgaria', 'Croatia', 'Czechia',
    'Denmark', 'Estonia', 'Finland', 'France', 'Germany', 'Greece', 'Hungary', 'Iceland', 'Ireland',
    'Italy', 'Latvia', 'Liechtenstein', 'Lithuania', 'Luxembourg', 'Malta', 'Moldova', 'Monaco', 'Montenegro',
    'Netherlands', 'North Macedonia', 'Norway', 'Poland', 'Portugal', 'Romania', 'San Marino', 'Serbia',
    'Slovakia', 'Slovenia', 'Spain', 'Sweden', 'Switzerland', 'United Kingdom', 'Vatican City'
  ].join('\n');

  const DEFAULT_CURRENCIES = 'INR';

  // One word or phrase per line. Whole words only; a plural "s" also matches.
  // A line in CAPITALS (e.g. PE, VA) matches only in capitals.
  const DEFAULT_SKIP_WORDS = [
    '# adult', 'adult', 'nsfw', 'porn', 'xxx', 'onlyfans', 'erotic', '18+',
    '# political', 'political', 'politics', 'politician', 'election',
    '# illegal', 'illegal',
    '# dating', 'dating',
    '# stamp / PE', 'stamp', 'stamped', 'PE', 'PE seal', 'PE license', 'PE licensed', 'professional engineer',
    '# local / onsite', 'local only', 'locals only', 'local candidate', 'local freelancer', 'must be local',
    'in person', 'onsite', 'on site',
    '# delivery', 'delivery driver', 'delivery person', 'delivery boy', 'delivery rider', 'parcel delivery', 'deliver packages',
    '# virtual assistant', 'virtual assistant', 'VA', 'personal assistant',
    '# full time job', 'full time job', 'full time position', 'full time role', 'full time employee',
    'full time employment', 'permanent position', '40 hours per week', '40 hours a week',
    '# meetings', 'daily meeting', 'daily call', 'daily standup', 'daily stand up', 'daily zoom',
    'attend meetings', 'regular meetings', 'frequent meetings',
    '# face sharing', 'face reveal', 'show your face', 'show face', 'camera on', 'webcam on', 'on camera', 'face to face',
    '# live coaching', 'live coaching', 'coaching', 'coach', 'tutor', 'tutoring', 'live session', 'live class',
    'one on one session'
  ].join('\n');

  // ---------------- helpers ----------------
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

  // list text -> entries: one per line (tabs and commas also separate); "# …" and "Region:" lines are headings
  function listEntries(text) {
    return String(text || '').split(/[\r\n\t,]+/).map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#') && !s.endsWith(':'));
  }

  // ---------------- countries ----------------
  // Other names Freelancer (or people) use for the same country.
  const ALIASES = {
    'united states': ['usa', 'us', 'united states of america', 'america'],
    'united kingdom': ['uk', 'great britain', 'britain', 'england', 'scotland', 'wales', 'northern ireland'],
    'united arab emirates': ['uae'],
    'czechia': ['czech republic'],
    'turkey': ['turkiye'],
    'north macedonia': ['macedonia', 'macedonia the former yugoslav republic of', 'republic of north macedonia'],
    'moldova': ['republic of moldova', 'moldova republic of'],
    'vatican city': ['holy see', 'vatican', 'holy see vatican city state'],
    'bosnia and herzegovina': ['bosnia'],
    'hong kong': ['hong kong sar', 'hong kong sar china'],
    'taiwan': ['taiwan province of china', 'taiwan roc'],
    'china': ['people s republic of china', 'prc'],
    'south korea': ['korea republic of', 'republic of korea'],
    'russia': ['russian federation']
  };
  Object.keys(ALIASES).forEach((k) => ALIASES[k].forEach((a) => { ALIASES[a] = ALIASES[a] || [k]; }));

  // allowed list text -> Set of normalized names (each entry plus its aliases)
  function allowedSet(text) {
    const set = new Set();
    listEntries(text).forEach((e) => {
      const n = norm(e);
      if (!n) return;
      set.add(n);
      (ALIASES[n] || []).forEach((a) => { set.add(a); (ALIASES[a] || []).forEach((b) => set.add(b)); });
    });
    return set;
  }

  // true / false; null when the country is unknown
  function countryAllowed(country, allowText) {
    const set = allowedSet(allowText);
    if (!set.size) return true;             // empty list = no country filter
    const n = norm(country);
    if (!n) return null;
    return set.has(n);
  }

  // The "About the client" text on a project page: is an allowed country named in it?
  // Returns the matched name, or null. Short aliases (US, UK, UAE) are not searched in page text.
  function allowedCountryInText(text, allowText) {
    const hay = ' ' + norm(text) + ' ';
    for (const n of allowedSet(allowText)) {
      if (n.length >= 4 && hay.includes(' ' + n + ' ')) return n;
    }
    return null;
  }

  // ---------------- currencies ----------------
  function currencySkipped(code, skipText) {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return false;
    return listEntries(skipText).some((x) => x.toUpperCase() === c);
  }

  // ---------------- skip words ----------------
  const escRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function wordRegex(entry) {
    const caps = entry === entry.toUpperCase() && /[A-Z]/.test(entry);   // "PE", "VA": capitals only
    const body = entry.trim().split(/[\s-]+/).map(escRx).join('[\\s\\-]+');  // "on site" also matches "on-site"
    return new RegExp('(?<![A-Za-z0-9])' + body + '(?:s|es)?(?![A-Za-z0-9])', caps ? '' : 'i');
  }

  // returns the first skip word found in the text, or null
  function skipWordHit(text, wordsText) {
    const t = String(text || '');
    if (!t) return null;
    for (const e of listEntries(wordsText)) {
      try { if (wordRegex(e).test(t)) return e; } catch (_) {}
    }
    return null;
  }

  const api = {
    DEFAULT_COUNTRIES, DEFAULT_CURRENCIES, DEFAULT_SKIP_WORDS,
    listEntries, countryAllowed, allowedCountryInText, currencySkipped, skipWordHit, norm
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FBAFilters = api;
})(typeof self !== 'undefined' ? self : this);
