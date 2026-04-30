// server/routes/abs.js
//
// Read-only ABS endpoints used by the enrichment pane to populate the book
// list. Writes (PATCH) live in routes/push.js because they're tied to the CSV
// → ABS workflow, not the library browser.

import { Router } from 'express';
import {
  listLibraries,
  streamAllItems,
  resolveLibraryId,
} from '../lib/absClient.js';
import { createSse } from '../lib/sse.js';

export const absRouter = Router();

// Quick reachability test. Useful for the UI banner.
absRouter.get('/test', async (_req, res) => {
  try {
    const libs = await listLibraries();
    res.json({ ok: true, libraryCount: libs.length });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

absRouter.get('/libraries', async (_req, res) => {
  try {
    const libs = await listLibraries();
    res.json({
      libraries: libs.map((l) => ({
        id: l.id,
        name: l.name,
        mediaType: l.mediaType,
      })),
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

/**
 * GET /api/abs/items
 *
 * Streams the library to the client one page at a time via SSE. Each page
 * emits a `page` event with that batch of books, so the UI can render
 * incrementally without waiting for all 5000+ books to load. Memory usage
 * stays bounded to one page (~100 books) at a time regardless of library size.
 *
 * Event sequence:
 *   start    { libraryId, total? }
 *   page     { books: Book[], current, total }   (repeated per page)
 *   progress { current, total }                  (same timing as page)
 *   done     { libraryId, total }
 *   error    { message }
 */
absRouter.get('/items', async (req, res) => {
  const sse = createSse(req, res);
  try {
    const libraryId = await resolveLibraryId();
    sse.send('start', { libraryId });

    const total = await streamAllItems(libraryId, {
      onPage: (books) => {
        sse.send('page', { books });
      },
      onProgress: ({ current, total }) => {
        sse.send('progress', { current, total });
      },
    });

    sse.send('done', { libraryId, total });
  } catch (err) {
    sse.send('error', { message: err.message });
  } finally {
    sse.close();
  }
});
