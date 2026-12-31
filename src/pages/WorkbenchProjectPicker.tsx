import { Archive, ChevronRight, Folder, Plus } from "lucide-react";
import { useRef, useState } from "react";
import type { WorkspacePagination } from "./workbench-agent-index";
import type { Study } from "./workbench-api";
import LoadingSkeleton from "../shell/LoadingSkeleton";

type Props = {
  projects: Study[];
  pagination: WorkspacePagination;
  loading: boolean;
  error: string;
  disabled: boolean;
  onOpen: (id: string) => void;
  onCreate?: (name: string) => Promise<void>;
  onRetry: () => void;
  onArchives: () => void;
};

export function WorkbenchProjectPicker({ projects, pagination, loading, error, disabled, onOpen, onCreate, onRetry, onArchives }: Props) {
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState("");
  const createButton = useRef<HTMLButtonElement>(null);
  function cancel() {
    setCreating(false);
    setName("");
    requestAnimationFrame(() => createButton.current?.focus());
  }
  if (loading && !projects.length && !creating) return <LoadingSkeleton layout="inline" label="正在读取项目…" />;
  const empty = !projects.length && !pagination.hasMore && !error;
  const visible = expanded ? projects : projects.slice(0, 5);
  const more = visible.length < projects.length;
  return <div className="wb-project-picker">
    <svg className="wb-project-folder" viewBox="0 0 72 60" fill="none" aria-hidden="true">
      <path fill="currentColor" d="M6 17a5 5 0 0 1 5-5h17l7 7h24a5 5 0 0 1 5 5v25a5 5 0 0 1-5 5H11a5 5 0 0 1-5-5z"/>
      <rect x="17" y="13" width="39" height="35" rx="3" transform="rotate(-10 17 13)" fill="var(--bg-surface)" stroke="currentColor" strokeWidth="1.5"/>
      <path d="M23 20l22-4M24 25l15-3" stroke="currentColor" opacity=".4" strokeWidth="2" strokeLinecap="round"/>
      <path d="M6 30a4 4 0 0 1 4-4h52a4 4 0 0 1 4 5l-4 19a5 5 0 0 1-5 4H11a5 5 0 0 1-5-5z" fill="var(--brand-soft)" stroke="currentColor" strokeWidth="1.5"/>
    </svg>
    <h3>{creating ? "新建项目" : error && !projects.length ? "项目加载失败" : empty ? "还没有项目" : "选择项目"}</h3>
    {creating && onCreate ? <form onKeyDownCapture={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !disabled) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    }} onSubmit={event => {
      event.preventDefault();
      if (!disabled && name.trim()) void onCreate(name.trim());
    }}>
      <input autoFocus aria-label="项目名称" placeholder="项目名称" value={name} maxLength={120}
        disabled={disabled} onChange={event => setName(event.target.value)} />
      <div className="wb-picker-actions">
        <button type="button" disabled={disabled} onClick={cancel}>取消</button>
        <button className="wb-picker-primary" disabled={disabled || !name.trim()}>创建项目</button>
      </div>
    </form> : <>
      {visible.length > 0 && <ul>{visible.map(project =>
        <li key={project.id}><button type="button" disabled={disabled} onClick={() => onOpen(project.id)}
          title={project.name} aria-label={`打开项目：${project.name}`}>
          <Folder size={17} aria-hidden="true" /><span>{project.name}</span><ChevronRight size={16} aria-hidden="true" />
        </button></li>)}</ul>}
      {(more || pagination.hasMore) && <button type="button" disabled={disabled || pagination.busy}
        onClick={() => { setExpanded(true); if (!more) pagination.more(); }}>更多项目</button>}
      <div className="wb-picker-actions">
        {onCreate && <button type="button" ref={createButton} className={empty ? "wb-picker-primary" : "wb-picker-create"}
          aria-label="在资料栏新建项目" disabled={disabled} onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" />新建项目</button>}
        <button type="button" disabled={disabled} onClick={onArchives}><Archive size={15} aria-hidden="true" />查看归档</button>
      </div>
    </>}
    {error && <p role="alert">{(creating || projects.length > 0) && error}
      <button type="button" disabled={disabled || loading} onClick={onRetry}>刷新项目</button></p>}
    {pagination.error && <p role="alert">{pagination.error}</p>}
  </div>;
}
