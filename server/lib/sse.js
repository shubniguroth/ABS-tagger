// server/lib/sse.js
//
// Tiny Server-Sent Events helper. Long-running endpoints (enrichment, push)
// stream progress events to the browser instead of holding a single HTTP
// connection open and silent.
//
// Usage:
//   const sse = createSse(req, res);
//   sse.send('progress', { current: 1, total: 10 });
//   sse.send('done', { ok: true });
//   sse.close();

export function createSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Disable proxy buffering (nginx/reverse proxies). No-op in Express alone.
    'X-Accel-Buffering': 'no',
  });
  // Hint the browser to start receiving immediately.
  res.write(': connected\n\n');

  // Heartbeat every 15s to keep intermediaries from reaping the connection.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': heartbeat\n\n');
  }, 15_000);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  };

  // Tear down on client disconnect.
  req.on('close', close);

  return {
    send(event, data) {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    },
    close,
    get isClosed() {
      return closed;
    },
  };
}
