import { useLayoutEffect, useRef, useState } from "react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { Bold, Code, Italic, List, ListOrdered, Underline } from "lucide-react";
import { isSafeHttpUrl } from "../shell/safe-http-url";
import { NoteBody, type NoteFieldProps } from "./WorkbenchNoteField";

const tools = [
  ["bold", "加粗", Bold, "toggleBold"], ["italic", "斜体", Italic, "toggleItalic"],
  ["underline", "下划线", Underline, "toggleUnderline"], ["bulletList", "无序列表", List, "toggleBulletList"],
  ["orderedList", "有序列表", ListOrdered, "toggleOrderedList"], ["code", "行内代码", Code, "toggleCode"],
] as const;

// GFM supports constructs outside our editor schema. Never publish a partial
// parse: keep the original string unless the whole document round-trips.
function richDocument(editor: Editor, text: string) {
  if (/<(?!\/?u>)[a-z!/?]/i.test(text)) return null;
  try {
    const markdown = editor.markdown!;
    const doc = editor.schema.nodeFromJSON(markdown.parse(text));
    doc.check();
    const json = doc.toJSON();
    return markdown.serialize(json) === text ? json : null;
  } catch {
    return null;
  }
}

function loadDocument(editor: Editor, value: string) {
  const doc = value && richDocument(editor, value);
  editor.commands.setContent(doc || "", { emitUpdate: false });
  return value && !doc ? "rendered" : "rich";
}

export default function WorkbenchRichNoteEditor(props: NoteFieldProps) {
  const { value, disabled, readOnly, focus, label, describedBy } = props;
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<Editor | null>(null);
  const latest = useRef(props);
  const lastValue = useRef(value);
  const [mode, setMode] = useState<"rich" | "rendered" | "source">("rich");
  const source = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  function change(text: string) {
    lastValue.current = text;
    latest.current.onChange(text);
  }
  const [active, setActive] = useState<string[]>([]);
  useLayoutEffect(() => { latest.current = props; });

  useLayoutEffect(() => {
    const editor: Editor = new Editor({
      element: host.current!,
      extensions: [
        StarterKit.configure({
          link: { openOnClick: false, isAllowedUri: isSafeHttpUrl, autolink: false },
          trailingNode: false,
        }),
        Markdown.configure({ markedOptions: { breaks: true } }),
      ],
      content: "",
      editable: !latest.current.disabled && !latest.current.readOnly,
      editorProps: {
        attributes: { role: "textbox", "aria-multiline": "true", "aria-label": label,
          ...(describedBy ? { "aria-describedby": describedBy } : {}) },
        handlePaste(view, event) {
          const plain = event.clipboardData?.getData("text/plain");
          if (!plain) return !!event.clipboardData?.getData("text/html");
          if (view.state.selection.$from.parent.type.spec.code) {
            view.dispatch(view.state.tr.insertText(plain).scrollIntoView());
            return true;
          }
          // Prefer the plain Markdown representation to arbitrary clipboard HTML.
          if (/\n|\*\*|^[-*+] |^\d+\. |^#{1,6} |<u>|\x60/.test(plain)) {
            const doc = richDocument(editor, plain);
            if (doc && editor.commands.insertContent(doc.content)) return true;
            // Serialize a temporary selection replacement, never dispatch it.
            // This preserves the surrounding Markdown and the exact clipboard text.
            const marker = crypto.randomUUID();
            const marked = editor.markdown!.serialize(view.state.tr.insertText(marker).doc.toJSON());
            const offset = marked.indexOf(marker);
            const before = offset < 0 ? lastValue.current : marked.slice(0, offset);
            const after = offset < 0 ? "" : marked.slice(offset + marker.length);
            caret.current = before.length + plain.length;
            change(before + plain + after);
            setMode("source");
            return true;
          }
          view.dispatch(view.state.tr.insertText(plain).scrollIntoView());
          return true;
        },
        handleKeyDown(_view, event) {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
            event.preventDefault();
            host.current?.closest("form")?.requestSubmit();
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor }) => {
        change(editor.isEmpty ? "" : editor.getMarkdown());
      },
      onTransaction: ({ editor }) => {
        const next = tools.filter(([name]) => editor.isActive(name)).map(([name]) => name);
        setActive(current => current.join() === next.join() ? current : next);
      },
    });
    instance.current = editor;
    setMode(loadDocument(editor, lastValue.current));
    return () => { instance.current = null; editor.destroy(); };
  }, [label, describedBy]);

  useLayoutEffect(() => {
    const editor = instance.current;
    if (!editor) return;
    if (value !== lastValue.current) {
      lastValue.current = value;
      setMode(loadDocument(editor, value));
    }
    const editable = !disabled && !readOnly;
    if (editor.isEditable !== editable) editor.setEditable(editable, false);
  }, [value, disabled, readOnly]);

  useLayoutEffect(() => {
    if (disabled || readOnly) return;
    if (mode === "source" && source.current) {
      source.current.focus({ preventScroll: true });
      const offset = caret.current ?? source.current.value.length;
      source.current.setSelectionRange(offset, offset);
      caret.current = null;
    } else if (mode === "rich" && focus) instance.current?.commands.focus(undefined, { scrollIntoView: false });
  }, [focus, disabled, readOnly, mode]);

  return <div className="wb-note-field">
    {mode === "rich" ? <div className="wb-note-tools" role="group" aria-label="笔记格式">
      {tools.map(([name, title, Icon, command]) => <button key={name} type="button" aria-label={title} title={title}
        aria-pressed={active.includes(name)} disabled={disabled || readOnly}
        onMouseDown={event => event.preventDefault()}
        onClick={() => instance.current?.chain().focus()[command]().run()}>
        <Icon size={16} aria-hidden />
      </button>)}
    </div> : <>
      <div className="wb-note-tools">
        <button type="button" className="wb-note-mode" disabled={disabled || readOnly}
          onClick={() => setMode(mode === "source" ? "rendered" : "source")}>
          {mode === "source" ? "查看效果" : "编辑 Markdown"}
        </button>
        <span>保留原文格式</span>
      </div>
      {mode === "rendered" ? <NoteBody text={value} className="wb-note-original" /> :
        <textarea ref={source} className="wb-note-original" aria-label={label} aria-describedby={describedBy}
          disabled={disabled} readOnly={readOnly} spellCheck={false} rows={8} value={value}
          onChange={event => change(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />}
    </>}
    <div hidden={mode !== "rich"} className="wb-note-markdown wb-note-input" ref={host} data-empty={!value} />
  </div>;
}
