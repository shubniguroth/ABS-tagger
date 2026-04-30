// server/routes/abs.js
//
// Read-only ABS endpoints used by the enrichment pane to populate the book
// list. Writes (PATCH) live in routes/push.js because they're tied to the CSV
// → ABS workflow, not the library browser.

import { Router } from 'express';
import {
  listLibraries,
  listAllItems,
  resolveLibraryId,
  absItemToBook,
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
 * Streams the entire library back to the client as it's fetched (SSE).
 * Final 'done' event includes the full book list. We send progress as we
 * paginate so the UI can show "fetched 412 / 2,000" instead of staring at
 * a spinner for 30 seconds.
 *
 * Falls back to a simple JSON 200 response if the client passes ?stream=0
 * (handy for `curl` debugging).
 */
absRouter.get('/items', async (req, res) => {
  const stream = req.query.stream !== '0';

  if (!stream) {
    try {
      const libraryId = await resolveLibraryId();
      const items = await listAllItems(libraryId);
      const books = items.map(absItemToBook);
      res.json({ libraryId, books });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
    return;
  }

  const sse = createSse(req, res);
  try {
    const libraryId = await resolveLibraryId();
    sse.send('start', { libraryId });
    const items = await listAllItems(libraryId, {
      onProgress: ({ current, total }) => sse.send('progress', { current, total }),
    });
    const books = items.map(absItemToBook);
    sse.send('done', { libraryId, books });
  } catch (err) {
    sse.send('error', { message: err.message });
  } finally {
    sse.close();
  }
});
