// server/lib/sqliteStore.js
//
// Optional SQLite index alongside the CSV files on disk.
//
// Why both? CSVs are the durable, human-editable, version-controllable
// source of truth — anyone can open one in Excel and fix a row. SQLite is
// purely an *index* over the same data: it makes "list 2,000 runs" instant
// instead of "read every CSV to count rows", and it lets the validation
// pane filter "show me books with author errors" with a real WHERE clause
// instead of scanning every CSV in JavaScript.
//
// If SQLITE_DB_PATH is unset the database is disabled entirely and the rest
// of the app falls back to filesystem scans. So the SQLite layer is a pure
// performance accelerator — losing the DB never loses data.
//
// Schema design notes:
//   - csv_runs.filename is the FK everywhere, not run_id, because filename
//     is what the HTTP routes operate on.
//   - We store the CSV row JSON-encoded in enrich_rows.row_json so the
//     diff/preview features don't have to re-read the CSV from disk for
//     each row. CSV is still the source of truth on conflict.
//   - validation_issues is keyed (filename, abs_id, issue_type) so re-running
//     validation on the same library cleanly replaces old issues.

import path from 'node:path';
import fs from 'node:fs';

let Database = null;
let dbInstance = null;
let disabled = false;

/**
 * Lazy-load better-sqlite3 and open the DB. Returns null if SQLite is
 * disabled by env var or if the module fails to load (e.g. native build
 * issue on an unusual platform — we degrade gracefully rather than crashing).
 */
export async function getDb() {
  if (disabled) return null;
  if (dbInstance) return dbInstance;

  // Resolve config at call time, not import time, so the module can be
  // imported by tools that don't have env vars set.
  const { config } = await import('../config.js');
  const dbPath = config.sqlite.dbPath;
  if (!dbPath) {
    disabled = true;
    return null;
  }

  if (!Database) {
    try {
      const mod = await import('better-sqlite3');
      Database = mod.default;
    } catch (err) {
      console.warn(
        '[sqlite] better-sqlite3 module not available; running without DB index. ' +
          `(${err.message})`
      );
      disabled = true;
      return null;
    }
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let db;
  try {
    // The native binding load happens here, not at import. If the prebuilt
    // binary is missing for this platform and source build also failed,
    // this is where it surfaces — degrade gracefully rather than crashing.
    db = new Database(dbPath);
  } catch (err) {
    console.warn(
      '[sqlite] Failed to open database; running without DB index. ' +
        `(${err.message})`
    );
    disabled = true;
    return null;
  }
  // PRAGMA tuning: WAL is the right choice for our access pattern (long
  // reads from the UI, occasional writes from enrichment/validation runs).
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  migrate(db);
  dbInstance = db;
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
    INSERT OR IGNORE INTO schema_version (version) VALUES (1);

    CREATE TABLE IF NOT EXISTS csv_runs (
      filename       TEXT PRIMARY KEY,
      run_id         TEXT NOT NULL,
      source         TEXT NOT NULL,           -- 'enrich' | 'validate'
      created_at     TEXT NOT NULL,           -- ISO timestamp
      processed      INTEGER,
      succeeded      INTEGER,
      failed         INTEGER,
      ai_provider    TEXT,
      ai_model       TEXT,
      summary_json   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_csv_runs_created
      ON csv_runs(created_at DESC);

    CREATE TABLE IF NOT EXISTS enrich_rows (
      filename       TEXT NOT NULL,
      abs_id         TEXT NOT NULL,
      title          TEXT,
      author         TEXT,
      series         TEXT,
      genres         TEXT,                    -- pipe-delimited (matches CSV)
      tag_count      INTEGER,
      has_description INTEGER,                -- 0/1
      steps_failed   TEXT,                    -- pipe-delimited
      row_json       TEXT NOT NULL,           -- full row, exploded arrays
      PRIMARY KEY (filename, abs_id),
      FOREIGN KEY (filename) REFERENCES csv_runs(filename) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_enrich_rows_abs
      ON enrich_rows(abs_id);

    CREATE TABLE IF NOT EXISTS validation_issues (
      filename       TEXT NOT NULL,
      abs_id         TEXT NOT NULL,
      title          TEXT,
      author         TEXT,
      issue_type     TEXT NOT NULL,
      severity       TEXT NOT NULL,           -- 'Error' | 'Warning' | 'Info'
      field          TEXT,
      value          TEXT,
      suggested_value TEXT,
      message        TEXT,
      PRIMARY KEY (filename, abs_id, issue_type),
      FOREIGN KEY (filename) REFERENCES csv_runs(filename) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_validation_type
      ON validation_issues(issue_type);
    CREATE INDEX IF NOT EXISTS idx_validation_severity
      ON validation_issues(severity);
  `);
}

// ----------------------------------------------------------------------------
// Public helpers. All accept a `db` arg from getDb(); callers handle the null
// case by falling back to filesystem scans.
// ----------------------------------------------------------------------------

export function upsertRun(db, run) {
  if (!db) return;
  db.prepare(
    `INSERT INTO csv_runs (filename, run_id, source, created_at, processed, succeeded, failed, ai_provider, ai_model, summary_json)
     VALUES (@filename, @run_id, @source, @created_at, @processed, @succeeded, @failed, @ai_provider, @ai_model, @summary_json)
     ON CONFLICT(filename) DO UPDATE SET
       run_id = excluded.run_id,
       source = excluded.source,
       created_at = excluded.created_at,
       processed = excluded.processed,
       succeeded = excluded.succeeded,
       failed = excluded.failed,
       ai_provider = excluded.ai_provider,
       ai_model = excluded.ai_model,
       summary_json = excluded.summary_json`
  ).run({
    filename: run.filename,
    run_id: run.runId || run.run_id || run.filename,
    source: run.source || 'enrich',
    created_at: run.createdAt || new Date().toISOString(),
    processed: run.processed ?? null,
    succeeded: run.succeeded ?? null,
    failed: run.failed ?? null,
    ai_provider: run.ai?.provider ?? run.ai_provider ?? null,
    ai_model: run.ai?.model ?? run.ai_model ?? null,
    summary_json: JSON.stringify(run),
  });
}

export function insertEnrichRow(db, filename, row) {
  if (!db) return;
  db.prepare(
    `INSERT INTO enrich_rows (filename, abs_id, title, author, series, genres, tag_count, has_description, steps_failed, row_json)
     VALUES (@filename, @abs_id, @title, @author, @series, @genres, @tag_count, @has_description, @steps_failed, @row_json)
     ON CONFLICT(filename, abs_id) DO UPDATE SET
       title = excluded.title,
       author = excluded.author,
       series = excluded.series,
       genres = excluded.genres,
       tag_count = excluded.tag_count,
       has_description = excluded.has_description,
       steps_failed = excluded.steps_failed,
       row_json = excluded.row_json`
  ).run({
    filename,
    abs_id: row.abs_id,
    title: row.original_title || '',
    author: row.original_author || '',
    series: row.original_series || '',
    genres: Array.isArray(row.genres) ? row.genres.join('|') : row.genres || '',
    tag_count: Array.isArray(row.tags) ? row.tags.length : 0,
    has_description: row.description && String(row.description).length > 0 ? 1 : 0,
    steps_failed: Array.isArray(row.steps_failed)
      ? row.steps_failed.join('|')
      : row.steps_failed || '',
    row_json: JSON.stringify(row),
  });
}

export function insertValidationIssues(db, filename, issues) {
  if (!db || issues.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO validation_issues
       (filename, abs_id, title, author, issue_type, severity, field, value, suggested_value, message)
     VALUES (@filename, @abs_id, @title, @author, @issue_type, @severity, @field, @value, @suggested_value, @message)
     ON CONFLICT(filename, abs_id, issue_type) DO UPDATE SET
       severity = excluded.severity,
       field = excluded.field,
       value = excluded.value,
       suggested_value = excluded.suggested_value,
       message = excluded.message`
  );
  const tx = db.transaction((rows) => {
    for (const r of rows) stmt.run(r);
  });
  tx(
    issues.map((i) => ({
      filename,
      abs_id: i.abs_id,
      title: i.title || '',
      author: i.author || '',
      issue_type: i.issue_type,
      severity: i.severity,
      field: i.field || null,
      value: i.value == null ? null : String(i.value),
      suggested_value: i.suggested_value == null ? null : String(i.suggested_value),
      message: i.message || '',
    }))
  );
}

/**
 * List CSV runs from the index. Much faster than filesystem scan when there
 * are many files. Falls back to FS scan in csvStore.js when DB is disabled.
 */
export function listRuns(db, { source } = {}) {
  if (!db) return null;
  const where = source ? 'WHERE source = ?' : '';
  const args = source ? [source] : [];
  return db
    .prepare(
      `SELECT filename, run_id, source, created_at, processed, succeeded, failed,
              ai_provider, ai_model, summary_json
       FROM csv_runs
       ${where}
       ORDER BY created_at DESC`
    )
    .all(...args)
    .map((r) => ({
      ...r,
      summary: r.summary_json ? safeParse(r.summary_json) : null,
    }));
}

export function getEnrichRow(db, filename, absId) {
  if (!db) return null;
  const row = db
    .prepare(`SELECT row_json FROM enrich_rows WHERE filename = ? AND abs_id = ?`)
    .get(filename, absId);
  return row ? safeParse(row.row_json) : null;
}

export function getValidationIssues(db, { filename, absId, severity, issueType } = {}) {
  if (!db) return [];
  const conds = [];
  const args = [];
  if (filename) {
    conds.push('filename = ?');
    args.push(filename);
  }
  if (absId) {
    conds.push('abs_id = ?');
    args.push(absId);
  }
  if (severity) {
    conds.push('severity = ?');
    args.push(severity);
  }
  if (issueType) {
    conds.push('issue_type = ?');
    args.push(issueType);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT filename, abs_id, title, author, issue_type, severity, field, value, suggested_value, message
       FROM validation_issues ${where} ORDER BY severity DESC, abs_id`
    )
    .all(...args);
}

export function deleteRun(db, filename) {
  if (!db) return;
  // FK cascade handles enrich_rows + validation_issues.
  db.prepare(`DELETE FROM csv_runs WHERE filename = ?`).run(filename);
}

/**
 * Wholesale replace validation issues for a filename. Used at the start of a
 * validation run so re-runs don't accumulate stale rows.
 */
export function clearValidationIssues(db, filename) {
  if (!db) return;
  db.prepare(`DELETE FROM validation_issues WHERE filename = ?`).run(filename);
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
