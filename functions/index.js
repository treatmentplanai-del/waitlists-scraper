const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { logger } = require('firebase-functions');

const { SOURCES } = require('./config/sources');
const { withExtractors } = require('./extractors');
const { scrapeSource } = require('./scraper');

initializeApp();
const db = getFirestore();

const sourcesWithExtractors = withExtractors(SOURCES);

/**
 * Runs every source, writes successes to `waitTimes`, logs failures to
 * `scrapeErrors` without touching the hospital's last-known-good value.
 */
async function runAllScrapers() {
  const results = await Promise.allSettled(
    sourcesWithExtractors.map((source) => scrapeSource(source).then((data) => ({ source, data })))
  );

  const batch = db.batch();
  const now = FieldValue.serverTimestamp();
  let okCount = 0;
  let failCount = 0;

  results.forEach((result, i) => {
    const source = sourcesWithExtractors[i];

    if (result.status === 'rejected') {
      failCount++;
      logger.error(`Scrape failed for ${source.id}: ${result.reason.message}`);
      const errRef = db.collection('scrapeErrors').doc(source.id);
      batch.set(errRef, {
        sourceId: source.id,
        network: source.network,
        url: source.url,
        message: result.reason.message,
        lastFailedAt: now,
      });
      return;
    }

    const { data } = result.value;
    if (!data) {
      failCount++;
      logger.warn(`Scrape for ${source.id} returned nothing this run.`);
      return;
    }

    // Normalize to an array of { hospital, waitMinutes, raw }
    const rows = Array.isArray(data)
      ? data
      : source.hospitals.map((h) => ({ hospital: h, waitMinutes: data.waitMinutes, raw: data.raw }));

    rows.forEach((row) => {
      if (row.waitMinutes == null) return; // don't overwrite good data with a blank
      okCount++;
      const docId = row.hospital.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
      const ref = db.collection('waitTimes').doc(docId);
      batch.set(
        ref,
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
      // Clear any stale error flag for this source now that it succeeded.
      batch.set(db.collection('scrapeErrors').doc(source.id), { resolvedAt: now }, { merge: true });
    });
  });

  await batch.commit();
  logger.info(`Scrape run complete: ${okCount} hospitals updated, ${failCount} sources failed/empty.`);
}

// Runs every 15 minutes. Adjust the schedule string to taste
// (https://firebase.google.com/docs/functions/schedule-functions).
exports.scheduledScrape = onSchedule(
  {
    schedule: 'every 15 minutes',
    timeoutSeconds: 300,
    memory: '1GiB', // headless Chromium needs real memory; static-only sources would need far less
    region: 'northamerica-northeast2', // Toronto region, closest to the target sites
  },
  async () => {
    await runAllScrapers();
  }
);

// Manual trigger for testing in the Firebase console / curl, without
// waiting for the schedule. Remove or lock this down before going to
// production if you don't want it publicly callable.
exports.manualScrape = onRequest(
  { timeoutSeconds: 300, memory: '1GiB', region: 'northamerica-northeast2' },
  async (req, res) => {
    try {
      await runAllScrapers();
      res.status(200).send('Scrape run complete — check Firestore.');
    } catch (err) {
      logger.error(err);
      res.status(500).send(err.message);
    }
  }
);
