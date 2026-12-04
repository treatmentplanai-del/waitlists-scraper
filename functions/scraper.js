const cheerio = require('cheerio');
const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');

/**
 * Fetches a static page and returns a Cheerio-loaded DOM.
 */
async function fetchStatic(url) {
  const res = await fetch(url, {
    headers: {
      // A normal browser UA avoids basic bot-blocking on some hospital CMSs.
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const html = await res.text();
  return cheerio.load(html);
}

/**
 * Launches a headless Chromium instance (via @sparticuz/chromium, the
 * package built for serverless environments like Cloud Functions/Cloud Run),
 * loads the page, waits for network to settle, and returns the final HTML
 * as a Cheerio-loaded DOM — so the same selector logic works for both
 * static and rendered sources.
 */
async function fetchRendered(url, { waitForSelector } = {}) {
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
    );
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 25000 });
    if (waitForSelector) {
      await page.waitForSelector(waitForSelector, { timeout: 10000 }).catch(() => {
        // Don't hard-fail if the selector never appears — we still want the
        // HTML snapshot for debugging, and the extractor will just come
        // back empty for this run.
      });
    }
    const html = await page.content();
    return cheerio.load(html);
  } finally {
    await browser.close();
  }
}

/**
 * Pulls the first run of digits out of a text string, e.g.
 * "Current wait: 2 hr 45 min" -> useful building block for custom extractors.
 */
function firstNumber(text) {
  const match = text.match(/\d+/);
  return match ? parseInt(match[0], 10) : null;
}

/**
 * Loads one source, dispatches to the right fetch strategy, and runs its
 * extractor. `source.extract($, source)` must return either:
 *   - a single { waitMinutes, raw } object (one hospital at this URL), or
 *   - an array of { hospital, waitMinutes, raw } (multiple hospitals at this URL)
 * Returning null/undefined means "couldn't find it this run".
 */
async function scrapeSource(source) {
  const strategy = source.parserType === 'static' ? fetchStatic : fetchRendered;
  const $ = await strategy(source.url, { waitForSelector: source.waitForSelector });

  if (typeof source.extract !== 'function') {
    throw new Error(
      `Source "${source.id}" has no extract() function yet — see README "Mapping a new site".`
    );
  }
  return source.extract($, source);
}

module.exports = { fetchStatic, fetchRendered, firstNumber, scrapeSource };
