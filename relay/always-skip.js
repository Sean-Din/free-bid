// Projects the relay never sends to B2, whatever the filter settings in the B2 popup are.
// It looks for the kind of project, not single words: "food delivery app", "physical products store"
// and "local SEO" are normal online work and stay in.

const MIN_FIXED = 100;                      // fixed price: highest budget, in the project's own currency
const CURRENCIES = ['INR'];
const WRITING = 'Writing & Content';        // Freelancer's skill categories
const TRADES = 'Trades & Services';
const SHARE = 0.5;                          // half of the skills

// checked in the title, description and skills
const TEXT = [
  ['dating', /\b(online |adult )?dating\b(?! (back|from)\b)|\bmatchmaking (site|app|service|agency)\b/i],
  ['illegal', /\billegal(ly)?\b/i],
  ['delivery job', /\b(delivery (driver|person|boy|girl|rider|man|guy|partner|job)s?|couriers? (needed|wanted|required|job)|parcel delivery|deliver (the |a |my |some )?(packages?|parcels?|flyers?|leaflets?|documents? to))\b/i],
  ['on-site', /\bon[- ]?site\b(?![- ](seo|optimi[sz]ation|search|chat|content|payments?))|\bin[- ]person\b(?! (events?|classes)\b)|\bface[- ]to[- ]face\b/i],
  ['physical work', /\b(physically (present|visit|go|inspect|attend)|physical (presence|visits?|verification|inspection|labou?r|work|job|attendance|meetings?)|site (visits?|verification|inspection|survey)|mystery shopp(er|ing))\b/i],
  ['local only', /\b(locals? only|must be (a )?local|local (candidates?|freelancers?|person|people|resident|talent)|must (live|reside|be located|be based) (in|near|within))\b/i]
];
// Work that needs a licensed engineer's or architect's stamp / seal. "Rubber stamp logo", "timestamp" and "PE" in
// another sense (polyethylene, physical education) stay in: "PE" (capitals) counts only next to engineering words.
const STAMP = [
  /\bP\.?E\.?[- ]?(stamp|seal|licen[sc]e|certif|sign|review|approv)/i,
  /\b(licen[sc]ed|registered|chartered|certified) (professional |structural |civil |mechanical |electrical |MEP )*(engineers?|architects?)\b/i,
  /\bprofessional engineers?\b/i,
  /\b(stamp(ed|ing)?|wet[- ]?(stamp|seal|sign)(ed)?|sealed)\b[^.\n]{0,40}\b(drawings?|plans?|engineers?|architects?|calculations?|calcs|reports?|permits?|blueprints?|documents?)\b/i,
  /\b(drawings?|plans?|engineers?|engineering|architects?|calculations?|calcs|permits?|blueprints?)\b[^.\n]{0,40}\b(stamp(s|ed|ing)?|wet[- ]?seal(ed)?)\b/i,
  /\bstamps? (is |are |will be )?(required|needed|necessary|mandatory)\b|\b(requires?|needs?|must have|with) (an? |the |official )?(engineer('s|ing)? )?stamp\b/i
];
const needsStamp = (text) => STAMP.some((rx) => rx.test(text)) ||
  (/(?<![A-Za-z0-9.])(PE|P\.E\.)(?![A-Za-z0-9])/.test(text) && /\b(engineer(s|ing)?|structural|civil|stamp|seal|licen[sc]ed?|permit)\b/i.test(text));
const WRITING_TITLE = /\b(writ(ing|ers?)|copywrit(ing|ers?)|ghostwrit(ing|ers?)|proofread(ing|ers?)|essays?)\b/i;
const TECH = ['Websites, IT & Software', 'Mobile Phones & Computing', 'Artificial Intelligence'];

const share = (jobs, names) => (jobs.length ? jobs.filter((j) => names.includes((j.category || {}).name)).length / jobs.length : 0);

// p: a project as Freelancer's API sends it. Returns the reason to skip it, or ''.
module.exports = function alwaysSkip(p) {
  const jobs = (p.jobs || []).filter(Boolean);
  const code = String((p.currency || {}).code || '').toUpperCase();
  if (CURRENCIES.includes(code)) return `${code} project`;

  const budget = p.budget || {};
  const top = Number(budget.maximum) || Number(budget.minimum) || 0;
  if (p.type !== 'hourly' && top < MIN_FIXED) return `budget ${top || '?'} ${code} (under ${MIN_FIXED})`;

  if (p.local || jobs.some((j) => j.name === 'Local Job')) return 'local job';   // marked by the client
  if (share(jobs, [TRADES]) > SHARE) return 'physical work';
  // mostly writing skills, or a writing word in the title unless it is software ("AI writing tool")
  if (share(jobs, [WRITING]) > SHARE || (WRITING_TITLE.test(p.title || '') && share(jobs, TECH) < SHARE)) return 'writing project';

  const text = [p.title, p.description || p.preview_description].concat(jobs.map((j) => j.name)).filter(Boolean).join('\n');
  if (needsStamp(text)) return 'PE / stamp required';
  const hit = TEXT.find(([, rx]) => rx.test(text));
  return hit ? hit[0] : '';
};
