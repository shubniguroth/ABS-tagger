// server/routes/config.js
import { Router } from 'express';
import { config, publicConfig } from '../config.js';

export const configRouter = Router();

configRouter.get('/', (_req, res) => {
  res.json(publicConfig(config));
});

// Quick health check — also tells the UI whether secrets are present.
configRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    abs: { hasToken: Boolean(config.abs.apiToken), baseUrl: config.abs.baseUrl },
    ai: { hasKey: Boolean(config.ai.apiKey), provider: config.ai.provider, model: config.ai.model },
  });
});
