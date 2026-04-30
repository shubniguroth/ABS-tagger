// server/routes/diff.js
//
// GET /api/diff/:filename/:abs_id?fields=description,genres,tags,series
//
// Fetches the current ABS state for the item and compares it field-by-field
// against the CSV row. Returns a structured diff so the Push pane can render
// a side-by-side preview before the user commits.
//
// Why we materialize the diff server-side instead of doing it in the browser:
//   - Single round trip: one HTTP call returns both sides + the computed diff.
//   - Identical normalization: the same logic that builds the PATCH payload
//     is what computes "what would change", so the preview can't drift from
//     reality.

import { Router } from 'express';
import { getItem, absItemToBook } from '../lib/absClient.js';
import { readCsv } from '../lib/csvStore.js';
import { buildAbsPayloadFromRow } from '../lib/absPayload.js';

export const diffRouter = Router();

diffRouter.get('/:filename/:abs_id', async (req, res) => {
  const { filename, abs_id } = req.params;
  const fields = parseFieldsQuery(req.query.fields);

  let row;
  try {
    const rows = await readCsv(filename);
    row = rows.find((r) => r.abs_id === abs_id);
  } catch (err) {
    return res.status(404).json({ error: `CSV read failed: ${err.message}` });
  }
  if (!row) return res.status(404).json({ error: `Row ${abs_id} not in ${filename}` });

  let absItem;
  try {
    absItem = await getItem(abs_id);
  } catch (err) {
    return res.status(502).json({ error: `ABS fetch failed: ${err.message}` });
  }

  const current = absItemToBook(absItem);

  // Compute incoming using the same payload builder the push step uses, then
  // back out the resolved values per field so the diff reflects exactly what
  // would land in ABS (post-genre-enforcement, post-tag-policy).
  const payload = buildAbsPayloadFromRow(row, {
    includeDescription: fields.description,
    includeGenres: fields.genres,
    includeTags: fields.tags,
    includeSeries: fields.series,
  });

  const incoming = {
    description: payload.metadata?.description ?? null,
    genres: payload.metadata?.genres ?? null,
    tags: payload.tags ?? null,
    title: payload.metadata?.title ?? null,
    authors: payload.metadata?.authors?.map((a) => a.name) ?? null,
    series: payload.metadata?.series ?? null,
  };

  const diff = {
    description: diffString(current.description, incoming.description, fields.description),
    genres: diffArray(current.genres, incoming.genres, fields.genres),
    tags: diffArray(current.tags, incoming.tags, fields.tags),
    title: diffString(current.title, incoming.title, fields.series),
    authors: diffArray(
      [current.author].filter(Boolean),
      incoming.authors,
      fields.series
    ),
    series: diffSeries(current, incoming.series, fields.series),
  };

  res.json({
    abs_id,
    filename,
    fields,
    current: {
      title: current.title,
      author: current.author,
      series: current.series,
      sequence: current.sequence,
      description: current.description,
      genres: current.genres || [],
      tags: current.tags || [],
    },
    incoming,
    diff,
    // Hand back the payload too so callers can show the raw JSON if they want.
    payload,
  });
});

function parseFieldsQuery(q) {
  if (!q) return { description: true, genres: true, tags: true, series: false };
  const set = new Set(String(q).split(',').map((s) => s.trim()));
  return {
    description: set.has('description'),
    genres: set.has('genres'),
    tags: set.has('tags'),
    series: set.has('series'),
  };
}

function diffString(currentVal, incomingVal, included) {
  if (!included) return { included: false, changed: false };
  const a = (currentVal || '').trim();
  const b = (incomingVal || '').trim();
  if (incomingVal == null) return { included: true, changed: false, current: a, incoming: null, action: 'unchanged (no incoming value)' };
  if (a === b) return { included: true, changed: false, current: a, incoming: b, action: 'identical' };
  return { included: true, changed: true, current: a, incoming: b, action: a ? 'replace' : 'add' };
}

function diffArray(currentArr, incomingArr, included) {
  if (!included) return { included: false, changed: false };
  const cur = (currentArr || []).filter(Boolean);
  if (incomingArr == null) return { included: true, changed: false, current: cur, incoming: null, action: 'unchanged (no incoming value)' };
  const inc = incomingArr || [];
  const curSet = new Set(cur);
  const incSet = new Set(inc);
  const added = inc.filter((x) => !curSet.has(x));
  const removed = cur.filter((x) => !incSet.has(x));
  const kept = cur.filter((x) => incSet.has(x));
  return {
    included: true,
    changed: added.length > 0 || removed.length > 0,
    current: cur,
    incoming: inc,
    added,
    removed,
    kept,
  };
}

function diffSeries(current, incomingSeries, included) {
  if (!included) return { included: false, changed: false };
  const curStr = current.series ? `${current.series}${current.sequence ? ` #${current.sequence}` : ''}` : '';
  const incStr = (incomingSeries || [])
    .map((s) => `${s.name}${s.sequence ? ` #${s.sequence}` : ''}`)
    .join(' / ');
  return {
    included: true,
    changed: curStr !== incStr,
    current: curStr,
    incoming: incStr,
    action: curStr === incStr ? 'identical' : curStr ? 'replace' : 'add',
  };
}
