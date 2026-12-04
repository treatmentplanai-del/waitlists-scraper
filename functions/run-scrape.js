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
const { withExtractors } = require('./extractors');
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

  // Limit concurrency: several headless Chromium instances at once can
  // exhaust a small runner's memory.
  const CONCURRENCY = 4;
  const results = new Array(sources.length);
  let next = 0;
  async function worker() {
    while (next < sources.length) {
      const i = next++;
      const source = sources[i];
      try {
        results[i] = { status: 'fulfilled', value: await scrapeSource(source) };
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
