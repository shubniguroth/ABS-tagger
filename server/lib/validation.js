// server/lib/validation.js
//
// Deterministic metadata validation. No AI, no network. Each rule is a small
// pure function that takes a book and returns either null (no issue) or an
// issue object. The orchestrator runs every rule against every book and
// concatenates the results.
//
// Issue shape (matches the upstream's wire format so the UI can be ported
// later if you want):
//   {
//     issue_type: 'InvalidAuthor' | 'TitleAllCaps' | ...
//     severity:   'Error' | 'Warning' | 'Info'
//     field:      'author' | 'title' | 'series' | 'sequence' | ...
//     value:      the offending value
//     suggested_value: optional auto-fix
//     message:    human-readable explanation
//   }
//
// We deliberately stay strict on what counts as an Error vs a Warning:
//   - Error    → the data is almost certainly wrong (bad year, empty title,
//                series field contains a number, etc.). Should be fixed.
//   - Warning  → likely wrong but might be intentional (ALL CAPS, very short
//                description, narrator equals author).
//   - Info     → opportunities, not problems (no genres, no description).

import { isApprovedGenre } from './genres.js';

const CURRENT_YEAR = new Date().getFullYear();
const MIN_PLAUSIBLE_YEAR = 1450; // Gutenberg-ish; anything earlier is suspicious for printed books

// ============================================================================
// AUTHOR rules
// ============================================================================

function checkInvalidAuthor(book) {
  const a = (book.author || '').trim();
  if (!a) {
    return mk('InvalidAuthor', 'Error', 'author', a, null, 'Author is empty');
  }
  if (a.toLowerCase() === 'unknown' || a.toLowerCase() === 'various') {
    return mk('InvalidAuthor', 'Error', 'author', a, null, `Author is "${a}"`);
  }
  // Single character / single very-short token, no spaces, no period.
  if (a.length < 3 || (!/\s/.test(a) && !/\./.test(a))) {
    return mk('InvalidAuthor', 'Error', 'author', a, null, 'Author looks malformed (single token, no surname?)');
  }
  // Looks like an email or URL.
  if (/[@/]/.test(a) || /https?:/i.test(a)) {
    return mk('InvalidAuthor', 'Error', 'author', a, null, 'Author contains URL or email characters');
  }
  return null;
}

function checkSuspiciousAuthor(book) {
  const a = (book.author || '').trim();
  if (!a) return null;
  // Numeric junk in author name.
  if (/\d{2,}/.test(a)) {
    return mk('SuspiciousAuthor', 'Warning', 'author', a, null, 'Author contains digits');
  }
  // Bracketed / parenthesized labels often indicate scraping noise.
  if (/\[|\]|\(.*(narrator|read by|abridged|unabridged).*\)/i.test(a)) {
    return mk('SuspiciousAuthor', 'Warning', 'author', a, null, 'Author looks like it has narration metadata mixed in');
  }
  return null;
}

function checkAuthorAllCaps(book) {
  const a = (book.author || '').trim();
  // Heuristic: ≥6 letters, all uppercase, no lowercase anywhere.
  if (a.length >= 6 && /[A-Z]/.test(a) && !/[a-z]/.test(a)) {
    const fix = toTitleCaseSimple(a);
    return mk('AuthorNeedsNormalization', 'Warning', 'author', a, fix, 'Author is ALL CAPS');
  }
  return null;
}

// ============================================================================
// TITLE rules
// ============================================================================

function checkTitleEmpty(book) {
  const t = (book.title || '').trim();
  if (!t) return mk('MissingField', 'Error', 'title', '', null, 'Title is empty');
  return null;
}

function checkTitleAllCaps(book) {
  const t = (book.title || '').trim();
  // ALL CAPS title (≥10 letters, no lowercase).
  if (t.length >= 10 && /[A-Z]/.test(t) && !/[a-z]/.test(t)) {
    return mk('TitleAllCaps', 'Warning', 'title', t, toTitleCaseSimple(t), 'Title is ALL CAPS');
  }
  return null;
}

function checkTitleContainsSeriesNumber(book) {
  const t = (book.title || '').trim();
  // Patterns like "Book 3:", "Book Three:", "01 -", "Vol. 2", "#5"
  const patterns = [
    /^Book\s+\d+\b/i,
    /^Vol(ume)?\.?\s+\d+\b/i,
    /^\d+\s*[-–—:]\s+/, // "01 - Title"
    /\bBook\s+\d+\b/i,
    /\#\d+\b/,
  ];
  for (const re of patterns) {
    if (re.test(t)) {
      return mk('TitleContainsSeriesNumber', 'Info', 'title', t, null, 'Title contains a series number');
    }
  }
  return null;
}

function checkTitleMatchesSeries(book) {
  const t = (book.title || '').trim().toLowerCase();
  const s = (book.series || '').trim().toLowerCase();
  if (t && s && t === s) {
    return mk('TitleMatchesSeries', 'Warning', 'title', book.title, null, 'Title is identical to series name');
  }
  return null;
}

function checkSuspiciousTitle(book) {
  const t = (book.title || '').trim();
  if (!t) return null;
  if (/\.(mp3|m4b|m4a|flac|ogg|wav)$/i.test(t)) {
    return mk('SuspiciousTitle', 'Warning', 'title', t, null, 'Title looks like a filename');
  }
  if (/^(track|disc|cd|chapter)\s*\d+/i.test(t)) {
    return mk('SuspiciousTitle', 'Warning', 'title', t, null, 'Title looks like track/chapter metadata');
  }
  return null;
}

// ============================================================================
// SERIES / SEQUENCE rules
// ============================================================================

function checkInvalidSeries(book) {
  const s = (book.series || '').trim();
  if (!s) return null;
  // Series should not be a pure number.
  if (/^\d+(\.\d+)?$/.test(s)) {
    return mk('InvalidSeries', 'Error', 'series', s, null, 'Series field is just a number');
  }
  // Series should not contain trailing volume info ("Saga - Book 1").
  if (/\b(book|vol(ume)?|part|episode)\s*\d+\b/i.test(s)) {
    return mk('InvalidSeries', 'Warning', 'series', s, null, 'Series contains book/volume number — should be in `sequence` field');
  }
  return null;
}

function checkSeriesMatchesAuthor(book) {
  const s = (book.series || '').trim().toLowerCase();
  const a = (book.author || '').trim().toLowerCase();
  if (s && a && s === a) {
    return mk('SeriesMatchesAuthor', 'Error', 'series', book.series, null, 'Series equals author — likely scraping error');
  }
  return null;
}

function checkMissingSequence(book) {
  const s = (book.series || '').trim();
  const seq = book.sequence;
  if (s && (seq === null || seq === undefined || String(seq).trim() === '')) {
    return mk('MissingSequence', 'Info', 'sequence', '', null, `In series "${s}" but no sequence number`);
  }
  return null;
}

function checkInvalidSequence(book) {
  const seq = book.sequence;
  if (seq === null || seq === undefined || String(seq).trim() === '') return null;
  const str = String(seq).trim();
  // Allow integers, decimals (0.5, 2.5), and ranges (1-3) — reject letters/junk.
  if (!/^\d+(\.\d+)?(-\d+(\.\d+)?)?$/.test(str)) {
    return mk('InvalidSequence', 'Warning', 'sequence', seq, null, 'Sequence is not a number, decimal, or range');
  }
  // Sanity bound — nobody has a 10000-book series.
  const n = parseFloat(str);
  if (Number.isFinite(n) && n > 999) {
    return mk('InvalidSequence', 'Warning', 'sequence', seq, null, 'Sequence is implausibly large');
  }
  return null;
}

// ============================================================================
// NARRATOR rules
// ============================================================================

function checkNarratorMatchesAuthor(book) {
  const n = (book.narrator || '').trim().toLowerCase();
  const a = (book.author || '').trim().toLowerCase();
  if (n && a && n === a) {
    // Common for memoirs etc., so this is just info.
    return mk('NarratorMatchesAuthor', 'Info', 'narrator', book.narrator, null, 'Narrator equals author (often correct for memoirs)');
  }
  return null;
}

// ============================================================================
// YEAR rules
// ============================================================================

function checkYearMalformed(book) {
  const y = book.published_year;
  if (y === null || y === undefined || y === '') return null;
  const n = parseInt(y, 10);
  if (!Number.isFinite(n)) {
    return mk('InconsistentData', 'Warning', 'published_year', y, null, 'Year is not a number');
  }
  if (n < MIN_PLAUSIBLE_YEAR || n > CURRENT_YEAR + 5) {
    return mk(
      'InconsistentData',
      'Error',
      'published_year',
      y,
      null,
      `Year ${n} is outside plausible range ${MIN_PLAUSIBLE_YEAR}-${CURRENT_YEAR + 5}`
    );
  }
  return null;
}

// ============================================================================
// DESCRIPTION rules
// ============================================================================

function checkDescriptionMissing(book) {
  const d = (book.description || '').trim();
  if (!d) return mk('DescriptionMissing', 'Info', 'description', '', null, 'No description');
  return null;
}

function checkDescriptionTooShort(book) {
  const d = (book.description || '').trim();
  if (d && d.length > 0 && d.length < 80) {
    return mk('DescriptionTooShort', 'Info', 'description', d, null, `Description is ${d.length} chars — usually too short`);
  }
  return null;
}

function checkDescriptionContainsHtml(book) {
  const d = book.description || '';
  if (/<\s*\w+[^>]*>/.test(d) || /&[a-z]+;/i.test(d)) {
    return mk('DescriptionContainsHtml', 'Warning', 'description', d.slice(0, 80) + '…', null, 'Description contains HTML or entities');
  }
  return null;
}

// ============================================================================
// MISC
// ============================================================================

function checkMissingGenres(book) {
  const g = book.genres || [];
  if (g.length === 0) return mk('MissingField', 'Info', 'genres', '', null, 'No genres assigned');
  // All genres are non-canonical?
  const anyApproved = g.some((x) => isApprovedGenre(x));
  if (!anyApproved) {
    return mk('InconsistentData', 'Info', 'genres', g.join(', '), null, 'No approved genres in list');
  }
  return null;
}

// ============================================================================
// REGISTRY
// ============================================================================

const RULES = [
  checkInvalidAuthor,
  checkSuspiciousAuthor,
  checkAuthorAllCaps,
  checkTitleEmpty,
  checkTitleAllCaps,
  checkTitleContainsSeriesNumber,
  checkTitleMatchesSeries,
  checkSuspiciousTitle,
  checkInvalidSeries,
  checkSeriesMatchesAuthor,
  checkMissingSequence,
  checkInvalidSequence,
  checkNarratorMatchesAuthor,
  checkYearMalformed,
  checkDescriptionMissing,
  checkDescriptionTooShort,
  checkDescriptionContainsHtml,
  checkMissingGenres,
];

/** Run every rule against one book; return any issues found. */
export function validateBook(book) {
  const issues = [];
  for (const rule of RULES) {
    try {
      const issue = rule(book);
      if (issue) issues.push({ ...issue, abs_id: book.abs_id, title: book.title, author: book.author });
    } catch (err) {
      // A misbehaving rule shouldn't tank the whole validation.
      console.warn(`[validation] rule ${rule.name} threw on ${book.abs_id}:`, err.message);
    }
  }
  return issues;
}

export const ALL_ISSUE_TYPES = [
  'InvalidAuthor',
  'AuthorNeedsNormalization',
  'SuspiciousAuthor',
  'TitleAllCaps',
  'TitleContainsSeriesNumber',
  'TitleMatchesSeries',
  'SuspiciousTitle',
  'InvalidSeries',
  'SeriesMatchesAuthor',
  'MissingSequence',
  'InvalidSequence',
  'NarratorMatchesAuthor',
  'DescriptionMissing',
  'DescriptionTooShort',
  'DescriptionContainsHtml',
  'MissingField',
  'InconsistentData',
];

// ----------------------------------------------------------------------------
// Internals
// ----------------------------------------------------------------------------

function mk(issue_type, severity, field, value, suggested_value, message) {
  return { issue_type, severity, field, value, suggested_value, message };
}

function toTitleCaseSimple(s) {
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}
