// server/lib/absClient.js
//
// Thin AudiobookShelf API wrapper. Lives entirely server-side: the API token
// from config never leaves this process. Throws on non-2xx responses with the
// HTTP body included so callers can surface useful errors to the browser.

import { config } from '../config.js';

const ABS_TIMEOUT_MS = 30_000;

async function absFetch(path, { method = 'GET', body } = {}) {
  const url = `${config.abs.baseUrl}${path}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ABS_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.abs.apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ABS ${method} ${path} → ${res.status}: ${text.slice(0, 500)}`);
    }
    // Some PATCH responses are empty; tolerate that.
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) return res.json();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function listLibraries() {
  const data = await absFetch('/api/libraries');
  return data?.libraries || [];
}

/**
 * Resolve a library ID. Uses the env-configured one if present, else picks the
 * first library returned by ABS. Throws if there are no libraries.
 */
export async function resolveLibraryId() {
  if (config.abs.libraryId) return config.abs.libraryId;
  const libs = await listLibraries();
  if (libs.length === 0) throw new Error('AudiobookShelf returned no libraries');
  return libs[0].id;
}

/**
 * Stream every item in a library one page at a time.
 * onPage(books[]) is called as each page arrives — never holds more than
 * one page in memory. With 5000+ books this is the only safe approach.
 */
export async function streamAllItems(libraryId, { onPage, onProgress } = {}) {
  let page = 0;
  let total = 0;
  let fetched = 0;
  const limit = 100;

  do {
    const data = await absFetch(
      `/api/libraries/${libraryId}/items?limit=${limit}&page=${page}&expanded=1`
    );
    const items = data?.results || [];
    total = data?.total || 0;

    if (items.length === 0) break;

    const books = items.map(absItemToBook);
    if (onPage) await onPage(books);

    fetched += items.length;
    if (onProgress) onProgress({ current: fetched, total });
    page++;
  } while (fetched < total);

  return fetched;
}

/**
 * @deprecated Loads the entire library into memory — use streamAllItems
 * for anything over ~500 books.
 */
export async function listAllItems(libraryId, { onProgress } = {}) {
  const all = [];
  await streamAllItems(libraryId, {
    onPage: (books) => all.push(...books),
    onProgress,
  });
  return all;
}

/** PATCH /api/items/:id/media — apply a metadata payload. */
export async function patchItemMedia(itemId, payload) {
  return absFetch(`/api/items/${itemId}/media`, {
    method: 'PATCH',
    body: payload,
  });
}

/** GET /api/items/:id?expanded=1 — fetch one item's current state. */
export async function getItem(itemId) {
  return absFetch(`/api/items/${itemId}?expanded=1`);
}

/**
 * Convert one ABS library item into the flat shape the rest of the app uses.
 * Mirrors the original `absItemToBookGroup` so the prompt builders keep working.
 */
export function absItemToBook(item) {
  const meta = item.media?.metadata || {};

  const author =
    meta.authorName ||
    (meta.authors || [])
      .map((a) => (typeof a === 'string' ? a : a.name))
      .filter(Boolean)
      .join(', ') ||
    'Unknown';

  const narrator =
    meta.narratorName ||
    (meta.narrators || [])
      .map((n) => (typeof n === 'string' ? n : n.name))
      .filter(Boolean)
      .join(', ') ||
    null;

  const seriesArr = (meta.series || []).map((s) => ({
    name: typeof s === 'string' ? s : s.name,
    sequence: s?.sequence ?? null,
  }));

  return {
    abs_id: item.id,
    title: meta.title || 'Unknown',
    author,
    narrator,
    subtitle: meta.subtitle || null,
    series: seriesArr[0]?.name || meta.seriesName || null,
    sequence: seriesArr[0]?.sequence ?? meta.seriesSequence ?? null,
    all_series: seriesArr,
    genres: meta.genres || [],
    tags: item.media?.tags || [],
    description: meta.description || null,
    publisher: meta.publisher || null,
    published_year: meta.publishedYear || meta.publishedDate?.substring(0, 4) || null,
    language: meta.language || null,
    isbn: meta.isbn || null,
    asin: meta.asin || null,
    duration: item.media?.duration || null, // seconds
    added_at: item.addedAt || item.createdAt || 0,
  };
}
