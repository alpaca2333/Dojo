import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Modal, useModalKeyboardBoundary } from './Modal';

export interface PromptDialogOptions {
  title: string;
  message?: string;
  label?: string;
  defaultValue?: string;
  placeholder?: string;
  suffix?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  validate?: (value: string) => string | null;
}

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface DialogApi {
  prompt: (options: PromptDialogOptions) => Promise<string | null>;
  confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
}

type QueuedDialog =
  | {
      id: number;
      kind: 'prompt';
      options: PromptDialogOptions;
      resolve: (value: string | null) => void;
    }
  | {
      id: number;
      kind: 'confirm';
      options: ConfirmDialogOptions;
      resolve: (value: boolean) => void;
    };

const DialogContext = createContext<DialogApi | null>(null);

export function useDialog(): DialogApi {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error('useDialog must be used inside DialogProvider');
  }
  return ctx;
}

export function DialogProvider({ children }: { children: React.ReactNode }) {
  // Install the modal keyboard boundary at app root before any editor or drawer
  // registers window-capture shortcuts.
  useModalKeyboardBoundary();

  const queueRef = useRef<QueuedDialog[]>([]);
  const nextIdRef = useRef(0);
  const [active, setActive] = useState<QueuedDialog | null>(null);

  const enqueue = useCallback((entry: QueuedDialog) => {
    queueRef.current.push(entry);
    setActive((cur) => cur ?? entry);
  }, []);

  const settleActive = useCallback((id: number, result: string | null | boolean) => {
    const queue = queueRef.current;
    const idx = queue.findIndex((item) => item.id === id);
    if (idx === -1) return;
    const [entry] = queue.splice(idx, 1);
    setActive(queue[0] ?? null);
    if (entry.kind === 'prompt') {
      entry.resolve(typeof result === 'string' ? result : null);
    } else {
      entry.resolve(Boolean(result));
    }
  }, []);

  useEffect(() => {
    return () => {
      const pending = queueRef.current.splice(0);
      for (const entry of pending) {
        if (entry.kind === 'prompt') entry.resolve(null);
        else entry.resolve(false);
      }
    };
  }, []);

  const prompt = useCallback(
    (options: PromptDialogOptions) =>
      new Promise<string | null>((resolve) => {
        enqueue({
          id: ++nextIdRef.current,
          kind: 'prompt',
          options,
          resolve,
        });
      }),
    [enqueue],
  );

  const confirm = useCallback(
    (options: ConfirmDialogOptions) =>
      new Promise<boolean>((resolve) => {
        enqueue({
          id: ++nextIdRef.current,
          kind: 'confirm',
          options,
          resolve,
        });
      }),
    [enqueue],
  );

  const api = useMemo<DialogApi>(() => ({ prompt, confirm }), [prompt, confirm]);

  return (
    <DialogContext.Provider value={api}>
      {children}
      {active?.kind === 'prompt' && (
        <PromptDialogView
          key={active.id}
          options={active.options}
          onResolve={(val) => settleActive(active.id, val)}
        />
      )}
      {active?.kind === 'confirm' && (
        <ConfirmDialogView
          key={active.id}
          options={active.options}
          onResolve={(val) => settleActive(active.id, val)}
        />
      )}
    </DialogContext.Provider>
  );
}

function PromptDialogView({
  options,
  onResolve,
}: {
  options: PromptDialogOptions;
  onResolve: (value: string | null) => void;
}) {
  const [value, setValue] = useState(options.defaultValue ?? '');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = () => {
    const err = options.validate ? options.validate(value) : null;
    if (err) {
      setError(err);
      inputRef.current?.focus();
      return;
    }
    onResolve(value);
  };

  return (
    <Modal
      open
      title={options.title}
      onDismiss={() => onResolve(null)}
      onSubmit={submit}
      footer={
        <>
          <button
            type="button"
            className="dojo-btn"
            onClick={() => onResolve(null)}
          >
            {options.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="button"
            className="dojo-btn primary"
            onClick={submit}
          >
            {options.confirmLabel ?? 'OK'}
          </button>
        </>
      }
    >
      <div className="dojo-modal-field">
        {options.message && (
          <p className="dojo-modal-message">{options.message}</p>
        )}
        {options.label && (
          <label className="dojo-modal-label">{options.label}</label>
        )}
        <div className="dojo-modal-input-row">
          <input
            ref={inputRef}
            type="text"
            className="dojo-modal-input"
            data-modal-autofocus
            aria-label={options.label ?? options.title}
            placeholder={options.placeholder}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(null);
            }}
          />
          {options.suffix && (
            <span className="dojo-modal-input-suffix">{options.suffix}</span>
          )}
        </div>
        {error && (
          <div className="dojo-modal-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

function ConfirmDialogView({
  options,
  onResolve,
}: {
  options: ConfirmDialogOptions;
  onResolve: (value: boolean) => void;
}) {
  const confirmClass = options.danger
    ? 'dojo-btn dojo-modal-danger'
    : 'dojo-btn primary';

  return (
    <Modal
      open
      title={options.title}
      onDismiss={() => onResolve(false)}
      onSubmit={() => onResolve(true)}
      footer={
        <>
          <button
            type="button"
            className="dojo-btn"
            onClick={() => onResolve(false)}
          >
            {options.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="button"
            className={confirmClass}
            data-modal-autofocus
            onClick={() => onResolve(true)}
          >
            {options.confirmLabel ?? 'Confirm'}
          </button>
        </>
      }
    >
      <p className="dojo-modal-message">{options.message}</p>
    </Modal>
  );
}
