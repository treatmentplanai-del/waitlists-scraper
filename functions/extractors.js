const cheerio = require('cheerio');
const { firstNumber } = require('./scraper');

function notYetMapped(source) {
  return () => {
    throw new Error(`NOT_MAPPED: "${source.id}" (${source.url}) has no selector yet.`);
  };
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Fetch a JSON endpoint directly (no browser, no page load). */
async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

/** Marks an extractor as "calls its own data URL" so the runner skips loading the page. */
function direct(fn) {
  fn.direct = true;
  return fn;
}

/** Reject obviously bad readings (the WRHN site once showed a 22h glitch value). */
const sane = (n) => Number.isFinite(n) && n >= 0 && n <= 24 * 60;

function pageText($) {
  return $('body').text().replace(/\s+/g, ' ');
}
function hospitalFor(source, keyword) {
  return source.hospitals.find((h) => h.toLowerCase().includes(keyword));
}

const EXTRACTORS = {
  // Halton's numbers are in the plain page HTML, so fetch it directly (no browser).
  // Page text: "georgetown05 Hour(s) and 48 Minute(s)milton02 Hour(s) and 33 Minute(s)..."
  'halton-healthcare': direct(async (_$, source) => {
    const res = await fetch(source.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${source.url}`);
    const $ = cheerio.load(await res.text());
    const text = pageText($);
    const rows = [];
    for (const key of ['georgetown', 'milton', 'oakville']) {
      const m = text.match(new RegExp(key + '\\s*(\\d+)\\s*Hour\\(s\\)\\s*and\\s*(\\d+)\\s*Minute\\(s\\)', 'i'));
      const hospital = hospitalFor(source, key);
      if (!m || !hospital) continue;
      const mins = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
      if (sane(mins)) rows.push({ hospital, waitMinutes: mins, raw: m[0] });
    }
    return rows.length ? rows : null;
  }),

  // Page text: "University Hospital ... Current wait time: 6 Hours", "Victoria Hospital ... 7.75 Hours"
  'lhsc-adult': ($, source) => {
    const text = pageText($);
    const rows = [];
    for (const key of ['university', 'victoria']) {
      const tail = '\\s*Current wait time:\\s*([\\d.]+)\\s*(Hours?|Minutes?)';
      // Strict first: the name must sit right before its own "Current wait time".
      const m =
        text.match(new RegExp(key + '\\s+Hospital\\s+Emergency Department' + tail, 'i')) ||
        text.match(new RegExp(key + '\\s+Hospital[\\s\\S]{0,15}?' + tail.trimStart(), 'i'));
      const hospital = hospitalFor(source, key);
      if (!m || !hospital) continue;
      const n = parseFloat(m[1]);
      const mins = Math.round(/^h/i.test(m[2]) ? n * 60 : n);
      if (sane(mins)) rows.push({ hospital, waitMinutes: mins, raw: m[0].slice(-40) });
    }
    return rows.length ? rows : null;
  },

  // Two small JSON files the WRHN site itself reads: {"arrival-to-md": "302", ...} (minutes)
  wrhn: direct(async (_$, source) => {
    const base = 'https://www.wrhn.ca/wp-content/themes/wrhn-v2-theme/assets/data/';
    const files = { midtown: 'current-emergency-waits-midtown.json', queen: 'current-emergency-waits-queens.json' };
    const rows = [];
    for (const [key, file] of Object.entries(files)) {
      const hospital = hospitalFor(source, key);
      if (!hospital) continue;
      const j = await getJson(base + file);
      const mins = parseInt(j['arrival-to-md'], 10);
      if (sane(mins)) rows.push({ hospital, waitMinutes: mins, raw: `arrival-to-md ${j['arrival-to-md']} (${j['date-created']})` });
    }
    return rows.length ? rows : null;
  }),

  // Windsor Regional + Erie Shores share one JSON: {"wro":{"mean":156},"wrm":{"mean":138},"esh":{"mean":89}}
  'windsor-regional': direct(async (_$, source) => {
    const j = await getJson('https://www.transformsso.ca/ED_Wait_Time/data/metrics.json');
    const map = { wrm: 'metropolitan', wro: 'ouellette' };
    const rows = [];
    for (const [code, key] of Object.entries(map)) {
      const hospital = hospitalFor(source, key);
      const mins = j[code] && Number(j[code].mean);
      if (hospital && sane(mins)) rows.push({ hospital, waitMinutes: Math.round(mins), raw: `${code} mean ${mins} (${j.timestamp})` });
    }
    return rows.length ? rows : null;
  }),

  'erie-shores': direct(async (_$, source) => {
    const j = await getJson('https://www.transformsso.ca/ED_Wait_Time/data/metrics.json');
    const mins = j.esh && Number(j.esh.mean);
    if (!sane(mins)) return null;
    return [{ hospital: source.hospitals[0], waitMinutes: Math.round(mins), raw: `esh mean ${mins} (${j.timestamp})` }];
  }),
};

function withExtractors(sources) {
  return sources.map((source) => ({
    ...source,
    extract: EXTRACTORS[source.id] || notYetMapped(source),
  }));
}

module.exports = { EXTRACTORS, withExtractors, firstNumber };
