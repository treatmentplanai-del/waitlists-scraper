/**
 * Standalone runner for GitHub Actions (or your own PC).
 * Exact extractors run first. Sources they can't read fall back to Gemini
 * (only if GEMINI_API_KEY is set, and only about once an hour).
 */
const { initializeApp, cert, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const { SOURCES } = require('./config/sources');
const { withExtractors, EXTRACTORS } = require('./extractors');
const chromium = require('@sparticuz/chromium');
const { scrapeSource } = require('./scraper');
const { aiExtractMany } = require('./ai-fallback');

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

/** AI runs on manual runs, and otherwise only in the first 15 minutes of each hour. */
function aiShouldRun() {
  if (!process.env.GEMINI_API_KEY) return false;
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') return true;
  return new Date().getUTCMinutes() < 15;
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

  const sources = withExtractors(SOURCES);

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
    const failedIdx = results.map((r, i) => i).filter((i) => results[i].status === 'rejected' || !results[i].value);
    const maxAi = parseInt(process.env.AI_MAX_SOURCES || '28', 10);
    const toAsk = failedIdx.slice(0, maxAi).map((i) => sources[i]);
    console.log(`AI fallback: asking Gemini about ${toAsk.length} sources...`);
    const aiResults = await aiExtractMany(toAsk);
    failedIdx.forEach((i) => {
      const ai = aiResults.get(sources[i].id);
      if (Array.isArray(ai)) {
        results[i] = { status: 'fulfilled', value: ai };
      } else if (ai instanceof Error) {
        console.warn(`AI ${sources[i].id}: ${ai.message}`);
      } else {
        console.log(`AI ${sources[i].id}: no live wait time found on the page.`);
      }
    });
  } else {
    console.log('AI fallback skipped (no GEMINI_API_KEY, or not the hourly slot).');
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
