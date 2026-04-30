// server/lib/absPayload.js
//
// Convert a CSV row (or any flat metadata object) into the JSON payload that
// AudiobookShelf's PATCH /api/items/:id/media expects.
//
// Behavior is faithful to the original web app's `buildAbsPayload`:
//   - Authors split on `,` and `&`, mapped to [{id: "new-N", name}].
//   - Narrators split on `,` into a string array.
//   - Series at top level inside metadata.series with NO id field — ABS dedupes
//     by name. Sequence is always coerced to a string.
//   - Genres run through enforceGenrePolicyWithSplit when GENRE_ENFORCEMENT
//     is on (max 3, validated against the approved list).
//   - Tags live at the TOP LEVEL of the payload (not nested under metadata)
//     and pass through enforceTagPolicyWithDna so DNA tags survive while the
//     non-DNA tag count stays bounded.
//
// The CSV row is what csvStore.js reads back: arrays already exploded from
// pipe-delimited form, so we don't have to re-split here.

import { config } from '../config.js';
import {
  enforceGenrePolicyWithSplit,
  enforceTagPolicyWithDna,
} from './genres.js';

/**
 * @param {object} row - flat metadata. Keys that matter:
 *   - abs_id, original_title, original_author, original_series, original_sequence
 *   - genres, tags, themes, tropes (arrays)
 *   - description, age_category, content_rating, intended_for_kids
 *   - dna_json (string)
 * @param {object} options
 * @param {boolean} [options.includeDescription=true]
 * @param {boolean} [options.includeGenres=true]
 * @param {boolean} [options.includeTags=true]
 * @param {boolean} [options.includeSeries=false] - enrichment doesn't change
 *   series/title/author; off by default.
 * @returns {object} payload ready for PATCH /api/items/:id/media
 */
export function buildAbsPayloadFromRow(row, options = {}) {
  const {
    includeDescription = true,
    includeGenres = true,
    includeTags = true,
    includeSeries = false,
  } = options;

  const metadata = {};

  // Title/author/series are passthrough, only included if explicitly requested
  // (the typical enrichment workflow doesn't touch them).
  if (includeSeries) {
    if (row.original_title) metadata.title = row.original_title;
    if (row.original_author) {
      const authors = row.original_author
        .split(/[,&]/)
        .map((a) => a.trim())
        .filter(Boolean)
        .map((name, i) => ({ id: `new-${i + 1}`, name }));
      if (authors.length > 0) metadata.authors = authors;
    }
    if (row.original_series) {
      const obj = { name: row.original_series };
      if (row.original_sequence) obj.sequence = String(row.original_sequence);
      metadata.series = [obj];
    }
  }

  if (includeDescription && row.description && String(row.description).trim() !== '') {
    metadata.description = row.description;
  }

  if (includeGenres && Array.isArray(row.genres) && row.genres.length > 0) {
    metadata.genres = config.push.genreEnforcement
      ? enforceGenrePolicyWithSplit(row.genres)
      : row.genres.slice(0, 3);
  }

  const payload = { metadata };

  if (includeTags && Array.isArray(row.tags) && row.tags.length > 0) {
    const finalTags = enforceTagPolicyWithDna(row.tags);
    if (finalTags.length > 0) payload.tags = finalTags;
  }

  return payload;
}
