import { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, RefreshCw } from 'lucide-react';
import { apiGet } from '../lib/api.js';

export function ConfigBanner({ logoSvg }) {
  const [cfg, setCfg] = useState(null);
  const [absStatus, setAbsStatus] = useState({ checking: true, ok: false, msg: '' });

  const load = async () => {
    try {
      const c = await apiGet('/api/config');
      setCfg(c);
    } catch (err) {
      setCfg({ error: err.message });
    }
    setAbsStatus({ checking: true, ok: false, msg: 'Checking ABS…' });
    try {
      const r = await apiGet('/api/abs/test');
      setAbsStatus({
        checking: false,
        ok: r.ok,
        msg: r.ok ? `Connected (${r.libraryCount} libraries)` : r.error || 'Failed',
      });
    } catch (err) {
      setAbsStatus({ checking: false, ok: false, msg: err.message });
    }
  };

  useEffect(() => {
    load();
  }, []);

  if (!cfg) {
    return (
      <div className="border-b border-neutral-800 bg-neutral-950 px-4 py-2 text-xs text-neutral-500">
        Loading config…
      </div>
    );
  }

  if (cfg.error) {
    return (
      <div className="border-b border-red-900 bg-red-950/40 px-4 py-2 text-xs text-red-200">
        Failed to load /api/config: {cfg.error}
      </div>
    );
  }

  const Pill = ({ ok, label, value }) => (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-neutral-800 bg-neutral-900 px-2 py-0.5">
      {ok ? (
        <CheckCircle2 size={12} className="text-emerald-400" />
      ) : (
        <AlertTriangle size={12} className="text-amber-400" />
      )}
      <span className="text-neutral-500">{label}</span>
      <span className="font-mono text-neutral-200">{value}</span>
    </span>
  );

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-neutral-800 bg-neutral-950 px-4 py-2 text-xs">
      <div className="flex items-center gap-2 font-semibold text-neutral-200">
        {logoSvg ? <img src={logoSvg} alt="" className="h-5 w-5" /> : null}
        Audiobook Tagger
      </div>
      <span className="text-neutral-700">·</span>
      <Pill ok={cfg.abs.hasToken && absStatus.ok} label="ABS" value={cfg.abs.baseUrl} />
      <Pill ok={cfg.ai.hasKey} label={cfg.ai.provider} value={cfg.ai.model} />
      <span className="text-neutral-500">data: <span className="font-mono text-neutral-300">{cfg.dataDir}</span></span>
      <span className="text-neutral-500">
        sqlite:{' '}
        <span className={cfg.sqlite?.enabled ? 'text-emerald-300' : 'text-neutral-600'}>
          {cfg.sqlite?.enabled ? 'on' : 'off'}
        </span>
      </span>
      <span className="ml-auto flex items-center gap-2">
        <span className={absStatus.ok ? 'text-emerald-400' : 'text-amber-400'}>
          {absStatus.msg}
        </span>
        <button
          onClick={load}
          className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-neutral-300 hover:bg-neutral-800"
          title="Re-check ABS"
        >
          <RefreshCw size={11} className={absStatus.checking ? 'animate-spin' : ''} />
        </button>
      </span>
    </div>
  );
}
