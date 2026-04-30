// src/components/PushPane.jsx
//
// Pane 2 of 2. Workflow:
//   1. List CSVs in /data via GET /api/csv.
//   2. Pick one → GET /api/csv/:filename to load rows.
//   3. Toggle field flags (description / genres / tags / series).
//   4. Optional dry run, then real push via POST /api/push/:filename (SSE).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Trash2, RotateCw, Upload, FlaskConical, FileText, ChevronRight,
  CheckSquare, Square as SquareIcon, Square, GitCompare,
} from 'lucide-react';
import { apiDelete, apiGet, openSsePost } from '../lib/api.js';
import { useToast } from './Toast.jsx';
import { DiffModal } from './DiffModal.jsx';

const DEFAULT_FIELDS = {
  description: true,
  genres: true,
  tags: true,
  series: false,
};

export function PushPane({ jumpFilename, onJumped }) {
  const toast = useToast();

  // ---- File list ----
  const [files, setFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);

  // ---- Selected file + rows ----
  const [activeFile, setActiveFile] = useState(null);
  const [rows, setRows] = useState([]);
  const [rowsLoading, setRowsLoading] = useState(false);

  // ---- Selection within a file ----
  const [selected, setSelected] = useState(() => new Set());
  const [fields, setFields] = useState(DEFAULT_FIELDS);
  const [mergeTags, setMergeTags] = useState(false);

  // ---- Diff modal ----
  const [diffTarget, setDiffTarget] = useState(null); // { filename, absId } | null

  // ---- Push state ----
  const [pushing, setPushing] = useState(false);
  const [pushRun, setPushRun] = useState({
    completed: 0,
    total: 0,
    succeeded: 0,
    failed: 0,
    log: [],
    finalSummary: null,
    dryRunPayloads: [],
  });
  const pushStreamRef = useRef(null);

  const refresh = useCallback(async () => {
    setFilesLoading(true);
    try {
      const { files } = await apiGet('/api/csv');
      // Push pane lists both enrich and fix CSVs (both have the same
      // schema and are pushable). Validation CSVs (one-row-per-issue)
      // belong to the Validate pane.
      setFiles(
        files.filter((f) => {
          const src = f.source || 'enrich';
          return src === 'enrich' || src === 'fix';
        })
      );
    } catch (err) {
      toast.error(`Failed to list CSVs: ${err.message}`);
    } finally {
      setFilesLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const openFile = useCallback(
    async (filename) => {
      setActiveFile(filename);
      setRows([]);
      setSelected(new Set());
      setRowsLoading(true);
      setPushRun({ completed: 0, total: 0, succeeded: 0, failed: 0, log: [], finalSummary: null, dryRunPayloads: [] });
      try {
        const { rows } = await apiGet(`/api/csv/${encodeURIComponent(filename)}`);
        setRows(rows);
        setSelected(new Set(rows.map((r) => r.abs_id))); // default = all rows selected

        // Fix-source CSVs only populate title/author/series/sequence — every
        // other field is intentionally blank. Default the toggles to
        // series-only so the user doesn't accidentally null out descriptions
        // and tags by leaving the defaults on. They can still override.
        const meta = files.find((f) => f.filename === filename);
        if (meta?.source === 'fix') {
          setFields({ description: false, genres: false, tags: false, series: true });
        }
      } catch (err) {
        toast.error(`Failed to load CSV: ${err.message}`);
      } finally {
        setRowsLoading(false);
      }
    },
    [toast, files]
  );

  // If the Enrich pane handed us a filename, auto-open it once.
  useEffect(() => {
    if (jumpFilename) {
      openFile(jumpFilename);
      onJumped?.();
    }
  }, [jumpFilename, openFile, onJumped]);

  const deleteFile = async (filename) => {
    if (!confirm(`Delete ${filename}? This cannot be undone.`)) return;
    try {
      await apiDelete(`/api/csv/${encodeURIComponent(filename)}`);
      toast.success(`Deleted ${filename}`);
      if (activeFile === filename) {
        setActiveFile(null);
        setRows([]);
        setSelected(new Set());
      }
      refresh();
    } catch (err) {
      toast.error(`Delete failed: ${err.message}`);
    }
  };

  const toggleRow = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const startPush = useCallback(
    (dryRun) => {
      if (!activeFile || pushing || selected.size === 0) return;
      setPushing(true);
      setPushRun({
        completed: 0,
        total: selected.size,
        succeeded: 0,
        failed: 0,
        log: [],
        finalSummary: null,
        dryRunPayloads: [],
      });
      const log = (msg, kind = 'info') =>
        setPushRun((s) => ({
          ...s,
          log: [{ ts: Date.now(), msg, kind }, ...s.log].slice(0, 200),
        }));

      const stream = openSsePost(
        `/api/push/${encodeURIComponent(activeFile)}`,
        { rowIds: Array.from(selected), fields, dryRun, mergeTags },
        {
          start: ({ total, dryRun, mergeTags }) =>
            log(
              `${dryRun ? 'Dry-run' : 'Push'} starting for ${total} rows${
                mergeTags ? ' (merging tags)' : ''
              }`
            ),
          progress: ({ current, total, title }) => {
            setPushRun((s) => ({ ...s, completed: current, total }));
            if (title) log(`→ ${title}`);
          },
          row_merge: ({ abs_id, current_count, incoming_count, final_count }) =>
            log(`merge ${abs_id}: ${current_count} ABS + ${incoming_count} CSV → ${final_count}`),
          row_done: ({ abs_id }) => {
            setPushRun((s) => ({ ...s, succeeded: s.succeeded + 1 }));
            log(`✓ ${abs_id}`, 'ok');
          },
          row_skipped: ({ abs_id, reason }) =>
            log(`· ${abs_id} skipped (${reason})`, 'warn'),
          row_dryrun: ({ abs_id, payload }) => {
            setPushRun((s) => ({
              ...s,
              succeeded: s.succeeded + 1,
              dryRunPayloads: [...s.dryRunPayloads, { abs_id, payload }].slice(0, 50),
            }));
          },
          row_error: ({ abs_id, message }) => {
            setPushRun((s) => ({ ...s, failed: s.failed + 1 }));
            log(`✗ ${abs_id}: ${message}`, 'err');
          },
          done: (summary) => {
            setPushRun((s) => ({ ...s, finalSummary: summary }));
            setPushing(false);
            const verb = summary.dryRun ? 'Dry-run' : 'Push';
            toast.success(
              `${verb} complete: ${summary.succeeded} ok, ${summary.failed} failed`
            );
          },
          error: ({ message }) => {
            log(`ERROR: ${message}`, 'err');
            toast.error(message);
            setPushing(false);
          },
        }
      );
      stream.promise.catch((err) => {
        if (err.name !== 'AbortError') {
          log(`Stream error: ${err.message}`, 'err');
          toast.error(err.message);
        }
        setPushing(false);
      });
      pushStreamRef.current = stream;
    },
    [activeFile, pushing, selected, fields, mergeTags, toast]
  );

  const cancelPush = () => {
    pushStreamRef.current?.cancel();
    setPushing(false);
    toast.warn('Push cancelled.');
  };

  return (
    <div className="flex h-full">
      {/* Left: file list */}
      <FileList
        files={files}
        active={activeFile}
        loading={filesLoading}
        onOpen={openFile}
        onDelete={deleteFile}
        onRefresh={refresh}
      />

      {/* Center: rows */}
      <div className="flex flex-1 min-w-0 flex-col">
        {!activeFile ? (
          <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
            Pick a CSV on the left.
          </div>
        ) : (
          <RowsView
            filename={activeFile}
            rows={rows}
            loading={rowsLoading}
            selected={selected}
            onToggle={toggleRow}
            onSelectAll={() => setSelected(new Set(rows.map((r) => r.abs_id)))}
            onClear={() => setSelected(new Set())}
            onDiff={(absId) => setDiffTarget({ filename: activeFile, absId })}
          />
        )}
      </div>

      {/* Right: push panel */}
      <PushSidebar
        active={!!activeFile}
        fields={fields}
        setFields={setFields}
        mergeTags={mergeTags}
        setMergeTags={setMergeTags}
        selectedCount={selected.size}
        rowCount={rows.length}
        pushing={pushing}
        run={pushRun}
        onDryRun={() => startPush(true)}
        onPush={() => startPush(false)}
        onCancel={cancelPush}
      />

      {/* Diff overlay */}
      {diffTarget && (
        <DiffModal
          filename={diffTarget.filename}
          absId={diffTarget.absId}
          fields={fields}
          onClose={() => setDiffTarget(null)}
        />
      )}
    </div>
  );
}

function FileList({ files, active, loading, onOpen, onDelete, onRefresh }) {
  return (
    <aside className="flex w-72 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950">
      <div className="flex items-center justify-between border-b border-neutral-800 px-3 py-2">
        <div className="text-xs uppercase tracking-wider text-neutral-500">CSV Files</div>
        <button
          onClick={onRefresh}
          className="rounded border border-neutral-800 bg-neutral-900 p-1 text-neutral-400 hover:bg-neutral-800"
          title="Refresh"
        >
          <RotateCw size={12} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>
      <ul className="flex-1 overflow-auto">
        {files.length === 0 && !loading && (
          <li className="px-3 py-4 text-xs text-neutral-500">
            No CSVs yet. Run an enrichment in the other pane.
          </li>
        )}
        {files.map((f) => {
          const isActive = active === f.filename;
          return (
            <li
              key={f.filename}
              className={`group flex cursor-pointer items-start gap-2 border-b border-neutral-900 px-3 py-2 hover:bg-neutral-900/50 ${
                isActive ? 'bg-blue-950/30' : ''
              }`}
              onClick={() => onOpen(f.filename)}
            >
              <FileText size={14} className="mt-0.5 shrink-0 text-neutral-500" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-mono text-xs text-neutral-200">
                    {f.filename}
                  </span>
                  {f.source === 'fix' && (
                    <span className="shrink-0 rounded border border-amber-800 bg-amber-950/50 px-1 py-0 text-[10px] uppercase text-amber-300">
                      fix
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[11px] text-neutral-500">
                  {f.rows ?? '?'} rows · {formatBytes(f.size)} ·{' '}
                  {new Date(f.mtime).toLocaleString()}
                </div>
                {f.summary && (
                  <div className="mt-0.5 text-[11px] text-neutral-600">
                    {f.summary.succeeded ?? '?'}/{f.summary.processed ?? '?'} ok ·{' '}
                    {f.summary.ai?.model ?? f.summary.source_file ?? '?'}
                  </div>
                )}
              </div>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(f.filename);
                }}
                className="opacity-0 group-hover:opacity-100 hover:text-red-400"
                title="Delete"
              >
                <Trash2 size={12} />
              </button>
              {isActive && <ChevronRight size={12} className="mt-0.5 text-blue-400" />}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

function RowsView({ filename, rows, loading, selected, onToggle, onSelectAll, onClear, onDiff }) {
  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
        Loading {filename}…
      </div>
    );
  }
  return (
    <>
      <div className="flex items-center gap-2 border-b border-neutral-800 bg-neutral-925 px-3 py-2 text-xs">
        <span className="font-mono text-neutral-300">{filename}</span>
        <span className="text-neutral-500">·</span>
        <span className="text-neutral-400">
          {selected.size} / {rows.length} selected
        </span>
        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={onSelectAll}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
          >
            <CheckSquare size={11} /> All
          </button>
          <button
            onClick={onClear}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
          >
            <SquareIcon size={11} /> None
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-sm">
          <thead className="sticky top-0 z-10 bg-neutral-950">
            <tr className="text-left text-xs uppercase tracking-wide text-neutral-500">
              <th className="border-b border-neutral-800 px-2 py-1.5 w-8"></th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Title</th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Author</th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Genres</th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Tags</th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Description</th>
              <th className="border-b border-neutral-800 px-2 py-1.5">Steps</th>
              <th className="border-b border-neutral-800 px-2 py-1.5 w-12"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isSel = selected.has(r.abs_id);
              const failed = r.steps_failed?.length > 0;
              return (
                <tr
                  key={r.abs_id}
                  onClick={() => onToggle(r.abs_id)}
                  className={`cursor-pointer border-b border-neutral-900 hover:bg-neutral-900/50 ${
                    isSel ? 'bg-blue-950/30' : ''
                  } ${failed ? 'border-l-2 border-l-amber-700' : ''}`}
                >
                  <td className="px-2 py-1.5 text-center">
                    <input
                      type="checkbox"
                      checked={isSel}
                      onChange={() => onToggle(r.abs_id)}
                      onClick={(e) => e.stopPropagation()}
                      className="accent-blue-500"
                    />
                  </td>
                  <td className="px-2 py-1.5 font-medium text-neutral-100">
                    {r.original_title}
                  </td>
                  <td className="px-2 py-1.5 text-neutral-300">{r.original_author}</td>
                  <td className="px-2 py-1.5 text-xs text-neutral-400">
                    {(r.genres || []).join(', ')}
                  </td>
                  <td className="px-2 py-1.5 text-xs text-neutral-500">
                    {(r.tags || []).length} tags
                  </td>
                  <td className="px-2 py-1.5 text-xs text-neutral-400 max-w-xs truncate">
                    {r.description}
                  </td>
                  <td className="px-2 py-1.5 text-xs">
                    {(r.steps_run || []).length > 0 && (
                      <span className="text-emerald-400">
                        {(r.steps_run || []).join('+')}
                      </span>
                    )}
                    {failed && (
                      <span className="ml-1 text-amber-400">
                        / {(r.steps_failed || []).join('+')} failed
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDiff?.(r.abs_id);
                      }}
                      className="rounded border border-neutral-800 bg-neutral-900 p-1 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                      title="Compare current ABS state vs this row"
                    >
                      <GitCompare size={12} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function PushSidebar({
  active,
  fields,
  setFields,
  mergeTags,
  setMergeTags,
  selectedCount,
  rowCount,
  pushing,
  run,
  onDryRun,
  onPush,
  onCancel,
}) {
  const FieldToggle = ({ k, label, desc }) => (
    <label className="flex cursor-pointer items-start gap-2 rounded border border-neutral-800 bg-neutral-900 px-2 py-1.5">
      <input
        type="checkbox"
        checked={fields[k]}
        onChange={(e) => setFields((s) => ({ ...s, [k]: e.target.checked }))}
        className="mt-0.5 accent-blue-500"
      />
      <div>
        <div className="text-sm text-neutral-200">{label}</div>
        {desc && <div className="text-xs text-neutral-500">{desc}</div>}
      </div>
    </label>
  );

  return (
    <aside className="flex w-96 shrink-0 flex-col border-l border-neutral-800 bg-neutral-950">
      <div className="border-b border-neutral-800 px-3 py-2 text-xs uppercase tracking-wider text-neutral-500">
        Push to AudiobookShelf
      </div>

      <div className="space-y-2 px-3 py-3">
        <FieldToggle k="description" label="Description" desc="metadata.description" />
        <FieldToggle k="genres" label="Genres" desc="metadata.genres (enforced)" />
        <FieldToggle k="tags" label="Tags" desc="payload.tags (DNA-aware)" />
        <FieldToggle
          k="series"
          label="Title / author / series"
          desc="Off by default — enrichment doesn't touch these."
        />

        <label
          className={`flex cursor-pointer items-start gap-2 rounded border px-2 py-1.5 ${
            fields.tags
              ? 'border-neutral-800 bg-neutral-900'
              : 'border-neutral-900 bg-neutral-925 opacity-50'
          }`}
        >
          <input
            type="checkbox"
            checked={mergeTags}
            disabled={!fields.tags}
            onChange={(e) => setMergeTags(e.target.checked)}
            className="mt-0.5 accent-blue-500"
          />
          <div>
            <div className="text-sm text-neutral-200">Merge tags with existing</div>
            <div className="text-xs text-neutral-500">
              Fetch each book's current tags and union them with the CSV row before pushing.
              The DNA-aware tag policy is re-applied to the unioned set so the cap still holds.
            </div>
          </div>
        </label>
      </div>

      <div className="flex flex-col gap-2 border-t border-neutral-800 px-3 py-3">
        <div className="text-xs text-neutral-500">
          {active ? (
            <>
              {selectedCount} of {rowCount} rows selected
            </>
          ) : (
            'No CSV loaded'
          )}
        </div>
        <div className="flex gap-2">
          {pushing ? (
            <button
              onClick={onCancel}
              className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-red-900 bg-red-950 px-3 py-1.5 text-sm text-red-200 hover:bg-red-900"
            >
              <Square size={12} /> Stop
            </button>
          ) : (
            <>
              <button
                onClick={onDryRun}
                disabled={!active || selectedCount === 0}
                className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-sm text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
              >
                <FlaskConical size={12} /> Dry run
              </button>
              <button
                onClick={onPush}
                disabled={!active || selectedCount === 0}
                className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-blue-700 bg-blue-900/60 px-3 py-1.5 text-sm font-medium text-blue-100 hover:bg-blue-900 disabled:opacity-40"
              >
                <Upload size={12} /> Push
              </button>
            </>
          )}
        </div>
      </div>

      {(pushing || run.total > 0) && (
        <div className="border-t border-neutral-800 px-3 py-2">
          <ProgressBar current={run.completed} total={run.total} />
          <div className="mt-1 flex justify-between text-xs">
            <span className="text-neutral-400">
              {run.completed} / {run.total}
            </span>
            <span>
              <span className="text-emerald-400">{run.succeeded} ok</span>
              {run.failed > 0 && (
                <span className="text-red-400 ml-2">{run.failed} failed</span>
              )}
            </span>
          </div>
        </div>
      )}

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
        {run.dryRunPayloads.length > 0 && (
          <details className="border-t border-neutral-800 px-3 py-2 text-xs">
            <summary className="cursor-pointer text-neutral-400">
              Dry-run payloads ({run.dryRunPayloads.length})
            </summary>
            <div className="mt-2 space-y-2">
              {run.dryRunPayloads.map((p, i) => (
                <pre
                  key={i}
                  className="overflow-auto rounded bg-neutral-900 p-2 text-[11px] text-neutral-300"
                >
                  {p.abs_id}{'\n'}
                  {JSON.stringify(p.payload, null, 2)}
                </pre>
              ))}
            </div>
          </details>
        )}
      </div>
    </aside>
  );
}

function ProgressBar({ current, total }) {
  const pct = total ? Math.min(100, Math.round((current / total) * 100)) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded bg-neutral-900">
      <div className="h-full bg-blue-600 transition-all" style={{ width: `${pct}%` }} />
    </div>
  );
}

function formatBytes(n) {
  if (!n && n !== 0) return '?';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}
