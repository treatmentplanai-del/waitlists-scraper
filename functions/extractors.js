const { firstNumber } = require('./scraper');

/**
 * A placeholder extractor for sites you haven't mapped yet. It throws a
 * clear, specific error so the run log tells you exactly which source needs
 * attention, instead of silently returning nothing.
 */
function notYetMapped(source) {
  return () => {
    throw new Error(`NOT_MAPPED: "${source.id}" (${source.url}) has no selector yet.`);
  };
}

/**
 * Registry of id -> extract($, source) function.
 * Add real logic here as you map each site (see README "Mapping a new site").
 *
 * Worked example, so the pattern is clear — if Sunnybrook's markup turns out
 * to render the number inside something like <span class="wait-value">,
 * you'd write:
 *
 *   sunnybrook: ($, source) => {
 *     const text = $('.wait-value').first().text().trim();
 *     const minutes = firstNumber(text);
 *     return minutes == null ? null : { waitMinutes: minutes, raw: text };
 *   },
 *
 * For a source covering multiple hospitals (most of them), return an array:
 *
 *   williamOsler: ($, source) => {
 *     return source.hospitals.map((hospitalName) => {
 *       // find this hospital's card/row by name, then pull its number out
 *       const row = $(`.site-wait-card:contains("${hospitalName}")`);
 *       const text = row.find('.wait-minutes').text().trim();
 *       const minutes = firstNumber(text);
 *       return { hospital: hospitalName, waitMinutes: minutes, raw: text };
 *     });
 *   },
 */
const EXTRACTORS = {};

/**
 * Attaches an extractor (or the not-yet-mapped placeholder) to each source
 * from the config list.
 */
function withExtractors(sources) {
  return sources.map((source) => ({
    ...source,
    extract: EXTRACTORS[source.id] || notYetMapped(source),
  }));
}

module.exports = { EXTRACTORS, withExtractors, firstNumber };
