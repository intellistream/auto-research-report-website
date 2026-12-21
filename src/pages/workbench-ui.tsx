import { useEffect, useRef, type ReactNode } from "react";
import type { Job } from "./workbench-api";
export const generationWait = "报告生成可能需要十几分钟，可关闭页面稍后回到本对话查看。";
export const workbenchStageLabels: Record<string, string> = { processing: "处理", planning: "制定研究计划", analyzing: "阅读与分析证据", supplementing: "补充检索", summarizing: "整理证据", verifying: "核查报告", archiving: "保存研究产物", searching: "检索资料", supplementing_1: "补充检索", supplementing_2: "再次补充检索", synthesizing: "综合分析", reviewing: "审查报告", revising: "修订报告", rendering: "生成文件" };
export const pending = (job: Job) => job.status === "queued" || job.status === "running";
export const dateText = (value?: string) => value && !Number.isNaN(Date.parse(value))
  ? new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "尚未提供";
export const listDateText = (value?: string, dateOnly = false) => value && !Number.isNaN(Date.parse(value))
  ? new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", ...(dateOnly ? {} : { hour: "2-digit", minute: "2-digit", hour12: false }) }) : "尚未提供";
export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div className={`wb-notice${error ? " wb-error" : ""}`} role={error ? "alert" : "status"}>{children}</div>;
}
export function ConfirmDialog({ title, confirmLabel = title, children, busy, onConfirm, onCancel }: {
  title: string; confirmLabel?: string; children: ReactNode; busy?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null), backdrop = useRef<HTMLDivElement>(null);
  const state = useRef({ busy, onCancel }); state.current = { busy, onCancel };
  const focusable = () => Array.from(dialog.current?.querySelectorAll<HTMLElement>(
    'button, a[href], input, select, textarea, [tabindex]'
  ) ?? []).filter(el => !el.matches(":disabled") && el.tabIndex >= 0 && !el.closest('[hidden], [inert], [aria-hidden="true"]'));
  const focusInside = () => (state.current.busy ? dialog.current : focusable()[0] ?? dialog.current)?.focus();
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore: (() => void)[] = [];
    let branch: HTMLElement | null = backdrop.current;
    while (branch && branch !== document.body) {
      const parent: HTMLElement | null = branch.parentElement;
      for (const sibling of Array.from(parent?.children ?? [])) {
        if (!(sibling instanceof HTMLElement) || sibling === branch) continue;
        const inert = sibling.inert, inertAttribute = sibling.getAttribute("inert"), hidden = sibling.getAttribute("aria-hidden");
        sibling.inert = true; sibling.setAttribute("inert", ""); sibling.setAttribute("aria-hidden", "true");
        restore.push(() => {
          sibling.inert = inert;
          if (inertAttribute === null) sibling.removeAttribute("inert"); else sibling.setAttribute("inert", inertAttribute);
          if (hidden === null) sibling.removeAttribute("aria-hidden"); else sibling.setAttribute("aria-hidden", hidden);
        });
      }
      branch = parent;
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation();
        if (!state.current.busy) state.current.onCancel();
      }
      if (event.key !== "Tab") return;
      const elements = focusable(), first = elements[0], last = elements[elements.length - 1];
      if (!first || state.current.busy) { event.preventDefault(); dialog.current?.focus(); return; }
      if (!dialog.current?.contains(document.activeElement) || document.activeElement === dialog.current) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    const focusin = (event: FocusEvent) => { if (!dialog.current?.contains(event.target as Node)) focusInside(); };
    document.addEventListener("keydown", keydown, true); document.addEventListener("focusin", focusin, true);
    focusInside();
    return () => {
      document.removeEventListener("keydown", keydown, true); document.removeEventListener("focusin", focusin, true);
      restore.reverse().forEach(reset => reset());
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => { focusInside(); }, [busy]);
  return <div className="wb-backdrop" ref={backdrop}><div className="wb-dialog" role="dialog" aria-modal="true" aria-label={title} ref={dialog} tabIndex={-1} aria-busy={busy || undefined}><h2>{title}</h2><div>{children}</div><div className="wb-actions">
      <button type="button" onClick={onCancel} disabled={busy}>取消</button><button type="button" className="wb-danger" onClick={onConfirm} disabled={busy}>{busy ? "处理中…" : confirmLabel}</button>
    </div></div></div>;
}
