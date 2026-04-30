import { createContext, useCallback, useContext, useState } from 'react';
import { CheckCircle2, XCircle, Info, AlertTriangle, X } from 'lucide-react';

const ToastCtx = createContext(null);

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);

  const dismiss = useCallback((id) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (message, kind = 'info', ttl = 4500) => {
      const id = Math.random().toString(36).slice(2);
      setToasts((t) => [...t, { id, message, kind }]);
      if (ttl > 0) setTimeout(() => dismiss(id), ttl);
      return id;
    },
    [dismiss]
  );

  const api = {
    info: (m) => push(m, 'info'),
    success: (m) => push(m, 'success'),
    warn: (m) => push(m, 'warn'),
    error: (m) => push(m, 'error', 8000),
    dismiss,
  };

  return (
    <ToastCtx.Provider value={api}>
      {children}
      <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm">
        {toasts.map((t) => (
          <ToastView key={t.id} toast={t} onClose={() => dismiss(t.id)} />
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

const KIND_STYLES = {
  info: { Icon: Info, cls: 'border-blue-700 bg-blue-950/90 text-blue-100' },
  success: { Icon: CheckCircle2, cls: 'border-emerald-700 bg-emerald-950/90 text-emerald-100' },
  warn: { Icon: AlertTriangle, cls: 'border-amber-700 bg-amber-950/90 text-amber-100' },
  error: { Icon: XCircle, cls: 'border-red-700 bg-red-950/90 text-red-100' },
};

function ToastView({ toast, onClose }) {
  const { Icon, cls } = KIND_STYLES[toast.kind] ?? KIND_STYLES.info;
  return (
    <div
      className={`flex items-start gap-2 rounded-md border px-3 py-2 text-sm shadow-lg ${cls}`}
      role="status"
    >
      <Icon size={16} className="mt-0.5 shrink-0" />
      <div className="flex-1 whitespace-pre-wrap">{toast.message}</div>
      <button onClick={onClose} className="opacity-70 hover:opacity-100" aria-label="Close">
        <X size={14} />
      </button>
    </div>
  );
}

export function useToast() {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
