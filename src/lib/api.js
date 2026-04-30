// src/lib/api.js
//
// Thin wrappers for talking to the local Express backend. Two flavors:
//   - JSON helpers (apiGet/apiPost/apiDelete) for cheap requests.
//   - openSse() for long-running streaming endpoints (enrichment, push).

export async function apiGet(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

export async function apiPost(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

export async function apiDelete(path) {
  const res = await fetch(path, { method: 'DELETE' });
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

async function readError(res) {
  try {
    const data = await res.json();
    return data.error || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Open an SSE stream against a POST endpoint. We can't use `EventSource` for
 * POST (it's GET-only), so we hit the endpoint with `fetch` and parse the
 * `text/event-stream` body ourselves.
 *
 * The returned object has `.cancel()` to abort the stream early.
 */
export function openSsePost(path, body, handlers) {
  const ctrl = new AbortController();
  const promise = (async () => {
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body ?? {}),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(await readError(res));
    await consumeEventStream(res.body, handlers, ctrl.signal);
  })();
  return {
    promise,
    cancel: () => ctrl.abort(),
  };
}

/** Same idea but for GET endpoints (used by /api/abs/items). */
export function openSseGet(path, handlers) {
  const ctrl = new AbortController();
  const promise = (async () => {
    const res = await fetch(path, {
      headers: { Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(await readError(res));
    await consumeEventStream(res.body, handlers, ctrl.signal);
  })();
  return { promise, cancel: () => ctrl.abort() };
}

async function consumeEventStream(stream, handlers, signal) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE messages are separated by a blank line.
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        dispatchSseChunk(chunk, handlers);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function dispatchSseChunk(chunk, handlers) {
  let event = 'message';
  const dataLines = [];
  for (const line of chunk.split('\n')) {
    if (line.startsWith(':')) continue; // comment/heartbeat
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return;
  const dataStr = dataLines.join('\n');
  let data;
  try {
    data = JSON.parse(dataStr);
  } catch {
    data = dataStr;
  }
  handlers[event]?.(data);
  handlers.any?.(event, data);
}
