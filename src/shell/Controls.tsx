import { useId, useRef, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ArrowUpRight, Search, X } from "lucide-react";
import { Link, type LinkProps } from "react-router-dom";
import "./controls.css";

export function SearchField({ value, onValue, label, placeholder, inputRef, clearLabel = "清空搜索", caption, id: providedId }: {
  value: string; onValue: (value: string) => void; label: string; placeholder?: string;
  inputRef?: RefObject<HTMLInputElement | null>; clearLabel?: string; caption?: string; id?: string;
}) {
  const local = useRef<HTMLInputElement>(null);
  const input = inputRef ?? local;
  const generated = useId();
  const id = providedId ?? generated;
  function clear() {
    onValue("");
    input.current?.focus({ preventScroll: true });
  }
  return <div className="search-field">
    {caption && <label htmlFor={id}>{caption}</label>}
    <div className="search-box">
      <Search size={16} aria-hidden />
      <input id={id} ref={input} type="search" aria-label={label} placeholder={placeholder ?? label}
        value={value} onChange={event => onValue(event.target.value)} onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          const composing = event.nativeEvent.isComposing || event.keyCode === 229;
          const modal = event.currentTarget.closest('dialog,[role="dialog"]');
          if (composing || (!modal && !value)) return;
          if (!modal) {
            event.preventDefault();
            event.stopPropagation();
            clear();
          }
        }} />
      {value && <button type="button" aria-label={clearLabel} onClick={clear}><X size={16} aria-hidden /></button>}
    </div>
  </div>;
}

export function ActiveFilters({ items, remove, reset }: {
  items: [string, string][]; remove: (key: string) => void; reset: () => void;
}) {
  if (!items.length) return null;
  return <div className="active-filters" role="group" aria-label="当前筛选">
    {items.map(([key, label]) => <button key={key} type="button" onClick={() => remove(key)}
      aria-label={`移除${label}`}>{label}<X size={14} aria-hidden /></button>)}
    <button type="button" onClick={reset}>重置筛选</button>
  </div>;
}

export function BackLink({ children, className = "", ...props }: LinkProps) {
  return <Link {...props} className={`back-link ${className}`}><ArrowLeft size={16} aria-hidden />{children}</Link>;
}

export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer">
    {children} <ArrowUpRight size={14} aria-hidden /><span className="sr-only">（在新标签页打开）</span>
  </a>;
}

export function DirectoryHeading({ title, count, children, className = "" }: {
  title: string; count?: ReactNode; children?: ReactNode; className?: string;
}) {
  return <header className={`directory-heading ${className}`}><h1>{title}</h1>{count && <span>{count}</span>}{children}</header>;
}

export function Recovery({ message, detail, children }: { message: string; detail?: string; children: ReactNode }) {
  return <section className="page-recovery" role="alert">
    <p>{message}</p>
    {children}
    {detail && <details><summary>错误详情</summary><pre tabIndex={0}>{detail}</pre></details>}
  </section>;
}
