/**
 * AI fallback: for sources the exact extractors can't read, open the page,
 * give Gemini the visible text + a screenshot, and ask for the wait in minutes.
 * Needs the GEMINI_API_KEY environment variable (a GitHub secret).
 */
const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Accept only whole-number minutes from 1 to 24h. 0 is rejected (usually a page still loading). */
function validMinutes(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1440;
}

/** Turn Gemini's JSON answer into rows, keeping only hospitals we asked about. */
function parseAnswer(answerText, hospitals) {
  let json;
  try {
    json = JSON.parse(answerText.replace(/```json|```/g, '').trim());
  } catch (e) {
    return null;
  }
  const list = Array.isArray(json) ? json : json.hospitals;
  if (!Array.isArray(list)) return null;
  const rows = [];
  for (const item of list) {
    const hospital = hospitals.find((h) => h.toLowerCase() === String(item.hospital || '').toLowerCase());
    if (!hospital || !validMinutes(item.waitMinutes)) continue;
    rows.push({
      hospital,
      waitMinutes: Math.round(item.waitMinutes),
      raw: `AI: ${String(item.evidence || '').slice(0, 160)}`,
    });
  }
  return rows.length ? rows : null;
}

async function askGemini(source, text, screenshotB64) {
  const prompt =
    `You read hospital emergency department web pages.\n` +
    `Page: ${source.url}\nHospitals to find: ${source.hospitals.join('; ')}\n\n` +
    `For each hospital, give the CURRENT live ER wait time in minutes (convert hours to minutes, e.g. 5.1 hours = 306).\n` +
    `Rules:\n` +
    `- Use null if the page shows no current live wait time for that hospital.\n` +
    `- Do NOT use 30-day averages, historical charts, predictions, patient counts, "closed" notices, or opening hours. Never guess.\n` +
    `- If the page shows a range (e.g. "1 hr 30 min to 2 hr 45 min"), return the midpoint in minutes.\n` +
    `- On thp.ca pages, read the number under "ESTIMATED WAIT TIME TO SEE A DOCTOR" (e.g. "5.1 hours") from the SCREENSHOT only. The page text shows 0 before the counter animates, so ignore it. Do NOT use the patient-count gauge.\n` +
    `- On erstat.ca pages, use ONLY the hospital's POSTED wait, shown as text like "Hospital posts 5h 3m to see a doctor". If that text is not on the page, return null. Never use ERstat's own estimates, averages, forecasts, or city-wide figures.\n` +
    `- The "evidence" field must be the exact text from the page that contains the wait time itself (with its number), not an address or heading.\n` +
    `- On sunnybrook.ca, use the time in "the majority will be seen within ...".\n` +
    `- Never return 0 unless the page clearly says there is no wait.\n` +
    `Reply ONLY with JSON: {"hospitals":[{"hospital":"<exact name>","waitMinutes":<number or null>,"evidence":"<short quote from the page>"}]}\n\n` +
    `Visible page text:\n${text}`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: screenshotB64 } }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const out = body.candidates && body.candidates[0] && body.candidates[0].content;
  const answer = out && out.parts && out.parts.map((p) => p.text || '').join('');
  if (!answer) throw new Error('Gemini returned no answer');
  return answer;
}

/** Visible text from the main page AND every iframe (many wait-time widgets live in iframes). */
async function pageText(page) {
  const parts = [];
  for (const frame of page.frames()) {
    try {
      const t = await frame.evaluate(() => (document.body ? document.body.innerText : ''));
      if (t && t.trim()) parts.push(t);
    } catch (e) {
      /* frame not readable, skip */
    }
  }
  return parts.join('\n--- frame ---\n').replace(/\n{2,}/g, '\n').slice(0, 12000);
}

/** Click "I agree" / "Accept" / "English" style buttons that sit in front of some wait-time pages. */
async function clickConsent(page) {
  await page.evaluate(() => {
    const re = /^(i\s+)?(agree|accept|accept all|accept all cookies|i understand|continue|english|ok)$/i;
    const el = [...document.querySelectorAll('a,button,input[type=button],input[type=submit]')].find((e) =>
      re.test(String(e.innerText || e.value || '').trim())
    );
    if (el) el.click();
  });
}

async function aiExtractOne(browser, source) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1280, height: 2400 });
    const thpRequests = [];
    if (source.url.includes('thp.ca')) {
      page.on('response', (r) => {
        const u = r.url();
        if (/json|api|wait|ed/i.test(u)) thpRequests.push(`${r.status()} ${u.slice(0, 140)}`);
      });
    }
    await page.goto(source.url, { waitUntil: 'networkidle2', timeout: 30000 });
    await clickConsent(page).catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));
    // Scroll through the page so lazy widgets and count-up animations start.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 200));
      }
      window.scrollTo(0, 0);
    });
    await new Promise((r) => setTimeout(r, 9000)); // let animated counters and late widgets finish
    let text = await pageText(page);
    if (text.length < 1500) {
      // Very short page: a widget probably hasn't loaded yet. Wait longer and read again.
      await clickConsent(page).catch(() => {}); // e.g. language gate or agree button
      await new Promise((r) => setTimeout(r, 12000));
      text = await pageText(page);
    }
    const shot = await page.screenshot({ type: 'jpeg', quality: 60 });
    if (source.url.includes('thp.ca')) {
      const html = await page.content();
      const k = html.indexOf('ESTIMATED WAIT TIME');
      console.log(`THP-DEBUG html near wait box: ${html.slice(Math.max(0, k - 200), k + 1500).replace(/\s+/g, ' ')}`);
      console.log(`THP-DEBUG requests: ${thpRequests.slice(0, 40).join(' , ')}`);
    }
    const answer = await askGemini(source, text, Buffer.from(shot).toString('base64'));
    const rows = parseAnswer(answer, source.hospitals);
    if (!rows) {
      // Diagnostics: show what the AI saw so we can tell "nothing there" from "couldn't load it".
      console.log(
        `AI-DEBUG ${source.id}: page text ${text.length} chars: ${text.replace(/\s+/g, ' ').slice(0, 400)} || GEMINI SAID: ${answer.replace(/\s+/g, ' ').slice(0, 300)}`
      );
    }
    return rows;
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Runs the AI on a list of sources, one at a time (gentle on free-tier limits).
 * Returns a Map: sourceId -> rows | null | Error
 */
async function aiExtractMany(sources) {
  const results = new Map();
  if (!sources.length) return results;
  await chromium.executablePath();
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  try {
    for (const source of sources) {
      let out;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          out = await aiExtractOne(browser, source);
          break;
        } catch (e) {
          out = e;
          if (!/HTTP (503|429)/.test(e.message)) break;
          await new Promise((r) => setTimeout(r, 15000 * attempt));
        }
      }
      results.set(source.id, out);
      await new Promise((r) => setTimeout(r, 6000)); // stay under per-minute limits
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return results;
}

module.exports = { aiExtractMany, parseAnswer };
