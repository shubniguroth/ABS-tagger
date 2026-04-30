import { useCallback, useEffect, useState } from 'react';
import { Wand2, Upload, ShieldCheck } from 'lucide-react';
import { ToastProvider } from './components/Toast.jsx';
import { ConfigBanner } from './components/ConfigBanner.jsx';
import { EnrichPane } from './components/EnrichPane.jsx';
import { PushPane } from './components/PushPane.jsx';
import { ValidatePane } from './components/ValidatePane.jsx';

const TABS = ['enrich', 'validate', 'push'];

function getTabFromHash() {
  const h = window.location.hash.replace('#', '').trim();
  return TABS.includes(h) ? h : 'enrich';
}

export function App() {
  const [tab, setTab] = useState(getTabFromHash);
  const [jumpFilename, setJumpFilename] = useState(null);

  useEffect(() => {
    const onHash = () => setTab(getTabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback((next) => {
    window.location.hash = next;
    setTab(next);
  }, []);

  const onJumpToCsv = useCallback(
    (filename) => {
      setJumpFilename(filename);
      navigate('push');
    },
    [navigate]
  );

  return (
    <ToastProvider>
      <div className="flex h-full flex-col">
        <ConfigBanner />
        <Tabs tab={tab} onChange={navigate} />
        <main className="flex-1 min-h-0">
          {tab === 'enrich' && <EnrichPane onJumpToCsv={onJumpToCsv} />}
          {tab === 'validate' && <ValidatePane onJumpToCsv={onJumpToCsv} />}
          {tab === 'push' && (
            <PushPane jumpFilename={jumpFilename} onJumped={() => setJumpFilename(null)} />
          )}
        </main>
      </div>
    </ToastProvider>
  );
}

function Tabs({ tab, onChange }) {
  const Btn = ({ id, label, Icon }) => {
    const active = tab === id;
    return (
      <button
        onClick={() => onChange(id)}
        className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
          active
            ? 'border-blue-500 text-blue-200'
            : 'border-transparent text-neutral-400 hover:text-neutral-200'
        }`}
      >
        <Icon size={14} /> {label}
      </button>
    );
  };
  return (
    <div className="flex border-b border-neutral-800 bg-neutral-950">
      <Btn id="enrich" label="Enrich → CSV" Icon={Wand2} />
      <Btn id="validate" label="Validate" Icon={ShieldCheck} />
      <Btn id="push" label="CSV → Push" Icon={Upload} />
    </div>
  );
}
