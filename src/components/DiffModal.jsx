// src/components/DiffModal.jsx
//
// Per-row diff preview modal. Calls GET /api/diff/:filename/:abs_id and
// renders a side-by-side current vs incoming view, field by field.
//
// Mounted as a portal-style overlay rather than a route — it's a quick check
// before pushing, not a destination.

import { useEffect, useState } from 'react';
import { X, ArrowRight, Check, AlertCircle } from 'lucide-react';
import { apiGet } from '../lib/api.js';

export function DiffModal({ filename, absId, fields, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    const enabledFields = Object.entries(fields)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(',');
    apiGet(`/api/diff/${encodeURIComponent(filename)}/${encodeURIComponent(absId)}?fields=${enabledFields}`)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [filename, absId, fields]);

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-neutral-700 bg-neutral-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
          <div>
            <div className="text-sm font-semibold text-neutral-100">
              Diff preview
            </div>
            <div className="font-mono text-xs text-neutral-500">
              {filename} · {absId}
            </div>
          </div>
          <button onClick={onClose} className="text-neutral-400 hover:text-neutral-200">
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-auto p-4">
          {error && (
            <div className="rounded border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-200">
              <AlertCircle size={14} className="mr-1 inline" />
              {error}
            </div>
          )}
          {!data && !error && (
            <div className="text-sm text-neutral-500">Fetching current ABS state…</div>
          )}
          {data && (
            <div className="space-y-4">
              <DiffField label="Description" diff={data.diff.description} kind="text" />
              <DiffField label="Genres" diff={data.diff.genres} kind="array" />
              <DiffField label="Tags" diff={data.diff.tags} kind="array" />
              <DiffField label="Title" diff={data.diff.title} kind="text" />
              <DiffField label="Authors" diff={data.diff.authors} kind="array" />
              <DiffField label="Series" diff={data.diff.series} kind="text" />

              <details className="rounded border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs">
                <summary className="cursor-pointer text-neutral-400">
                  Raw ABS PATCH payload
                </summary>
                <pre className="mt-2 overflow-auto text-[11px] text-neutral-300">
                  {JSON.stringify(data.payload, null, 2)}
                </pre>
              </details>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function DiffField({ label, diff, kind }) {
  if (!diff?.included) {
    return (
      <div className="rounded border border-neutral-900 bg-neutral-925 px-3 py-2">
        <div className="text-xs uppercase tracking-wide text-neutral-600">
          {label} <span className="ml-1 normal-case text-neutral-700">— not included in push</span>
        </div>
      </div>
    );
  }

  const status = diff.changed ? 'changed' : 'unchanged';
  const statusCls = diff.changed
    ? 'text-amber-300'
    : 'text-emerald-400';

  return (
    <div className="rounded border border-neutral-800 bg-neutral-900 p-3">
      <div className="mb-2 flex items-center justify-between">
        <div className="text-xs uppercase tracking-wide text-neutral-400">{label}</div>
        <div className={`flex items-center gap-1 text-xs ${statusCls}`}>
          {diff.changed ? <ArrowRight size={12} /> : <Check size={12} />}
          {status}
        </div>
      </div>

      {kind === 'text' && (
        <div className="grid grid-cols-2 gap-2 text-sm">
          <Side title="Current (ABS)" body={diff.current || <em className="text-neutral-600">empty</em>} />
          <Side
            title="Incoming (CSV)"
            body={diff.incoming || <em className="text-neutral-600">empty</em>}
            highlight={diff.changed}
          />
        </div>
      )}

      {kind === 'array' && (
        <div className="grid grid-cols-2 gap-2 text-sm">
          <Side
            title="Current (ABS)"
            body={
              <ChipList
                items={diff.current || []}
                accent={(item) => (diff.removed?.includes(item) ? 'remove' : null)}
              />
            }
          />
          <Side
            title="Incoming (CSV)"
            body={
              <ChipList
                items={diff.incoming || []}
                accent={(item) => (diff.added?.includes(item) ? 'add' : null)}
              />
            }
            highlight={diff.changed}
          />
        </div>
      )}

      {kind === 'array' && diff.changed && (
        <div className="mt-2 flex gap-3 text-xs">
          {diff.added?.length > 0 && (
            <span className="text-emerald-400">+ {diff.added.length} added</span>
          )}
          {diff.removed?.length > 0 && (
            <span className="text-red-400">− {diff.removed.length} removed</span>
          )}
          {diff.kept?.length > 0 && (
            <span className="text-neutral-500">{diff.kept.length} kept</span>
          )}
        </div>
      )}
    </div>
  );
}

function Side({ title, body, highlight }) {
  return (
    <div
      className={`rounded border p-2 text-sm ${
        highlight ? 'border-amber-900 bg-amber-950/20' : 'border-neutral-800 bg-neutral-950'
      }`}
    >
      <div className="mb-1 text-[10px] uppercase tracking-wide text-neutral-500">{title}</div>
      <div className="text-neutral-200 whitespace-pre-wrap break-words">{body}</div>
    </div>
  );
}

function ChipList({ items, accent }) {
  if (!items || items.length === 0) return <em className="text-neutral-600">empty</em>;
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((it) => {
        const a = accent?.(it);
        const cls =
          a === 'add'
            ? 'bg-emerald-950 border-emerald-700 text-emerald-200'
            : a === 'remove'
            ? 'bg-red-950 border-red-700 text-red-200 line-through'
            : 'bg-neutral-900 border-neutral-700 text-neutral-300';
        return (
          <span
            key={it}
            className={`rounded border px-1.5 py-0.5 text-[11px] ${cls}`}
            title={a === 'add' ? 'Will be added' : a === 'remove' ? 'Will be removed' : ''}
          >
            {it}
          </span>
        );
      })}
    </div>
  );
}
