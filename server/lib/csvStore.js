// server/lib/csvStore.js
//
// Persistent CSV storage for enrichment results. All files live under
// config.dataDir (e.g. /data inside the container, mounted as a volume).
//
// We deliberately keep the CSV self-describing and stable:
//   - One row per book.
//   - Multi-value fields (genres, tags, etc.) are pipe-delimited inside the
//     cell, e.g. "Fantasy|Adventure". Pipes are exceedingly rare in real book
//     metadata; commas are not, so a delimiter inside a quoted CSV cell would
//     work but is harder to skim by eye. The push side splits on `|`.
//   - dna_json holds the raw DNA blob as a JSON string so it round-trips
//     losslessly even if the column structure evolves.
//
// Filename layout:
//   <DATA_DIR>/<run_id>.csv
//   where run_id = enrich-YYYYMMDD-HHmmss-<random4>
//
// Optionally a sidecar ".meta.json" stores a summary (timestamps, model, etc.)
// for the UI to display. Not required for round-tripping.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'csv-stringify';
import { parse } from 'csv-parse/sync';

import { config } from '../config.js';
import {
  getDb,
  upsertRun,
  insertEnrichRow,
  listRuns,
  deleteRun,
} from './sqliteStore.js';

// Stable column order. Adding a column at the END is backward-compatible;
// reordering or removing is not.
export const CSV_COLUMNS = [
  'abs_id',
  'original_title',
  'original_author',
  'original_series',
  'original_sequence',
  'genres', // pipe-delimited
  'tags', // pipe-delimited
  'themes', // pipe-delimited
  'tropes', // pipe-delimited
  'age_category',
  'content_rating',
  'intended_for_kids',
  'description',
  'description_action',
  'dna_json', // raw JSON
  'steps_run', // pipe-delimited
  'steps_failed', // pipe-delimited
  'errors', // pipe-delimited
  'enriched_at',
  'ai_provider',
  'ai_model',
];

// Which columns hold pipe-delimited multi-values.
const ARRAY_COLUMNS = new Set([
  'genres',
  'tags',
  'themes',
  'tropes',
  'steps_run',
  'steps_failed',
  'errors',
]);

function ensureDataDir() {
  fs.mkdirSync(config.dataDir, { recursive: true });
}

function rowToCsvRecord(row) {
  const out = {};
  for (const col of CSV_COLUMNS) {
    let v = row[col];
    if (v === undefined || v === null) v = '';
    if (ARRAY_COLUMNS.has(col)) {
      v = Array.isArray(v) ? v.join('|') : String(v);
    } else if (typeof v !== 'string') {
      v = String(v);
    }
    out[col] = v;
  }
  return out;
}

function csvRecordToRow(rec) {
  // Iterate the actual columns present in the file, not a hardcoded list.
  // Validation CSVs (`validate-*.csv`) have a different column set than
  // enrichment CSVs, and external tools might add columns we don't know
  // about. Pipe-splitting still only applies to columns we *know* are
  // arrays — unknown columns pass through as raw strings.
  const out = {};
  for (const col of Object.keys(rec)) {
    const raw = rec[col] ?? '';
    if (ARRAY_COLUMNS.has(col)) {
      out[col] = raw === '' ? [] : raw.split('|');
    } else {
      out[col] = raw;
    }
  }
  return out;
}

/** Generate a new run ID like "enrich-20260428-153012-a1b2". */
export function newRunId() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `enrich-${stamp}-${rand}`;
}

// Refuse anything that could escape the data dir.
function safeFilename(name) {
  if (typeof name !== 'string') throw new Error('Filename must be a string');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`Invalid filename: ${name}`);
  }
  if (!name.endsWith('.csv')) throw new Error('Filename must end in .csv');
  return name;
}

function csvPath(filename) {
  const safe = safeFilename(filename);
  const full = path.resolve(config.dataDir, safe);
  // Defense in depth: confirm the resolved path is still inside dataDir.
  if (!full.startsWith(path.resolve(config.dataDir) + path.sep)) {
    throw new Error('Path traversal detected');
  }
  return full;
}

/**
 * Open a streaming CSV writer. The caller calls `.append(row)` for each book
 * as it finishes enriching, and `.end()` when done. This way a long enrichment
 * run is durable: even if the process dies mid-batch, the rows already written
 * are safe on disk.
 *
 * If SQLite indexing is enabled, each appended row is also indexed in
 * real-time so the UI sees partial results during long runs.
 *
 * @param {object} [opts]
 * @param {string} [opts.runId]
 * @param {string} [opts.source='enrich']  - 'enrich' or 'validate'
 * @returns {{ filename: string, append: (row: object) => Promise<void>, end: (summary?: object) => Promise<void> }}
 */
export function openWriter({ runId = newRunId(), source = 'enrich' } = {}) {
  ensureDataDir();
  const filename = `${runId}.csv`;
  const fullPath = csvPath(filename);

  const stringifier = stringify({
    header: true,
    columns: CSV_COLUMNS,
    quoted_string: true, // descriptions and DNA JSON contain commas
  });
  const fileStream = fs.createWriteStream(fullPath, { flags: 'w' });
  stringifier.pipe(fileStream);

  // Promise the DB once, lazily — getDb is async because of dynamic import.
  const dbPromise = getDb();

  // Create the run row immediately so partial runs show up in listings.
  // We backfill processed/succeeded/failed in `end()`.
  dbPromise.then((db) => {
    if (!db) return;
    upsertRun(db, {
      filename,
      runId,
      source,
      createdAt: new Date().toISOString(),
    });
  });

  return {
    filename,
    runId,
    fullPath,
    async append(row) {
      await new Promise((resolve, reject) => {
        stringifier.write(rowToCsvRecord(row), (err) => (err ? reject(err) : resolve()));
      });
      const db = await dbPromise;
      if (db) {
        try {
          insertEnrichRow(db, filename, row);
        } catch (err) {
          // Indexing failures shouldn't kill the run.
          console.warn(`[sqlite] insertEnrichRow failed for ${row.abs_id}:`, err.message);
        }
      }
    },
    end(summary = null) {
      return new Promise((resolve, reject) => {
        stringifier.end(async () => {
          fileStream.on('finish', async () => {
            if (summary) {
              const db = await dbPromise;
              if (db) {
                try {
                  upsertRun(db, { filename, runId, source, ...summary });
                } catch (err) {
                  console.warn('[sqlite] upsertRun on end failed:', err.message);
                }
              }
            }
            resolve();
          });
          fileStream.on('error', reject);
        });
      });
    },
  };
}

/** Write a sidecar JSON summary alongside the CSV. */
export async function writeSummary(filename, summary) {
  const fullPath = csvPath(filename).replace(/\.csv$/, '.meta.json');
  await fsp.writeFile(fullPath, JSON.stringify(summary, null, 2), 'utf8');
}

/** List all CSV runs. Uses SQLite index when available, falls back to FS scan. */
export async function listCsvFiles() {
  ensureDataDir();
  const db = await getDb();

  if (db) {
    // Fast path: index already knows row counts (via summary), creation time,
    // and run metadata. We still stat each file for size/mtime since those
    // can drift if a user edits the CSV by hand.
    const runs = listRuns(db);
    if (runs && runs.length > 0) {
      const rows = [];
      for (const r of runs) {
        const full = csvPath(r.filename);
        let stat = null;
        try {
          stat = await fsp.stat(full);
        } catch {
          // CSV was deleted out from under us — skip and let a future
          // cleanup pass remove the index entry.
          continue;
        }
        rows.push({
          filename: r.filename,
          source: r.source,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          rows: r.processed ?? null,
          succeeded: r.succeeded ?? null,
          failed: r.failed ?? null,
          summary: r.summary,
        });
      }
      return rows;
    }
    // Fall through to FS scan if index is empty (e.g. first run after enabling).
  }

  // Filesystem fallback.
  const entries = await fsp.readdir(config.dataDir);
  const csvs = entries.filter((n) => n.endsWith('.csv'));

  const rows = [];
  for (const name of csvs) {
    const full = csvPath(name);
    let stat, summary, rowCount;
    try {
      stat = await fsp.stat(full);
    } catch {
      continue;
    }
    const metaPath = full.replace(/\.csv$/, '.meta.json');
    try {
      summary = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
    } catch {
      summary = null;
    }
    try {
      const text = await fsp.readFile(full, 'utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      rowCount = Math.max(0, lines.length - 1);
    } catch {
      rowCount = null;
    }
    rows.push({
      filename: name,
      source: summary?.source || 'enrich',
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      rows: rowCount,
      summary,
    });
  }
  rows.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return rows;
}

/** Read a CSV back into row objects (with array fields un-piped). */
export async function readCsv(filename) {
  const text = await fsp.readFile(csvPath(filename), 'utf8');
  const records = parse(text, { columns: true, skip_empty_lines: true, trim: false });
  return records.map(csvRecordToRow);
}

/** Permanently delete a CSV (and its sidecar + index entries). */
export async function deleteCsv(filename) {
  const full = csvPath(filename);
  await fsp.rm(full, { force: true });
  await fsp.rm(full.replace(/\.csv$/, '.meta.json'), { force: true });
  const db = await getDb();
  if (db) {
    try {
      deleteRun(db, filename);
    } catch (err) {
      console.warn('[sqlite] deleteRun failed:', err.message);
    }
  }
}

export function dataDir() {
  ensureDataDir();
  return config.dataDir;
}
