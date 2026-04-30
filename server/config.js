// server/config.js
//
// Single source of truth for runtime configuration. Reads environment variables
// once at process start, validates them, and exposes a frozen `config` object.
//
// Nothing else in the codebase reads process.env directly. This guarantees:
//   - One place to find all the knobs.
//   - No drift between docs and behavior.
//   - Easy to add a new setting (touch this file + .env.example + README).
//
// Sensitive fields (API keys/tokens) NEVER cross the wire to the browser.
// `publicConfig()` returns a redacted view safe for the frontend to consume.

import path from 'node:path';

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).toLowerCase().trim();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function intOr(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function required(name, value) {
  if (!value || String(value).trim() === '') {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        `See .env.example for the full list of required and optional settings.`
    );
  }
  return String(value).trim();
}

function inferAiBaseUrl(provider, explicit) {
  if (explicit) return explicit.replace(/\/+$/, '');
  return provider === 'anthropic'
    ? 'https://api.anthropic.com'
    : 'https://api.openai.com';
}

function inferDefaultModel(provider) {
  return provider === 'anthropic' ? 'claude-haiku-4-5-20251001' : 'gpt-5-nano';
}

function loadConfig() {
  const env = process.env;

  // Provider must be explicit so it can't drift between AI_MODEL guesses.
  const aiProvider = (env.AI_PROVIDER || 'openai').toLowerCase().trim();
  if (!['openai', 'anthropic'].includes(aiProvider)) {
    throw new Error(
      `AI_PROVIDER must be "openai" or "anthropic" (got "${aiProvider}")`
    );
  }

  const cfg = {
    // ---- AudiobookShelf ----
    abs: {
      baseUrl: required('ABS_BASE_URL', env.ABS_BASE_URL).replace(/\/+$/, ''),
      apiToken: required('ABS_API_TOKEN', env.ABS_API_TOKEN),
      // Optional: if unset, the client will pick the first library returned by ABS.
      libraryId: env.ABS_LIBRARY_ID?.trim() || null,
    },

    // ---- AI provider ----
    ai: {
      provider: aiProvider,
      apiKey: required('AI_API_KEY', env.AI_API_KEY),
      model: env.AI_MODEL?.trim() || inferDefaultModel(aiProvider),
      baseUrl: inferAiBaseUrl(aiProvider, env.AI_BASE_URL?.trim()),
      // Per-call output token caps. Defaults match the original app.
      maxTokensClassify: intOr(env.AI_MAX_TOKENS_CLASSIFY, 2000),
      maxTokensDna: intOr(env.AI_MAX_TOKENS_DNA, 3000),
      maxTokensDescription: intOr(env.AI_MAX_TOKENS_DESCRIPTION, 800),
      maxTokensMetadata: intOr(env.AI_MAX_TOKENS_METADATA, 1500),
      timeoutMs: intOr(env.AI_TIMEOUT_MS, 90_000),
    },

    // ---- Enrichment behavior ----
    behavior: {
      // Which steps to run for each book. Keep them all on by default; turn
      // some off via env if you only want, say, descriptions.
      runMetadata: bool(env.ENRICH_RUN_METADATA, false), // off by default — needs filename context
      runClassification: bool(env.ENRICH_RUN_CLASSIFICATION, true),
      runDna: bool(env.ENRICH_RUN_DNA, true),
      runDescription: bool(env.ENRICH_RUN_DESCRIPTION, true),
      // Concurrency for parallel book enrichment. Higher = faster but more
      // pressure on the AI provider's rate limits.
      concurrency: Math.max(1, Math.min(20, intOr(env.ENRICH_CONCURRENCY, 3))),
    },

    // ---- Push behavior (CSV → ABS) ----
    push: {
      genreEnforcement: bool(env.GENRE_ENFORCEMENT, true),
      backupTags: bool(env.BACKUP_TAGS, true),
      // 'balanced' | 'fast' | 'careful'. Currently only affects request spacing.
      performancePreset: (env.PERFORMANCE_PRESET || 'balanced').toLowerCase(),
    },

    // ---- Storage ----
    // CSVs are written here. Mount this as a Docker volume.
    dataDir: path.resolve(env.DATA_DIR || '/data'),

    // ---- SQLite index (optional) ----
    // If SQLITE_DB_PATH is set, an index DB is maintained alongside the CSVs.
    // Used to make file listing instant and to power the validation pane's
    // filtering. CSVs remain the source of truth — losing the DB never loses
    // data. Default lives under DATA_DIR; set to "" or "off" to disable.
    sqlite: {
      dbPath: (() => {
        const raw = env.SQLITE_DB_PATH;
        if (raw === '' || raw === 'off' || raw === 'false') return null;
        return path.resolve(raw || path.join(env.DATA_DIR || '/data', 'index.db'));
      })(),
    },

    // ---- Server ----
    server: {
      port: intOr(env.PORT, 8080),
      host: env.HOST || '0.0.0.0',
      logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),
      // CORS only matters for dev (Vite on 5173 → Express on 8080). In prod
      // the SPA is served from the same origin so CORS is moot.
      devCors: bool(env.DEV_CORS, true),
    },
  };

  // Freeze deeply so a later module can't accidentally mutate live config.
  return deepFreeze(cfg);
}

function deepFreeze(obj) {
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') deepFreeze(v);
  }
  return Object.freeze(obj);
}

/**
 * Public, redacted view of the config — safe to send to the browser.
 * Booleans flag presence of secrets without leaking them.
 */
export function publicConfig(cfg) {
  return {
    abs: {
      baseUrl: cfg.abs.baseUrl,
      libraryId: cfg.abs.libraryId,
      hasToken: Boolean(cfg.abs.apiToken),
    },
    ai: {
      provider: cfg.ai.provider,
      model: cfg.ai.model,
      baseUrl: cfg.ai.baseUrl,
      hasKey: Boolean(cfg.ai.apiKey),
    },
    behavior: cfg.behavior,
    push: cfg.push,
    dataDir: cfg.dataDir,
    sqlite: { enabled: Boolean(cfg.sqlite.dbPath), dbPath: cfg.sqlite.dbPath },
  };
}

export const config = loadConfig();
