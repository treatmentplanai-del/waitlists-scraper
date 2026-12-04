/**
 * Standalone runner for GitHub Actions (or your own PC).
 * Same logic as runAllScrapers() in index.js, but with no Cloud Functions
 * dependency, so it works on the free Firebase Spark plan.
 *
 * Auth: reads the service account JSON from the FIREBASE_SERVICE_ACCOUNT
 * environment variable (the GitHub secret). For local testing you can instead
 * set GOOGLE_APPLICATION_CREDENTIALS to the path of the key file.
 */
const { initializeApp, cert, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const { SOURCES } = require('./config/sources');
const { withExtractors, EXTRACTORS } = require('./extractors');
const chromium = require('@sparticuz/chromium');
const { scrapeSource } = require('./scraper');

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

async function main() {
  const db = init();
  const sources = withExtractors(SOURCES);

  // Only fetch sources that actually have an extractor. Unmapped ones are
  // recorded as NOT_MAPPED without launching a browser (faster, no wasted work).
  const needsBrowser = sources.some((s) => EXTRACTORS[s.id] && s.parserType !== 'static');
  if (needsBrowser) {
    // Extract the Chromium binary ONCE, before any parallel launches. Launching
    // several browsers at once while it is still being unpacked causes the
    // "spawn ETXTBSY" error.
    await chromium.executablePath();
  }

  async function scrapeWithRetry(source) {
    try {
      return await scrapeSource(source);
    } catch (err) {
      if (/ETXTBSY/.test(err.message)) {
        await new Promise((r) => setTimeout(r, 3000));
        return scrapeSource(source); // one retry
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
}

main().then(
  () => process.exit(0), // exit explicitly so lingering handles don't hang the job
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
