// server/routes/validate.js
//
// POST /api/validate
//
// Body:
//   { abs_ids?: string[]  // optional subset; empty/omitted = whole library }
//
// Streams SSE progress and:
//   - Writes a CSV file `validate-...csv` with one row PER ISSUE (not per
//     book), so the user can audit and triage in any spreadsheet.
//   - Populates the SQLite `validation_issues` table for instant filtering
//     in the Validate pane (by severity, issue_type, etc.).
//
// No AI. No PATCH. Pure scan.
//
// POST /api/validate/fix
//
// Body:
//   {
//     filename: string,            // a validate-*.csv to read fixable issues from
//     abs_ids?: string[],          // optional subset
//     issue_types?: string[],      // optional filter ("only fix ALL CAPS authors")
//   }
//
// Reads the validation CSV, identifies issues with a non-empty
// `suggested_value`, fetches each affected book's current ABS state, and
// writes a new CSV (`fix-...csv`, source='fix') with the corrected values
// in the title/author/series columns. The user then opens that CSV in the
// Push pane (which auto-detects fix-source files and pre-toggles the right
// fields) and pushes it like any other run.
//
// We deliberately don't push directly: the user gets to review and dry-run
// the same way they would for any push.

import { Router } from 'express';
import { resolveLibraryId, listAllItems, absItemToBook, getItem } from '../lib/absClient.js';
import { validateBook } from '../lib/validation.js';
import { newRunId, dataDir, openWriter, writeSummary, readCsv } from '../lib/csvStore.js';
import { createSse } from '../lib/sse.js';
import { stringify } from 'csv-stringify';
import fs from 'node:fs';
import path from 'node:path';
import {
  getDb,
  upsertRun,
  clearValidationIssues,
  insertValidationIssues,
} from '../lib/sqliteStore.js';

export const validateRouter = Router();

const ISSUE_CSV_COLUMNS = [
  'abs_id',
  'title',
  'author',
  'issue_type',
  'severity',
  'field',
  'value',
  'suggested_value',
  'message',
  'validated_at',
];

validateRouter.post('/', async (req, res) => {
  const sse = createSse(req, res);
  try {
    const { abs_ids: absIds = [] } = req.body || {};

    sse.send('start', { requested: absIds.length || 'all' });
    sse.send('phase', { phase: 'fetch_library' });

    const libraryId = await resolveLibraryId();
    const items = await listAllItems(libraryId);
    let books = items.map(absItemToBook);

    if (Array.isArray(absIds) && absIds.length > 0) {
      const wanted = new Set(absIds);
      books = books.filter((b) => wanted.has(b.abs_id));
    }

    if (books.length === 0) {
      sse.send('error', { message: 'No books to validate.' });
      sse.close();
      return;
    }

    sse.send('phase', { phase: 'validate', total: books.length });

    // ---- Open the issue CSV ----
    const runId = newRunId().replace(/^enrich-/, 'validate-');
    const filename = `${runId}.csv`;
    const fullPath = path.join(dataDir(), filename);
    const stringifier = stringify({ header: true, columns: ISSUE_CSV_COLUMNS, quoted_string: true });
    const fileStream = fs.createWriteStream(fullPath, { flags: 'w' });
    stringifier.pipe(fileStream);
    sse.send('csv_opened', { filename, runId });

    const db = await getDb();
    if (db) {
      try {
        upsertRun(db, {
          filename,
          runId,
          source: 'validate',
          createdAt: new Date().toISOString(),
        });
        clearValidationIssues(db, filename);
      } catch (err) {
        sse.send('warn', { message: `SQLite init failed: ${err.message}` });
      }
    }

    const validatedAt = new Date().toISOString();
    let issuesTotal = 0;
    const severityCounts = { Error: 0, Warning: 0, Info: 0 };
    const typeCounts = {};
    const issueBuffer = [];

    // Flush issues to SQLite in batches to keep the index fresh during the run
    // without making one transaction per issue.
    const flushBatch = () => {
      if (db && issueBuffer.length > 0) {
        try {
          insertValidationIssues(db, filename, issueBuffer);
        } catch (err) {
          sse.send('warn', { message: `SQLite batch failed: ${err.message}` });
        }
        issueBuffer.length = 0;
      }
    };

    for (let i = 0; i < books.length; i++) {
      const book = books[i];
      const issues = validateBook(book);

      for (const issue of issues) {
        issuesTotal++;
        severityCounts[issue.severity] = (severityCounts[issue.severity] || 0) + 1;
        typeCounts[issue.issue_type] = (typeCounts[issue.issue_type] || 0) + 1;

        await new Promise((resolve, reject) => {
          stringifier.write(
            {
              abs_id: issue.abs_id,
              title: issue.title || '',
              author: issue.author || '',
              issue_type: issue.issue_type,
              severity: issue.severity,
              field: issue.field || '',
              value: issue.value == null ? '' : String(issue.value),
              suggested_value: issue.suggested_value == null ? '' : String(issue.suggested_value),
              message: issue.message || '',
              validated_at: validatedAt,
            },
            (err) => (err ? reject(err) : resolve())
          );
        });
        issueBuffer.push(issue);
      }

      if (issueBuffer.length >= 100) flushBatch();

      sse.send('progress', {
        current: i + 1,
        total: books.length,
        issues_so_far: issuesTotal,
      });
    }

    flushBatch();

    await new Promise((resolve, reject) => {
      stringifier.end(() => {
        fileStream.on('finish', resolve);
        fileStream.on('error', reject);
      });
    });

    const summary = {
      runId,
      filename,
      source: 'validate',
      validatedAt,
      books_scanned: books.length,
      issues_found: issuesTotal,
      by_severity: severityCounts,
      by_type: typeCounts,
    };

    if (db) {
      try {
        upsertRun(db, {
          filename,
          runId,
          source: 'validate',
          createdAt: validatedAt,
          processed: books.length,
          succeeded: issuesTotal,
          failed: 0,
          ...summary,
        });
      } catch (err) {
        sse.send('warn', { message: `SQLite summary update failed: ${err.message}` });
      }
    }

    // Sidecar JSON for parity with enrich runs.
    fs.writeFileSync(
      fullPath.replace(/\.csv$/, '.meta.json'),
      JSON.stringify(summary, null, 2)
    );

    sse.send('done', summary);
  } catch (err) {
    sse.send('error', { message: err.message });
  } finally {
    sse.close();
  }
});

/**
 * GET /api/validate/issues?filename=...&severity=...&issue_type=...
 *
 * Query the SQLite index for filtered issue lists. Returns 503 if SQLite is
 * disabled — the CSV is still on disk for manual inspection.
 */
validateRouter.get('/issues', async (req, res) => {
  try {
    const db = await getDb();
    if (!db) {
      return res.status(503).json({
        error: 'SQLite index is disabled. Set SQLITE_DB_PATH to enable filtered queries, or read the CSV directly.',
      });
    }
    const { getValidationIssues } = await import('../lib/sqliteStore.js');
    const issues = getValidationIssues(db, {
      filename: req.query.filename || undefined,
      absId: req.query.abs_id || undefined,
      severity: req.query.severity || undefined,
      issueType: req.query.issue_type || undefined,
    });
    res.json({ issues });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/validate/fix
 *
 * Read fixable issues from a validate-*.csv and write a push-ready fix-*.csv
 * with the suggested corrections applied to title/author/series columns.
 */
validateRouter.post('/fix', async (req, res) => {
  const sse = createSse(req, res);
  try {
    const {
      filename,
      abs_ids: absIds = null,
      issue_types: issueTypes = null,
    } = req.body || {};

    if (!filename) {
      sse.send('error', { message: 'Missing `filename`.' });
      sse.close();
      return;
    }

    // ---- Load the validation CSV ----
    let issueRows;
    try {
      issueRows = await readCsv(filename);
    } catch (err) {
      sse.send('error', { message: `Cannot read ${filename}: ${err.message}` });
      sse.close();
      return;
    }

    // ---- Filter to fixable rows ----
    const wantedAbsIds = Array.isArray(absIds) && absIds.length > 0 ? new Set(absIds) : null;
    const wantedTypes = Array.isArray(issueTypes) && issueTypes.length > 0 ? new Set(issueTypes) : null;

    const fixable = issueRows.filter((r) => {
      const sv = (r.suggested_value || '').trim();
      if (!sv) return false;
      if (wantedAbsIds && !wantedAbsIds.has(r.abs_id)) return false;
      if (wantedTypes && !wantedTypes.has(r.issue_type)) return false;
      return true;
    });

    if (fixable.length === 0) {
      sse.send('error', {
        message: 'No fixable issues found (no rows have a suggested_value, or all were filtered out).',
      });
      sse.close();
      return;
    }

    // ---- Group by book: one output CSV row per affected abs_id ----
    // A single book might have both ALL CAPS title + ALL CAPS author. We
    // collect every fixable issue per book and apply them all to one row.
    const byBook = new Map();
    for (const r of fixable) {
      if (!byBook.has(r.abs_id)) byBook.set(r.abs_id, []);
      byBook.get(r.abs_id).push(r);
    }

    sse.send('start', {
      source_file: filename,
      books: byBook.size,
      issues: fixable.length,
    });
    sse.send('phase', { phase: 'apply_fixes', total: byBook.size });

    // ---- Open the fix CSV ----
    // Re-use openWriter so this CSV gets indexed in SQLite and shows up in
    // the file list with source='fix'. The schema is the standard
    // CSV_COLUMNS — only the original_* fields are populated; description /
    // genres / tags stay blank so a default-toggled push doesn't overwrite
    // them.
    const fixRunId = newRunId().replace(/^enrich-/, 'fix-');
    const writer = openWriter({ runId: fixRunId, source: 'fix' });
    sse.send('csv_opened', { filename: writer.filename, runId: fixRunId });

    let succeeded = 0;
    let failed = 0;
    let processed = 0;
    const fixedAt = new Date().toISOString();

    for (const [absId, issues] of byBook.entries()) {
      processed++;
      sse.send('progress', { current: processed, total: byBook.size, abs_id: absId });

      // ---- Fetch current ABS state so unaffected fields aren't nulled ----
      // We need the current title/author/series/sequence as a base, then
      // overwrite only the fields with suggested fixes.
      let currentBook;
      try {
        const item = await getItem(absId);
        currentBook = absItemToBook(item);
      } catch (err) {
        failed++;
        sse.send('row_error', { abs_id: absId, message: `ABS fetch failed: ${err.message}` });
        continue;
      }

      // ---- Apply each suggested fix ----
      const patched = {
        title: currentBook.title || '',
        author: currentBook.author || '',
        series: currentBook.series || '',
        sequence: currentBook.sequence == null ? '' : String(currentBook.sequence),
      };
      const appliedTypes = [];
      for (const iss of issues) {
        const field = (iss.field || '').trim();
        const sv = (iss.suggested_value || '').trim();
        if (!sv) continue;

        // Map issue field → CSV column. Only title/author/series/sequence
        // are pushable via the series toggle; descriptions and genres
        // belong to the AI enrichment pipeline, not this fix flow.
        if (field === 'title' || field === 'author' || field === 'series' || field === 'sequence') {
          patched[field] = sv;
          appliedTypes.push(iss.issue_type);
        }
      }

      if (appliedTypes.length === 0) {
        sse.send('row_skipped', { abs_id: absId, reason: 'no fixable fields' });
        continue;
      }

      // ---- Write the fix row ----
      try {
        await writer.append({
          abs_id: absId,
          original_title: patched.title,
          original_author: patched.author,
          original_series: patched.series,
          original_sequence: patched.sequence,
          // Leave all enrichment-specific fields blank so the user's
          // default Push-pane field toggles (description/genres/tags ON)
          // can be safely flipped OFF without losing real data — and the
          // PushPane's fix-source detection auto-flips them off anyway.
          genres: [],
          tags: [],
          themes: [],
          tropes: [],
          age_category: '',
          content_rating: '',
          intended_for_kids: '',
          description: '',
          description_action: '',
          dna_json: '',
          steps_run: ['fix-from-validation'],
          steps_failed: [],
          errors: [],
          enriched_at: fixedAt,
          ai_provider: '',
          ai_model: '',
        });
        succeeded++;
        sse.send('row_done', { abs_id: absId, applied: appliedTypes });
      } catch (err) {
        failed++;
        sse.send('row_error', { abs_id: absId, message: err.message });
      }
    }

    const summary = {
      runId: fixRunId,
      filename: writer.filename,
      source: 'fix',
      source_file: filename,
      fixedAt,
      books_processed: processed,
      succeeded,
      failed,
      requested_issues: fixable.length,
    };

    await writer.end({
      processed,
      succeeded,
      failed,
      ...summary,
    });
    await writeSummary(writer.filename, summary);

    sse.send('done', summary);
  } catch (err) {
    sse.send('error', { message: err.message });
  } finally {
    sse.close();
  }
});
