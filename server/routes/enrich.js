// server/routes/enrich.js
//
// POST /api/enrich
//
// Body: { abs_ids: string[], note?: string }
//
// Behavior:
//   1. Re-fetch each item from ABS to make sure metadata is current.
//   2. Run enrichOne() against each, with bounded concurrency.
//   3. Stream progress as SSE events.
//   4. Append each completed row to a CSV file as it finishes (durable —
//      a crash mid-batch leaves a valid partial file behind).
//   5. On finish, write a sidecar .meta.json summary.
//
// The chosen concurrency is deliberately conservative; AI rate limits
// dwarf Node's ability to fan out, so 3-5 concurrent calls is usually right.

import { Router } from 'express';
import { config } from '../config.js';
import { resolveLibraryId, listAllItems, absItemToBook } from '../lib/absClient.js';
import { enrichOne } from '../lib/enrichOne.js';
import { openWriter, writeSummary } from '../lib/csvStore.js';
import { createSse } from '../lib/sse.js';

export const enrichRouter = Router();

/**
 * Map an iterable through an async fn with bounded concurrency.
 * Yields results in completion order via the onResult callback so the SSE
 * stream and the CSV writer see things as they finish.
 */
async function mapBounded(items, fn, concurrency, onResult) {
  let i = 0;
  let active = 0;
  let resolveAll;
  const done = new Promise((r) => (resolveAll = r));

  const launchNext = () => {
    while (active < concurrency && i < items.length) {
      const idx = i++;
      const item = items[idx];
      active++;
      Promise.resolve()
        .then(() => fn(item, idx))
        .then(
          (value) => onResult({ ok: true, value, item, idx }),
          (error) => onResult({ ok: false, error, item, idx })
        )
        .finally(() => {
          active--;
          if (i >= items.length && active === 0) resolveAll();
          else launchNext();
        });
    }
    if (items.length === 0) resolveAll();
  };
  launchNext();
  return done;
}

enrichRouter.post('/', async (req, res) => {
  const sse = createSse(req, res);
  try {
    const { abs_ids: absIds = [], note = '' } = req.body || {};
    if (!Array.isArray(absIds) || absIds.length === 0) {
      sse.send('error', { message: 'No abs_ids provided' });
      sse.close();
      return;
    }

    sse.send('start', { count: absIds.length });

    // 1. Refetch the library and filter down to requested IDs. Yes, ABS has
    //    /api/items/:id but that's N round trips. One paginated library scan
    //    is faster for any non-trivial selection size.
    sse.send('phase', { phase: 'fetch_library' });
    const libraryId = await resolveLibraryId();
    const items = await listAllItems(libraryId);
    const wanted = new Set(absIds);
    const books = items
      .filter((it) => wanted.has(it.id))
      .map(absItemToBook);

    if (books.length === 0) {
      sse.send('error', {
        message: `None of the requested ${absIds.length} IDs were found in library ${libraryId}`,
      });
      sse.close();
      return;
    }
    if (books.length < absIds.length) {
      sse.send('warn', {
        message: `${absIds.length - books.length} requested IDs were not found in the library`,
      });
    }

    // 2. Open the CSV writer.
    const writer = openWriter();
    sse.send('csv_opened', { filename: writer.filename, runId: writer.runId });

    // 3. Enrich with bounded concurrency.
    const startedAt = new Date().toISOString();
    let completed = 0;
    let succeeded = 0;
    let failed = 0;

    sse.send('phase', { phase: 'enrich', total: books.length });

    await mapBounded(
      books,
      async (book) => {
        sse.send('book_start', { abs_id: book.abs_id, title: book.title });
        const row = await enrichOne(book);
        return row;
      },
      config.behavior.concurrency,
      async ({ ok, value, error, item }) => {
        completed++;
        if (ok) {
          succeeded++;
          await writer.append(value).catch((e) => {
            sse.send('warn', { message: `CSV write failed for ${item.abs_id}: ${e.message}` });
          });
          sse.send('book_done', {
            abs_id: item.abs_id,
            title: item.title,
            steps_run: value.steps_run,
            steps_failed: value.steps_failed,
          });
        } else {
          failed++;
          sse.send('book_error', {
            abs_id: item.abs_id,
            title: item.title,
            message: error?.message || String(error),
          });
        }
        sse.send('progress', { current: completed, total: books.length });
      }
    );

    const summary = {
      runId: writer.runId,
      filename: writer.filename,
      startedAt,
      finishedAt: new Date().toISOString(),
      requested: absIds.length,
      processed: books.length,
      succeeded,
      failed,
      ai: { provider: config.ai.provider, model: config.ai.model },
      note: note || null,
    };

    await writer.end(summary);
    await writeSummary(writer.filename, summary);

    sse.send('done', summary);
  } catch (err) {
    sse.send('error', { message: err.message, stack: err.stack });
  } finally {
    sse.close();
  }
});
