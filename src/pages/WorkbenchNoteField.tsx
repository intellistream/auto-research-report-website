import LoadingSkeleton from "../shell/LoadingSkeleton";
import { lazy, Suspense } from "react";
import { AsyncLoadBoundary } from "../shell/AsyncLoadBoundary";
import "./workbench-note-field.css";

const Markdown = lazy(() => import("./WorkbenchNoteMarkdown"));

export function NoteBody({ text, className = "" }: { text: string; className?: string }) {
  const plain = <span style={{ whiteSpace: "pre-wrap" }}>{text}</span>;
  return <div className={`wb-note-markdown ${className}`}>
    <AsyncLoadBoundary fallback={plain}><Suspense fallback={plain}>
      <Markdown text={text} />
    </Suspense></AsyncLoadBoundary>
  </div>;
}

const RichEditor = lazy(() => import("./WorkbenchRichNoteEditor"));

export type NoteFieldProps = {
  value: string; onChange: (text: string) => void; disabled?: boolean; readOnly?: boolean;
  label: string; focus?: boolean; required?: boolean; describedBy?: string;
};

export function NoteField(props: NoteFieldProps) {
  const { value, onChange, disabled, readOnly, label, focus, required, describedBy } = props;
  const fallback = <textarea aria-label={label} aria-describedby={describedBy} autoFocus={focus}
    value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
    readOnly={readOnly} required={required} placeholder="记录你的想法，支持 Markdown…" />;
  return <AsyncLoadBoundary fallback={fallback}>
    <Suspense fallback={<LoadingSkeleton layout="inline" label="正在加载编辑器…" />}><RichEditor {...props} /></Suspense>
  </AsyncLoadBoundary>;
}
