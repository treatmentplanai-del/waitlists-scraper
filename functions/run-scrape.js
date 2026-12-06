/**
 * Standalone runner for GitHub Actions (or your own PC).
 * Exact extractors run first. Sources they can't read fall back to Gemini
 * (every run, for sources that have produced numbers before).
 */
const { initializeApp, cert, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const { SOURCES } = require('./config/sources');
const { withExtractors, EXTRACTORS } = require('./extractors');
const chromium = require('@sparticuz/chromium');
const { scrapeSource } = require('./scraper');
const { aiExtractMany } = require('./ai-fallback');

// Corrected pages for sources whose old links were 404s.
const URL_OVERRIDES = {
  rvh: 'https://www.rvh.on.ca/areas-of-care/emergency-services/',
  'stevenson-memorial': 'https://smh-predict.oculys.com',
  'brant-chs': 'https://www.bchsys.org/en/care-services/wait-times.aspx',
  'niagara-health': 'https://www.niagarahealth.on.ca/site/waiting-times',
  'health-sciences-north': 'https://hsn-predict.oculys.com/',
  'oak-valley-uxbridge': 'https://www.oakvalleyhealth.ca/emergency-wait-times-at-uxbridge-hospital/',
  'west-parry-sound': 'https://wpshc-predict.oculys.com/',
  'ross-memorial': 'https://rmh-predict.oculys.com',
  'lhsc-childrens': 'https://lhsc.on.ca/emergency-department/childrens-hospital-emergency-department-wait-times',
};

// Backup pages (third-party site ERstat, which republishes hospital-posted waits).
// Only tried when the hospital's own page gave nothing. Delete an entry to turn it off.
const BACKUP_URLS = {
  'bluewater-health': 'https://erstat.ca/hospitals/on/bluewater-health',
  'sault-area': 'https://erstat.ca/hospitals/on/sault-area-hospital',
  rvh: 'https://erstat.ca/hospitals/on/royal-victoria-regional-health-centre',
  'stevenson-memorial': 'https://erstat.ca/hospitals/on/stevenson-memorial-hospital',
  'brant-chs': 'https://erstat.ca/hospitals/on/brantford-general-hospital',
};

function init() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    let creds;
    try {
      creds = JSON.parse(raw);
    } catch (e) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole key file contents into the secret.');
    }
    initializeApp({ credential: cert(creds) });
  } else {
    initializeApp({ credential: applicationDefault() });
  }
  return getFirestore();
}

/** Convert text like "2 hr 7 min", "5.5 hrs", "45 minutes" to minutes (or null). */
function durationToMinutes(str) {
  const h = str.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i);
  const m = str.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
  if (!h && !m) return null;
  return Math.round((h ? parseFloat(h[1]) * 60 : 0) + (m ? parseInt(m[1], 10) : 0));
}

/**
 * Tidy an AI-read row:
 *  - a range like "2 hr 7 min to 3 hr 44 min" always becomes its midpoint
 *  - a value like "7+ hrs" is stored as the number but flagged isMinimum
 */
function normalizeAiRow(row) {
  const evidence = String(row.raw || '').replace(/^AI:\s*/i, '');
  const out = { ...row };
  const parts = evidence.split(/\s+to\s+/i);
  if (parts.length === 2) {
    const a = durationToMinutes(parts[0]);
    const b = durationToMinutes(parts[1]);
    if (a != null && b != null && b >= a) {
      out.waitMinutes = Math.round((a + b) / 2);
      out.raw = `${row.raw} (midpoint)`;
    }
  }
  if (/\d\s*\+/.test(evidence)) out.isMinimum = true;
  return out;
}

// Sources with no known live wait page. Skipped on most runs to save time; re-checked once a day.
const AI_SKIP = ['sickkids', 'ckha'];

/** AI runs on manual runs, and otherwise whenever the minute is inside the window. 60 = every run (every 15 min). */
function aiShouldRun() {
  if (!process.env.GEMINI_API_KEY) return false;
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') return true;
  const windowMin = parseInt(process.env.AI_WINDOW_MINUTES || '60', 10); // use 15 for about once an hour
  return new Date().getUTCMinutes() < windowMin;
}

/** The skipped sources are re-checked on manual runs and once a day (10:00 UTC). */
function recheckSkipped() {
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') return true;
  const d = new Date();
  return d.getUTCHours() === 10 && d.getUTCMinutes() < 15;
}

async function main() {
  const db = init();
  // Clean-up: remove AI readings of 0 minutes from earlier runs (they were page-not-loaded errors).
  const zeroDocs = await db.collection('waitTimes').where('waitMinutes', '==', 0).get();
  const cleanup = db.batch();
  zeroDocs.forEach((d) => {
    if (String(d.data().rawText || '').startsWith('AI:')) cleanup.delete(d.ref);
  });
  await cleanup.commit();

  const sources = withExtractors(SOURCES).map((s) => (URL_OVERRIDES[s.id] ? { ...s, url: URL_OVERRIDES[s.id] } : s));

  const needsBrowser = sources.some((s) => EXTRACTORS[s.id] && !EXTRACTORS[s.id].direct && s.parserType !== 'static');
  if (needsBrowser) {
    // Extract Chromium ONCE before any parallel launches (avoids "spawn ETXTBSY").
    await chromium.executablePath();
  }

  async function scrapeWithRetry(source) {
    try {
      return await scrapeSource(source);
    } catch (err) {
      if (/ETXTBSY/.test(err.message)) {
        await new Promise((r) => setTimeout(r, 3000));
        return scrapeSource(source);
      }
      throw err;
    }
  }

  const CONCURRENCY = 3;
  const results = new Array(sources.length);
  let next = 0;
  async function worker() {
    while (next < sources.length) {
      const i = next++;
      const source = sources[i];
      try {
        if (!EXTRACTORS[source.id]) {
          throw new Error(`NOT_MAPPED: "${source.id}" (${source.url}) has no selector yet.`);
        }
        const ex = EXTRACTORS[source.id];
        results[i] = {
          status: 'fulfilled',
          value: ex.direct ? await ex(null, source) : await scrapeWithRetry(source),
        };
      } catch (err) {
        results[i] = { status: 'rejected', reason: err };
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // ---- AI fallback for anything the exact extractors couldn't read ----
  if (aiShouldRun()) {
    const failedIdx = results
      .map((r, i) => i)
      .filter((i) => results[i].status === 'rejected' || !results[i].value)
      .filter((i) => recheckSkipped() || !AI_SKIP.includes(sources[i].id));
    const maxAi = parseInt(process.env.AI_MAX_SOURCES || '28', 10);
    const toAsk = failedIdx.slice(0, maxAi).map((i) => sources[i]);
    console.log(`AI fallback: asking Gemini about ${toAsk.length} sources...`);
    const aiResults = await aiExtractMany(toAsk);
    failedIdx.forEach((i) => {
      const ai = aiResults.get(sources[i].id);
      if (Array.isArray(ai)) {
        results[i] = { status: 'fulfilled', value: ai.map(normalizeAiRow) };
      } else if (ai instanceof Error) {
        console.warn(`AI ${sources[i].id}: ${ai.message}`);
      } else {
        console.log(`AI ${sources[i].id}: no live wait time found on the page.`);
      }
    });

    // ---- Backup pass: sources still empty that have a backup page ----
    const stillIdx = results
      .map((x, i) => i)
      .filter((i) => (results[i].status === 'rejected' || !results[i].value) && BACKUP_URLS[sources[i].id]);
    if (stillIdx.length) {
      console.log(`Backup pass: trying ${stillIdx.length} sources via backup pages...`);
      const backupSources = stillIdx.map((i) => ({ ...sources[i], url: BACKUP_URLS[sources[i].id] }));
      const backupResults = await aiExtractMany(backupSources);
      stillIdx.forEach((i) => {
        const b = backupResults.get(sources[i].id);
        if (Array.isArray(b)) {
          results[i] = { status: 'fulfilled', value: b.map(normalizeAiRow).map((x) => ({ ...x, raw: `via ERstat | ${x.raw}` })) };
        } else if (b instanceof Error) {
          console.warn(`BACKUP ${sources[i].id}: ${b.message}`);
        } else {
          console.log(`BACKUP ${sources[i].id}: nothing found.`);
        }
      });
    }
  } else {
    console.log('AI fallback skipped (no GEMINI_API_KEY, or outside the AI time window).');
  }

  const batch = db.batch();
  const now = FieldValue.serverTimestamp();
  let okCount = 0;
  let failCount = 0;

  results.forEach((result, i) => {
    const source = sources[i];

    if (result.status === 'rejected') {
      failCount++;
      console.error(`FAIL ${source.id}: ${result.reason.message}`);
      batch.set(db.collection('scrapeErrors').doc(source.id), {
        sourceId: source.id,
        network: source.network,
        url: source.url,
        message: result.reason.message,
        lastFailedAt: now,
      });
      return;
    }

    const data = result.value;
    if (!data) {
      failCount++;
      console.warn(`EMPTY ${source.id}: returned nothing this run.`);
      return;
    }

    const rows = Array.isArray(data)
      ? data
      : source.hospitals.map((h) => ({ hospital: h, waitMinutes: data.waitMinutes, raw: data.raw }));

    rows.forEach((row) => {
      if (row.waitMinutes == null) return; // never overwrite good data with a blank
      okCount++;
      const docId = row.hospital.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
      batch.set(
        db.collection('waitTimes').doc(docId),
        {
          hospital: row.hospital,
          network: source.network,
          sourceUrl: source.url,
          waitMinutes: row.waitMinutes,
          rawText: row.raw || null,
          isMinimum: row.isMinimum === true,
          lastUpdated: now,
        },
        { merge: true }
      );
      batch.set(db.collection('scrapeErrors').doc(source.id), { resolvedAt: now }, { merge: true });
    });
  });

  await batch.commit();
  console.log(`Done: ${okCount} hospitals updated, ${failCount} sources failed/empty.`);

  console.log('\n===== RESULTS BY SOURCE =====');
  results.forEach((result, i) => {
    const s = sources[i];
    if (result.status === 'rejected' || !result.value) {
      console.log(`NONE   | ${s.id} | ${s.url}`);
      return;
    }
    const rows = Array.isArray(result.value)
      ? result.value
      : s.hospitals.map((h) => ({ hospital: h, waitMinutes: result.value.waitMinutes, raw: result.value.raw }));
    rows.forEach((r) => console.log(`${r.waitMinutes} min | ${r.hospital} | ${String(r.raw || '').slice(0, 80)} | ${s.url}`));
  });
  console.log('===== END RESULTS =====\n');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
