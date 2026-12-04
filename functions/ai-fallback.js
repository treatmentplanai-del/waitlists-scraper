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

/** Accept only whole-number minutes from 0 to 24h. Anything else is rejected. */
function validMinutes(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1440;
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
      raw: `AI: ${String(item.evidence || '').slice(0, 120)}`,
    });
  }
  return rows.length ? rows : null;
}

async function askGemini(source, text, screenshotB64) {
  const prompt =
    `You read hospital emergency department web pages.\n` +
    `Page: ${source.url}\nHospitals to find: ${source.hospitals.join('; ')}\n\n` +
    `For each hospital, give the CURRENT live ER wait time in minutes (convert hours to minutes). ` +
    `Use null if the page shows no current live wait time for that hospital. ` +
    `Do NOT use averages, 30-day predictions, "closed" notices, or opening hours. Never guess.\n` +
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

async function aiExtractOne(browser, source) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1280, height: 1600 });
    await page.goto(source.url, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 4000));
    const text = (await page.evaluate(() => document.body.innerText)).replace(/\n{2,}/g, '\n').slice(0, 8000);
    const shot = await page.screenshot({ type: 'jpeg', quality: 60 });
    const answer = await askGemini(source, text, Buffer.from(shot).toString('base64'));
    return parseAnswer(answer, source.hospitals);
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
      for (let attempt = 1; attempt <= 3; attempt++) {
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
