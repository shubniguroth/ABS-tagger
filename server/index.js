// server/index.js
//
// Express bootstrap. One process serves both the API (under /api/*) and the
// built React SPA (everything else). In dev, Vite handles the SPA on 5173 and
// proxies /api here on 8080 — see vite.config.js.

import express from 'express';
import morgan from 'morgan';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { config } from './config.js';
import { configRouter } from './routes/config.js';
import { absRouter } from './routes/abs.js';
import { enrichRouter } from './routes/enrich.js';
import { csvRouter } from './routes/csv.js';
import { pushRouter } from './routes/push.js';
import { validateRouter } from './routes/validate.js';
import { diffRouter } from './routes/diff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const distDir = path.join(projectRoot, 'dist');

const app = express();

// Body parser. AI responses can be large but we cap requests at 2 MB —
// even a giant book selection list will be way under this.
app.use(express.json({ limit: '2mb' }));

// Tiny access log. 'tiny' is one line per request; switch to 'combined' if
// you want full Apache-style logs.
if (config.server.logLevel !== 'silent') {
  app.use(morgan('tiny'));
}

// CORS for the dev-server case (Vite on :5173 → Express on :8080). In Docker
// they share an origin, so this becomes a no-op.
if (config.server.devCors) {
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

// ---- API routes ----
app.use('/api/config', configRouter);
app.use('/api/abs', absRouter);
app.use('/api/enrich', enrichRouter);
app.use('/api/csv', csvRouter);
app.use('/api/push', pushRouter);
app.use('/api/validate', validateRouter);
app.use('/api/diff', diffRouter);

// API 404 → JSON, not HTML. Must be before the SPA fallback.
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// ---- Static SPA ----
// Only serve dist/ if it exists. In dev we run Vite separately, so this
// directory might be absent — that's fine.
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: 'index.html' }));
  // SPA history fallback.
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
} else {
  app.get('/', (_req, res) =>
    res
      .status(503)
      .send('Frontend not built. Run `npm run build` (or use the dev server on :5173).')
  );
}

// ---- Error handler ----
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: err.message });
});

const server = app.listen(config.server.port, config.server.host, () => {
  const banner = [
    '',
    '────────────────────────────────────────────────────',
    ` Audiobook Tagger Server`,
    `   listening on http://${config.server.host}:${config.server.port}`,
    `   ABS:    ${config.abs.baseUrl}`,
    `   AI:     ${config.ai.provider} / ${config.ai.model}`,
    `   data:   ${config.dataDir}`,
    `   sqlite: ${config.sqlite.dbPath || '(disabled)'}`,
    '────────────────────────────────────────────────────',
    '',
  ].join('\n');
  console.log(banner);
});

// Graceful shutdown.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\nReceived ${sig}, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
