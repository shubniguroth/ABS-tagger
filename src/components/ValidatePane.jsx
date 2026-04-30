// src/components/ValidatePane.jsx
//
// Third pane. Two modes:
//   1. RUN — pick a scope (whole library or a manual list of abs_ids), kick
//      off a validation pass via POST /api/validate (SSE).
//   2. BROWSE — pick a past validation CSV, filter issues by severity / type,
//      sort, jump-to-row. Backed by GET /api/validate/issues which queries
//      SQLite for instant filtering.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play, Square, RotateCw, FileText, Trash2, AlertTriangle, AlertCircle, Info,
  Filter, ChevronRight, Wrench,
} from 'lucide-react';
import { apiDelete, apiGet, openSsePost } from '../lib/api.js';
import { useToast } from './Toast.jsx';

const SEVERITY_META = {
  Error:   { Icon: AlertCircle,    cls: 'text-red-300',    bg: 'bg-red-950/40   border-red-900' },
  Warning: { Icon: AlertTriangle,  cls: 'text-amber-300',  bg: 'bg-amber-950/40 border-amber-900' },
  Info:    { Icon: Info,           cls: 'text-blue-300',   bg: 'bg-blue-950/40  border-blue-900' },
};

export function ValidatePane({ onJumpToCsv }) {
  const toast = useToast();

  // ---- File list (validation CSVs only) ----
  const [files, setFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);

  const [activeFile, setActiveFile] = useState(null);

  // ---- Issues view ----
  const [issues, setIssues] = useState([]);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [issuesUnavailable, setIssuesUnavailable] = useState(null);
  const [filterSeverity, setFilterSeverity] = useState('all');
  const [filterType, setFilterType] = useState('all');

  // ---- Run state (validation scan) ----
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState({
    csvFilename: null,
    runId: null,
    completed: 0,
    total: 0,
    issuesSoFar: 0,
    log: [],
    finalSummary: null,
  });
  const runStreamRef = useRef(null);

  // ---- Fix state (apply suggested values from a validation run) ----
  const [fixing, setFixing] = useState(false);
  const fixStreamRef = useRef(null);

  const refreshFiles = useCallback(async () => {
    setFilesLoading(true);
    try {
      const { files } = await apiGet('/api/csv');
      setFiles(files.filter((f) => f.source === 'validate'));
    } catch (err) {
      toast.error(`Failed to list CSVs: ${err.message}`);
    } finally {
      setFilesLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    refreshFiles();
  }, [refreshFiles]);

  const openFile = useCallback(
    async (filename) => {
      setActiveFile(filename);
      setIssues([]);
      setIssuesUnavailable(null);
      setIssuesLoading(true);
      try {
        const data = await apiGet(`/api/validate/issues?filename=${encodeURIComponent(filename)}`);
        setIssues(data.issues || []);
      } catch (err) {
        // If SQLite is disabled, fall back to reading the CSV directly so the
        // pane still works.
        if (/sqlite/i.test(err.message) || /503/.test(err.message)) {
          setIssuesUnavailable(
            'SQLite index disabled — falling back to CSV scan. Set SQLITE_DB_PATH to enable filtering.'
          );
          try {
            const data = await apiGet(`/api/csv/${encodeURIComponent(filename)}`);
            setIssues(
              (data.rows || []).map((r) => ({
                abs_id: r.abs_id,
                title: r.title,
                author: r.author,
                issue_type: r.issue_type,
                severity: r.severity,
                field: r.field,
                value: r.value,
                suggested_value: r.suggested_value,
                message: r.message,
              }))
            );
          } catch (csvErr) {
            toast.error(`Fallback CSV read failed: ${csvErr.message}`);
          }
        } else {
          toast.error(`Failed to load issues: ${err.message}`);
        }
      } finally {
        setIssuesLoading(false);
      }
    },
    [toast]
  );

  const deleteFile = async (filename) => {
    if (!confirm(`Delete ${filename}? This cannot be undone.`)) return;
    try {
      await apiDelete(`/api/csv/${encodeURIComponent(filename)}`);
      toast.success(`Deleted ${filename}`);
      if (activeFile === filename) {
        setActiveFile(null);
        setIssues([]);
      }
      refreshFiles();
    } catch (err) {
      toast.error(`Delete failed: ${err.message}`);
    }
  };

  // ---- Run validation ----
  const startRun = useCallback(() => {
    if (running) return;
    setRunning(true);
    setRun({ csvFilename: null, runId: null, completed: 0, total: 0, issuesSoFar: 0, log: [], finalSummary: null });

    const log = (msg, kind = 'info') =>
      setRun((s) => ({ ...s, log: [{ ts: Date.now(), msg, kind }, ...s.log].slice(0, 200) }));

    const stream = openSsePost(
      '/api/validate',
      { abs_ids: [] }, // empty = whole library
      {
        start: ({ requested }) => log(`Validating ${requested} books`),
        phase: ({ phase, total }) => log(`Phase: ${phase}${total ? ` (${total})` : ''}`),
        csv_opened: ({ filename, runId }) =>
          setRun((s) => ({ ...s, csvFilename: filename, runId })),
        warn: ({ message }) => log(message, 'warn'),
        progress: ({ current, total, issues_so_far }) =>
          setRun((s) => ({
            ...s,
            completed: current,
            total,
            issuesSoFar: issues_so_far ?? s.issuesSoFar,
          })),
        done: (summary) => {
          setRun((s) => ({ ...s, finalSummary: summary }));
          setRunning(false);
          toast.success(
            `Validation done: ${summary.issues_found} issues across ${summary.books_scanned} books`
          );
          refreshFiles();
          if (summary.filename) openFile(summary.filename);
        },
        error: ({ message }) => {
          log(`ERROR: ${message}`, 'err');
          toast.error(`Validation failed: ${message}`);
          setRunning(false);
        },
      }
    );
    stream.promise.catch((err) => {
      if (err.name !== 'AbortError') toast.error(err.message);
      setRunning(false);
    });
    runStreamRef.current = stream;
  }, [running, toast, refreshFiles, openFile]);

  const cancelRun = () => {
    runStreamRef.current?.cancel();
    setRunning(false);
    toast.warn('Validation cancelled.');
  };

  // ---- Filtering ----
  const issueTypes = useMemo(() => {
    const s = new Set(issues.map((i) => i.issue_type));
    return Array.from(s).sort();
  }, [issues]);

  const counts = useMemo(() => {
    const c = { Error: 0, Warning: 0, Info: 0 };
    for (const i of issues) c[i.severity] = (c[i.severity] || 0) + 1;
    return c;
  }, [issues]);

  // Fixable = has a non-empty suggested_value AND targets a pushable field
  // (title / author / series / sequence). Other fields like description
  // belong to the AI enrichment flow, not the validation fix flow.
  const FIXABLE_FIELDS = useMemo(() => new Set(['title', 'author', 'series', 'sequence']), []);
  const fixableIssues = useMemo(
    () =>
      issues.filter((i) => {
        const sv = (i.suggested_value || '').trim();
        return sv && FIXABLE_FIELDS.has((i.field || '').trim());
      }),
    [issues, FIXABLE_FIELDS]
  );
  const fixableBookCount = useMemo(
    () => new Set(fixableIssues.map((i) => i.abs_id)).size,
    [fixableIssues]
  );

  const filtered = useMemo(() => {
    return issues.filter((i) => {
      if (filterSeverity !== 'all' && i.severity !== filterSeverity) return false;
      if (filterType !== 'all' && i.issue_type !== filterType) return false;
      return true;
    });
  }, [issues, filterSeverity, filterType]);

  // ---- Fix from validation ----
  const startFix = useCallback(() => {
    if (!activeFile || fixing || fixableIssues.length === 0) return;

    const ok = confirm(
      `Apply ${fixableIssues.length} suggested fix${fixableIssues.length === 1 ? '' : 'es'} ` +
      `across ${fixableBookCount} book${fixableBookCount === 1 ? '' : 's'}?\n\n` +
      `This writes a new "fix-..." CSV. Nothing is pushed to AudiobookShelf yet — ` +
      `you'll review and push it from the Push pane.`
    );
    if (!ok) return;

    setFixing(true);
    let lastFilename = null;

    const stream = openSsePost(
      '/api/validate/fix',
      {
        filename: activeFile,
        // Pass the fixable abs_ids so any non-fixable issues in the same
        // CSV are skipped server-side.
        abs_ids: Array.from(new Set(fixableIssues.map((i) => i.abs_id))),
        issue_types: Array.from(new Set(fixableIssues.map((i) => i.issue_type))),
      },
      {
        start: ({ books, issues: n }) =>
          toast.success(`Applying ${n} fix${n === 1 ? '' : 'es'} to ${books} book${books === 1 ? '' : 's'}…`),
        csv_opened: ({ filename }) => {
          lastFilename = filename;
        },
        row_error: ({ abs_id, message }) =>
          console.warn(`fix error for ${abs_id}: ${message}`),
        done: (summary) => {
          setFixing(false);
          toast.success(
            `Fix CSV written: ${summary.succeeded} ok, ${summary.failed} failed → ${summary.filename}`
          );
          if (onJumpToCsv && (summary.filename || lastFilename)) {
            onJumpToCsv(summary.filename || lastFilename);
          }
        },
        error: ({ message }) => {
          setFixing(false);
          toast.error(`Fix failed: ${message}`);
        },
      }
    );
    stream.promise.catch((err) => {
      if (err.name !== 'AbortError') toast.error(err.message);
      setFixing(false);
    });
    fixStreamRef.current = stream;
  }, [activeFile, fixing, fixableIssues, fixableBookCount, toast, onJumpToCsv]);

  const cancelFix = () => {
    fixStreamRef.current?.cancel();
    setFixing(false);
    toast.warn('Fix cancelled (rows already written are saved).');
  };

  return (
    <div className="flex h-full">
      {/* Left: file list */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950">
        <div className="flex items-center justify-between border-b border-neutral-800 px-3 py-2">
          <div className="text-xs uppercase tracking-wider text-neutral-500">
            Validation runs
          </div>
          <button
            onClick={refreshFiles}
            className="rounded border border-neutral-800 bg-neutral-900 p-1 text-neutral-400 hover:bg-neutral-800"
            title="Refresh"
          >
            <RotateCw size={12} className={filesLoading ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="border-b border-neutral-800 p-3">
          {running ? (
            <button
              onClick={cancelRun}
              className="w-full inline-flex items-center justify-center gap-1 rounded border border-red-900 bg-red-950 px-3 py-1.5 text-sm text-red-200 hover:bg-red-900"
            >
              <Square size={12} /> Stop scan
            </button>
          ) : (
            <button
              onClick={startRun}
              className="w-full inline-flex items-center justify-center gap-1 rounded border border-blue-700 bg-blue-900/60 px-3 py-1.5 text-sm font-medium text-blue-100 hover:bg-blue-900"
            >
              <Play size={12} /> Scan library
            </button>
          )}
          {(running || run.total > 0) && (
            <div className="mt-2 text-xs text-neutral-400">
              {run.completed} / {run.total} books · {run.issuesSoFar} issues
            </div>
          )}
        </div>

        <ul className="flex-1 overflow-auto">
          {files.length === 0 && !filesLoading && (
            <li className="px-3 py-4 text-xs text-neutral-500">
              No validation runs yet.
            </li>
          )}
          {files.map((f) => {
            const isActive = activeFile === f.filename;
            return (
              <li
                key={f.filename}
                className={`group flex cursor-pointer items-start gap-2 border-b border-neutral-900 px-3 py-2 hover:bg-neutral-900/50 ${
                  isActive ? 'bg-blue-950/30' : ''
                }`}
                onClick={() => openFile(f.filename)}
              >
                <FileText size={14} className="mt-0.5 shrink-0 text-neutral-500" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs text-neutral-200">
                    {f.filename}
                  </div>
                  <div className="mt-0.5 text-[11px] text-neutral-500">
                    {f.summary?.issues_found ?? f.rows ?? '?'} issues ·{' '}
                    {new Date(f.mtime).toLocaleString()}
                  </div>
                  {f.summary?.by_severity && (
                    <div className="mt-0.5 flex gap-2 text-[11px]">
                      {f.summary.by_severity.Error > 0 && (
                        <span className="text-red-400">{f.summary.by_severity.Error}E</span>
                      )}
                      {f.summary.by_severity.Warning > 0 && (
                        <span className="text-amber-400">{f.summary.by_severity.Warning}W</span>
                      )}
                      {f.summary.by_severity.Info > 0 && (
                        <span className="text-blue-400">{f.summary.by_severity.Info}I</span>
                      )}
                    </div>
                  )}
                </div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteFile(f.filename);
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

      {/* Center: issues table */}
      <div className="flex flex-1 min-w-0 flex-col">
        {!activeFile ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-neutral-500">
            <div>Pick a validation run on the left, or scan the library to start a new one.</div>
            {running && (
              <div className="text-xs text-neutral-600">
                Scanning… {run.completed} / {run.total}
              </div>
            )}
          </div>
        ) : (
          <>
            <Toolbar
              filename={activeFile}
              counts={counts}
              issueTypes={issueTypes}
              filterSeverity={filterSeverity}
              setFilterSeverity={setFilterSeverity}
              filterType={filterType}
              setFilterType={setFilterType}
              total={issues.length}
              shown={filtered.length}
              warn={issuesUnavailable}
              fixableIssues={fixableIssues.length}
              fixableBookCount={fixableBookCount}
              fixing={fixing}
              onFix={startFix}
              onCancelFix={cancelFix}
            />
            {issuesLoading ? (
              <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
                Loading issues…
              </div>
            ) : (
              <IssueTable issues={filtered} />
            )}
          </>
        )}
      </div>

      {/* Right: run log */}
      <aside className="flex w-72 shrink-0 flex-col border-l border-neutral-800 bg-neutral-950">
        <div className="border-b border-neutral-800 px-3 py-2 text-xs uppercase tracking-wider text-neutral-500">
          Run log
        </div>
        <ul className="flex-1 overflow-auto divide-y divide-neutral-900 text-xs">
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
                  : 'text-neutral-300'
              }`}
            >
              {entry.msg}
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

function Toolbar({
  filename, counts, issueTypes, filterSeverity, setFilterSeverity,
  filterType, setFilterType, total, shown, warn,
  fixableIssues, fixableBookCount, fixing, onFix, onCancelFix,
}) {
  return (
    <div className="border-b border-neutral-800 bg-neutral-925 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-neutral-300">{filename}</span>
        <span className="text-neutral-500">·</span>
        <span className="text-neutral-400">
          {shown} / {total} issues
        </span>
        {fixableIssues > 0 && (
          <span className="text-neutral-500">
            · <span className="text-emerald-400">{fixableIssues} fixable</span>
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {fixableIssues > 0 && (
            fixing ? (
              <button
                onClick={onCancelFix}
                className="inline-flex items-center gap-1 rounded border border-red-900 bg-red-950 px-2 py-0.5 text-red-200 hover:bg-red-900"
              >
                <Square size={11} /> Stop fix
              </button>
            ) : (
              <button
                onClick={onFix}
                className="inline-flex items-center gap-1 rounded border border-emerald-700 bg-emerald-900/40 px-2 py-0.5 text-emerald-100 hover:bg-emerald-900"
                title={`Apply ${fixableIssues} suggested fix${fixableIssues === 1 ? '' : 'es'} across ${fixableBookCount} book${fixableBookCount === 1 ? '' : 's'} → fix-*.csv`}
              >
                <Wrench size={11} />
                Fix {fixableIssues} → CSV
              </button>
            )
          )}
          <Filter size={12} className="text-neutral-500" />
          <SeverityPicker counts={counts} value={filterSeverity} onChange={setFilterSeverity} />
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            className="rounded border border-neutral-800 bg-neutral-900 px-1.5 py-0.5 text-neutral-200"
          >
            <option value="all">All types</option>
            {issueTypes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>
      {warn && (
        <div className="mt-1 text-[11px] text-amber-400">{warn}</div>
      )}
    </div>
  );
}

function SeverityPicker({ counts, value, onChange }) {
  const Btn = ({ k, count }) => {
    const active = value === k;
    const meta = k === 'all' ? null : SEVERITY_META[k];
    return (
      <button
        onClick={() => onChange(k)}
        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 ${
          active
            ? 'border-blue-700 bg-blue-900/40 text-blue-100'
            : 'border-neutral-800 bg-neutral-900 text-neutral-300 hover:bg-neutral-800'
        }`}
      >
        {meta && <meta.Icon size={11} className={meta.cls} />}
        {k === 'all' ? 'All' : k}
        <span className="text-neutral-500">({count})</span>
      </button>
    );
  };
  return (
    <>
      <Btn k="all" count={counts.Error + counts.Warning + counts.Info} />
      <Btn k="Error" count={counts.Error} />
      <Btn k="Warning" count={counts.Warning} />
      <Btn k="Info" count={counts.Info} />
    </>
  );
}

function IssueTable({ issues }) {
  if (issues.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-neutral-500">
        No issues match the current filter.
      </div>
    );
  }
  return (
    <div className="flex-1 overflow-auto">
      <table className="w-full border-separate border-spacing-0 text-sm">
        <thead className="sticky top-0 z-10 bg-neutral-950">
          <tr className="text-left text-xs uppercase tracking-wide text-neutral-500">
            <th className="border-b border-neutral-800 px-2 py-1.5 w-20">Severity</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Issue</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Title</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Field</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Value</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Suggested</th>
            <th className="border-b border-neutral-800 px-2 py-1.5">Message</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((iss, idx) => {
            const meta = SEVERITY_META[iss.severity] || SEVERITY_META.Info;
            return (
              <tr key={`${iss.abs_id}-${iss.issue_type}-${idx}`} className="border-b border-neutral-900 hover:bg-neutral-900/40">
                <td className="px-2 py-1.5">
                  <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${meta.bg}`}>
                    <meta.Icon size={11} className={meta.cls} />
                    <span className={meta.cls}>{iss.severity}</span>
                  </span>
                </td>
                <td className="px-2 py-1.5 font-mono text-xs text-neutral-300">
                  {iss.issue_type}
                </td>
                <td className="px-2 py-1.5 text-neutral-200">
                  <div>{iss.title}</div>
                  <div className="text-xs text-neutral-500">{iss.author}</div>
                </td>
                <td className="px-2 py-1.5 text-xs text-neutral-400">{iss.field}</td>
                <td className="px-2 py-1.5 text-xs text-neutral-400 max-w-[20ch] truncate" title={iss.value}>
                  {iss.value}
                </td>
                <td className="px-2 py-1.5 text-xs text-emerald-300 max-w-[20ch] truncate" title={iss.suggested_value}>
                  {iss.suggested_value ? (
                    <span className="inline-flex items-center gap-1">
                      <Wrench size={10} className="text-emerald-500" />
                      {iss.suggested_value}
                    </span>
                  ) : ''}
                </td>
                <td className="px-2 py-1.5 text-xs text-neutral-400">{iss.message}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
