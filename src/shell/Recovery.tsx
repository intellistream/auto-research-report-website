import type { ReactNode } from "react";
import { FileQuestion, RefreshCw } from "lucide-react";
import "./recovery.css";

type RecoveryProps = {
  message: string;
  description?: string;
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  busy?: boolean;
  compact?: boolean;
  children?: ReactNode;
};

export function Recovery({ message, description, detail, onRetry, retryLabel = "重试", busy, compact, children }: RecoveryProps) {
  return <section className={compact ? "page-recovery is-compact" : "page-recovery"}
    role={compact ? "status" : "alert"} data-selection-ignore="true">
    <span className="recovery-symbol" aria-hidden><FileQuestion size={24} /></span>
    <div className="recovery-copy">
      <h2>{message}</h2>
      {description && <p>{description}</p>}
      {detail && <details><summary>错误详情</summary><pre tabIndex={0}>{detail}</pre></details>}
    </div>
    <div className="recovery-actions">
      {onRetry && <button type="button" disabled={busy} onClick={onRetry}>
        <RefreshCw size={16} aria-hidden />{busy ? "正在重试…" : retryLabel}
      </button>}
      {children}
    </div>
  </section>;
}
