// src/components/EnrichPane.jsx
//
// Pane 1 of 2. Workflow:
//   1. On mount, hit /api/abs/items (SSE) to populate the book list.
//   2. User filters and selects books.
//   3. Click "Run enrichment" → POST /api/enrich (SSE) with the abs_ids.
//   4. Stream progress; on `done`, surface the CSV filename so the user
//      can hop to the Push pane.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play, Square, RotateCw, Search, CheckSquare, Square as SquareIcon, Filter,
} from 'lucide-react';
import { openSseGet, openSsePost } from '../lib/api.js';
import { useToast } from './Toast.jsx';

export function EnrichPane({ onJumpToCsv }) {
  const toast = useToast();

  // ---- Library state ----
  const [books, setBooks] = useState([]);
  const [libraryId, setLibraryId] = useState(null);
  const [libProgress, setLibProgress] = useState({ current: 0, total: 0 });
  const [loadingLib, setLoadingLib] = useState(false);
  const libStreamRef = useRef(null);

  // ---- UI state ----
  const [query, setQuery] = useState('');
  const [onlyMissingDesc, setOnlyMissingDesc] = useState(false);
  const [selected, setSelected] = useState(() => new Set());

  // ---- Run state ----
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState({
    csvFilename: null,
    runId: null,
    completed: 0,
    total: 0,
    succeeded: 0,
    failed: 0,
    log: [], // newest first
    finalSummary: null,
  });
  const runStreamRef = useRef(null);

  // ---- Library load ----
  const loadLibrary = useCallback(() => {
    if (libStreamRef.current) {
      libStreamRef.current.cancel();
      libStreamRef.current = null;
    }
    setLoadingLib(true);
    setBooks([]);
    setLibProgress({ current: 0, total: 0 });

    const stream = openSseGet('/api/abs/items', {
      start: ({ libraryId }) => setLibraryId(libraryId),
      page: ({ books: pagebooks }) => {
        // Append each page as it arrives — never hold the full list in one shot.
        setBooks((prev) => [...prev, ...pagebooks]);
      },
      progress: ({ current, total }) => setLibProgress({ current, total }),
      done: ({ libraryId, total }) => {
        setLibraryId(libraryId);
        setLoadingLib(false);
        toast.success(`Loaded ${total} books from ABS`);
      },
      error: ({ message }) => {
        setLoadingLib(false);
        toast.error(`Library load failed: ${message}`);
      },
    });
    stream.promise.catch((err) => {
      setLoadingLib(false);
      toast.error(`Library load failed: ${err.message}`);
    });
    libStreamRef.current = stream;
  }, [toast]);

  useEffect(() => {
    loadLibrary();
    return () => libStreamRef.current?.cancel();
  }, [loadLibrary]);

  // ---- Filtering ----
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return books.filter((b) => {
      if (onlyMissingDesc && b.description && b.description.length > 50) return false;
      if (!q) return true;
      return (
        b.title?.toLowerCase().includes(q) ||
        b.author?.toLowerCase().includes(q) ||
        b.series?.toLowerCase().includes(q)
      );
    });
  }, [books, query, onlyMissingDesc]);

  const toggleOne = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const selectAll = () => setSelected(new Set(filtered.map((b) => b.abs_id)));
  const clearSelection = () => setSelected(new Set());

  // ---- Run enrichment ----
  const startRun = useCallback(() => {
    if (running || selected.size === 0) return;
    setRunning(true);
    setRun({
      csvFilename: null,
      runId: null,
      completed: 0,
      total: selected.size,
      succeeded: 0,
      failed: 0,
      log: [],
      finalSummary: null,
    });

    const log = (msg, kind = 'info') =>
      setRun((s) => ({ ...s, log: [{ ts: Date.now(), msg, kind }, ...s.log].slice(0, 200) }));

    const stream = openSsePost(
      '/api/enrich',
      { abs_ids: Array.from(selected) },
      {
        start: ({ count }) => log(`Starting enrichment for ${count} books`),
        phase: ({ phase, total }) => log(`Phase: ${phase}${total ? ` (${total})` : ''}`),
        csv_opened: ({ filename, runId }) =>
          setRun((s) => ({ ...s, csvFilename: filename, runId })),
        warn: ({ message }) => log(message, 'warn'),
        book_start: ({ title }) => log(`→ ${title}`),
        book_done: ({ title, steps_failed }) =>
          log(
            `✓ ${title}${steps_failed?.length ? ` (skipped: ${steps_failed.join(', ')})` : ''}`,
            'ok'
          ),
        book_error: ({ title, message }) => log(`✗ ${title}: ${message}`, 'err'),
        progress: ({ current, total }) =>
          setRun((s) => ({ ...s, completed: current, total })),
        done: (summary) => {
          setRun((s) => ({
            ...s,
            finalSummary: summary,
            succeeded: summary.succeeded,
            failed: summary.failed,
          }));
          setRunning(false);
          toast.success(
            `Enrichment done: ${summary.succeeded} ok, ${summary.failed} failed → ${summary.filename}`
          );
        },
        error: ({ message }) => {
          log(`ERROR: ${message}`, 'err');
          toast.error(`Enrichment failed: ${message}`);
          setRunning(false);
        },
      }
    );
    stream.promise.catch((err) => {
      if (err.name !== 'AbortError') {
        log(`Stream error: ${err.message}`, 'err');
        toast.error(err.message);
      }
      setRunning(false);
    });
    runStreamRef.current = stream;
  }, [running, selected, toast]);

  const cancelRun = () => {
    runStreamRef.current?.cancel();
    setRunning(false);
    toast.warn('Enrichment cancelled (rows already written are saved).');
  };

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-neutral-800 bg-neutral-925 px-3 py-2">
        <div className="relative">
          <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-neutral-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by title, author, series…"
            className="w-72 rounded border border-neutral-800 bg-neutral-900 py-1 pl-7 pr-2 text-sm text-neutral-200 placeholder:text-neutral-500 focus:border-blue-700 focus:outline-none"
          />
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-neutral-300">
          <input
            type="checkbox"
            checked={onlyMissingDesc}
            onChange={(e) => setOnlyMissingDesc(e.target.checked)}
            className="accent-blue-500"
          />
          <Filter size={12} /> Only books missing descriptions
        </label>

        <span className="ml-2 text-xs text-neutral-500">
          {filtered.length} shown · {selected.size} selected · {books.length} total
          {libraryId ? <> · lib <span className="font-mono text-neutral-400">{libraryId.slice(0, 8)}…</span></> : null}
        </span>

        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={selectAll}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
          >
            <CheckSquare size={12} /> Select filtered
          </button>
          <button
            onClick={clearSelection}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
          >
            <SquareIcon size={12} /> Clear
          </button>
          <button
            onClick={loadLibrary}
            disabled={loadingLib}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800 disabled:opacity-50"
          >
            <RotateCw size={12} className={loadingLib ? 'animate-spin' : ''} /> Reload
          </button>
          {running ? (
            <button
              onClick={cancelRun}
              className="inline-flex items-center gap-1 rounded border border-red-900 bg-red-950 px-2 py-1 text-xs text-red-200 hover:bg-red-900"
            >
              <Square size={12} /> Stop
            </button>
          ) : (
            <button
              onClick={startRun}
              disabled={selected.size === 0}
              className="inline-flex items-center gap-1 rounded border border-blue-700 bg-blue-900/60 px-3 py-1 text-xs font-medium text-blue-100 hover:bg-blue-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play size={12} /> Enrich {selected.size || ''}
            </button>
          )}
        </div>
      </div>

      {/* Library load progress */}
      {loadingLib && (
        <div className="border-b border-neutral-800 bg-neutral-925 px-3 py-1.5 text-xs text-neutral-400">
          Fetching from ABS… {libProgress.current}
          {libProgress.total ? ` / ${libProgress.total}` : ''}
        </div>
      )}

      {/* Main grid: book list (left) + run pane (right) */}
      <div className="flex flex-1 min-h-0">
        <BookTable
          books={filtered}
          selected={selected}
          onToggle={toggleOne}
          loading={loadingLib && books.length === 0}
        />
        <RunPanel
          running={running}
          run={run}
          onJumpToCsv={onJumpToCsv}
          totalSelected={selected.size}
        />
      </div>
    </div>
  );
}

function BookTable({ books, selected, onToggle, loading }) {
  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
        Loading library…
      </div>
    );
  }
  if (books.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
        No books match the current filter.
      </div>
    );
  }
  return (
    <div className="flex-1 min-w-0 overflow-auto">
      <table className="w-full border-separate border-spacing-0 text-sm">
        <thead className="sticky top-0 z-10 bg-neutral-950">
          <tr className="text-left text-xs uppercase tracking-wide text-neutral-500">
            <th className="border-b border-neutral-800 px-2 py-1.5 w-8"></th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Title</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Author</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Series</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Desc</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Genres</th>
          </tr>
        </thead>
        <tbody>
          {books.map((b) => {
            const isSel = selected.has(b.abs_id);
            return (
              <tr
                key={b.abs_id}
                onClick={() => onToggle(b.abs_id)}
                className={`cursor-pointer border-b border-neutral-900 hover:bg-neutral-900/50 ${
                  isSel ? 'bg-blue-950/30' : ''
                }`}
              >
                <td className="px-2 py-1.5 text-center">
                  <input
                    type="checkbox"
                    checked={isSel}
                    onChange={() => onToggle(b.abs_id)}
                    onClick={(e) => e.stopPropagation()}
                    className="accent-blue-500"
                  />
                </td>
                <td className="px-2 py-1.5 font-medium text-neutral-100">
                  {b.title}
                  {b.subtitle ? (
                    <span className="ml-1 text-neutral-500">— {b.subtitle}</span>
                  ) : null}
                </td>
                <td className="px-2 py-1.5 text-neutral-300">{b.author}</td>
                <td className="px-2 py-1.5 text-neutral-400">
                  {b.series ? `${b.series}${b.sequence ? ` #${b.sequence}` : ''}` : ''}
                </td>
                <td className="px-2 py-1.5 text-xs">
                  {b.description ? (
                    <span className="text-emerald-400">{b.description.length}c</span>
                  ) : (
                    <span className="text-amber-400">none</span>
                  )}
                </td>
                <td className="px-2 py-1.5 text-xs text-neutral-400">
                  {(b.genres || []).slice(0, 3).join(', ')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RunPanel({ running, run, onJumpToCsv, totalSelected }) {
  return (
    <aside className="flex w-96 shrink-0 flex-col border-l border-neutral-800 bg-neutral-950">
      <div className="border-b border-neutral-800 px-3 py-2 text-xs uppercase tracking-wider text-neutral-500">
        Run
      </div>

      <div className="px-3 py-2 text-sm">
        {!running && !run.finalSummary && (
          <div className="text-neutral-500">
            {totalSelected === 0
              ? 'Select books on the left, then click Enrich.'
              : `${totalSelected} book${totalSelected === 1 ? '' : 's'} ready to enrich.`}
          </div>
        )}

        {(running || run.total > 0) && (
          <>
            <ProgressBar current={run.completed} total={run.total} />
            <div className="mt-1 flex justify-between text-xs text-neutral-400">
              <span>
                {run.completed} / {run.total}
                {run.failed > 0 ? <span className="text-red-400"> · {run.failed} failed</span> : null}
              </span>
              {run.csvFilename ? (
                <span className="font-mono text-neutral-300">{run.csvFilename}</span>
              ) : null}
            </div>
          </>
        )}

        {run.finalSummary && (
          <div className="mt-3 rounded border border-emerald-900 bg-emerald-950/30 p-2 text-xs">
            <div className="font-semibold text-emerald-200">
              Run complete · {run.finalSummary.succeeded} ok · {run.finalSummary.failed} failed
            </div>
            <div className="mt-0.5 text-neutral-400">
              CSV saved as <span className="font-mono text-neutral-200">{run.finalSummary.filename}</span>
            </div>
            <button
              onClick={() => onJumpToCsv?.(run.finalSummary.filename)}
              className="mt-2 inline-flex items-center gap-1 rounded border border-blue-700 bg-blue-900/60 px-2 py-0.5 text-blue-100 hover:bg-blue-900"
            >
              Open in Push pane →
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-auto border-t border-neutral-800">
        <div className="px-3 py-2 text-xs uppercase tracking-wider text-neutral-500">Log</div>
        <ul className="divide-y divide-neutral-900 text-xs">
          {run.log.length === 0 && (
            <li className="px-3 py-2 text-neutral-600">No activity yet.</li>
          )}
          {run.log.map((entry, i) => (
            <li
              key={i}
              className={`px-3 py-1 ${
                entry.kind === 'err'
                  ? 'text-red-300'
                  : entry.kind === 'warn'
                  ? 'text-amber-300'
                  : entry.kind === 'ok'
                  ? 'text-emerald-300'
                  : 'text-neutral-300'
              }`}
            >
              {entry.msg}
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

function ProgressBar({ current, total }) {
  const pct = total ? Math.min(100, Math.round((current / total) * 100)) : 0;
  return (
    <div className="h-1.5 w-full rounded bg-neutral-900 overflow-hidden">
      <div
        className="h-full bg-blue-600 transition-all"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
