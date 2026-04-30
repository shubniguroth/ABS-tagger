// server/routes/push.js
//
// POST /api/push/:filename
//
// Body:
//   {
//     "rowIds": string[] | null,        // optional: subset of abs_ids to push;
//                                       // null/omitted = push every row
//     "fields": {
//       "description": boolean,         // include metadata.description
//       "genres": boolean,              // include metadata.genres (enforced)
//       "tags": boolean,                // include payload.tags (DNA-aware)
//       "series": boolean               // include title/author/series (off by default)
//     },
//     "mergeTags": boolean,             // if true + tags included, fetch current
//                                       // ABS tags first and union them with
//                                       // the CSV row's tags before sending
//     "dryRun": boolean                 // if true, build payloads but don't PATCH
//   }
//
// Streams SSE events for progress + final summary.

import { Router } from 'express';
import { readCsv } from '../lib/csvStore.js';
import { buildAbsPayloadFromRow } from '../lib/absPayload.js';
import { patchItemMedia, getItem, absItemToBook } from '../lib/absClient.js';
import { enforceTagPolicyWithDna } from '../lib/genres.js';
import { createSse } from '../lib/sse.js';

export const pushRouter = Router();

const DEFAULT_FIELDS = {
  description: true,
  genres: true,
  tags: true,
  series: false,
};

pushRouter.post('/:filename', async (req, res) => {
  const sse = createSse(req, res);
  try {
    const {
      rowIds = null,
      fields = {},
      dryRun = false,
      mergeTags = false,
    } = req.body || {};
    const opts = {
      includeDescription: fields.description ?? DEFAULT_FIELDS.description,
      includeGenres: fields.genres ?? DEFAULT_FIELDS.genres,
      includeTags: fields.tags ?? DEFAULT_FIELDS.tags,
      includeSeries: fields.series ?? DEFAULT_FIELDS.series,
    };

    let rows;
    try {
      rows = await readCsv(req.params.filename);
    } catch (err) {
      sse.send('error', { message: `Cannot read CSV: ${err.message}` });
      sse.close();
      return;
    }

    if (Array.isArray(rowIds) && rowIds.length > 0) {
      const wanted = new Set(rowIds);
      rows = rows.filter((r) => wanted.has(r.abs_id));
    }

    if (rows.length === 0) {
      sse.send('error', { message: 'No rows to push (after filtering).' });
      sse.close();
      return;
    }

    sse.send('start', {
      filename: req.params.filename,
      total: rows.length,
      dryRun,
      mergeTags,
      fields: opts,
    });

    let succeeded = 0;
    let failed = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      sse.send('progress', {
        current: i,
        total: rows.length,
        abs_id: row.abs_id,
        title: row.original_title,
      });

      let payload;
      try {
        payload = buildAbsPayloadFromRow(row, opts);
      } catch (err) {
        failed++;
        errors.push({ abs_id: row.abs_id, error: `payload build: ${err.message}` });
        sse.send('row_error', { abs_id: row.abs_id, message: err.message });
        continue;
      }

      // ---- Tag merge: union with what ABS currently has -----------------
      // We do this *after* the initial buildAbsPayloadFromRow so the policy
      // (enforceTagPolicyWithDna) can be re-applied to the unioned set —
      // otherwise merging could silently push the tag count past the cap.
      if (mergeTags && opts.includeTags) {
        try {
          const item = await getItem(row.abs_id);
          const current = absItemToBook(item).tags || [];
          const incoming = payload.tags || [];
          const union = Array.from(new Set([...current, ...incoming]));
          const reEnforced = enforceTagPolicyWithDna(union);
          payload.tags = reEnforced;
          sse.send('row_merge', {
            abs_id: row.abs_id,
            current_count: current.length,
            incoming_count: incoming.length,
            final_count: reEnforced.length,
          });
        } catch (err) {
          // Don't fail the push for a merge fetch error — just warn and
          // fall back to the row's own tags.
          sse.send('warn', {
            message: `Merge fetch failed for ${row.abs_id} (${err.message}); pushing CSV tags as-is`,
          });
        }
      }

      // Skip rows with literally nothing to send (avoids a no-op PATCH).
      const hasMetadata =
        Object.keys(payload.metadata || {}).length > 0 || (payload.tags?.length || 0) > 0;
      if (!hasMetadata) {
        sse.send('row_skipped', { abs_id: row.abs_id, reason: 'empty payload' });
        continue;
      }

      if (dryRun) {
        sse.send('row_dryrun', { abs_id: row.abs_id, payload });
        succeeded++;
        continue;
      }

      try {
        await patchItemMedia(row.abs_id, payload);
        succeeded++;
        sse.send('row_done', { abs_id: row.abs_id });
      } catch (err) {
        failed++;
        errors.push({ abs_id: row.abs_id, error: err.message });
        sse.send('row_error', { abs_id: row.abs_id, message: err.message });
      }
    }

    sse.send('done', {
      filename: req.params.filename,
      total: rows.length,
      succeeded,
      failed,
      dryRun,
      mergeTags,
      errors: errors.slice(0, 50), // cap so a totally-broken run doesn't spam the UI
    });
  } catch (err) {
    sse.send('error', { message: err.message });
  } finally {
    sse.close();
  }
});
