const fs = require('fs');
const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const { SOURCES } = require('./config/sources');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

async function dumpOne(browser, source) {
  const out = { lines: [], iframes: [], requests: [], error: null };
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  const pending = [];
  page.on('response', (res) => {
    const url = res.url();
    const type = res.request().resourceType();
    if (!['xhr', 'fetch', 'document'].includes(type) || out.requests.length >= 15) return;
    if (/google|facebook|analytics|doubleclick|cookie|fontawesome|youtube/i.test(url)) return;
    pending.push(
      res
        .text()
        .then((body) => {
          if (type === 'document' && url === source.url) return;
          if (!/\d/.test(body)) return;
          out.requests.push({ url, status: res.status(), body: clip(body.replace(/\s+/g, ' '), 400) });
        })
        .catch(() => {})
    );
  });
  try {
    await page.goto(source.url, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 4000));
    await Promise.all(pending);
    const text = await page.evaluate(() => document.body.innerText);
    out.lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /\d/.test(l) && /(wait|minute|min\b|hour|hrs?\b|\d\s?h\b)/i.test(l))
      .filter((l) => !/24 hours|every \d+ minutes|24\/7/i.test(l))
      .slice(0, 25)
      .map((l) => clip(l, 200));
    out.iframes = await page.evaluate(() =>
      [...document.querySelectorAll('iframe')].map((f) => f.src).filter(Boolean)
    );
  } catch (e) {
    out.error = e.message;
  } finally {
    await page.close().catch(() => {});
  }
  return out;
}

(async () => {
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  let md = `# Page dump\n\nGenerated ${new Date().toISOString()}\n\n`;
  for (const source of SOURCES) {
    console.log('Dumping', source.id);
    const d = await dumpOne(browser, source);
    md += `## ${source.id}\n\n- URL: ${source.url}\n- Hospitals: ${(source.hospitals || []).join('; ')}\n`;
    if (d.error) md += `- ERROR: ${d.error}\n`;
    md += `- iframes: ${d.iframes.join(', ') || 'none'}\n`;
    md += `\nVisible lines with numbers + wait/time words:\n`;
    md += d.lines.length ? d.lines.map((l) => `  - ${l}`).join('\n') + '\n' : '  (none)\n';
    md += `\nBackground requests containing numbers:\n`;
    md += d.requests.length
      ? d.requests.map((r) => `  - ${r.status} ${r.url}\n    ${r.body}`).join('\n') + '\n'
      : '  (none)\n';
    md += '\n';
  }
  await browser.close();
  fs.writeFileSync('dump-report.md', md);
  console.log('Wrote dump-report.md');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
