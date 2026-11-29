import { useEffect, useSyncExternalStore } from "react";

/**
 * 应用内确认弹窗。
 * Tauri 的 WKWebView 不实现 window.confirm，调用会直接返回 false，
 * 导致所有 "if (!window.confirm(...)) return" 的分支永远被跳过；
 * 这里用它替代 window.confirm，返回 Promise<boolean>。
 */
export interface ConfirmOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  id: number;
  resolve: (confirmed: boolean) => void;
}

let pending: PendingConfirm | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  // 同一时刻只保留一个确认框，新的确认视为放弃上一个。
  pending?.resolve(false);
  return new Promise<boolean>((resolve) => {
    pending = { ...options, id: ++seq, resolve };
    emit();
  });
}

function settle(confirmed: boolean) {
  const current = pending;
  if (!current) return;
  pending = null;
  emit();
  current.resolve(confirmed);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return pending;
}

export function ConfirmDialogHost() {
  const current = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        settle(false);
      } else if (event.key === "Enter") {
        event.preventDefault();
        settle(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [current]);

  if (!current) return null;
  const titleId = `confirm-dialog-title-${current.id}`;

  return (
    <div className="modal-overlay" role="presentation" onClick={() => settle(false)}>
      <section
        className="modal confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-header">
          <h2 id={titleId}>{current.title}</h2>
        </header>
        <div className="modal-body">
          <p className="confirm-dialog-message">{current.message}</p>
          {current.detail && <p className="confirm-dialog-detail">{current.detail}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" onClick={() => settle(false)}>
            {current.cancelLabel ?? "取消"}
          </button>
          <button
            type="button"
            autoFocus
            className={current.danger ? "btn-danger" : "btn-primary"}
            onClick={() => settle(true)}
          >
            {current.confirmLabel ?? "确定"}
          </button>
        </footer>
      </section>
    </div>
  );
}
