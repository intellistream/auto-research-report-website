import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowUp } from "lucide-react";
import type { AgentSkillName, MemberRole, ProjectKnowledgeSettings, StructuredReferenceChip } from "./workbench-agent-contracts";
import { SKILL_LABELS, type AgentWorkspaceState } from "./workbench-agent-state";
import { AGENT_SKILL_LABELS } from "./workbench-agent-skills";
import { reportDisplayTitle } from "./workbench-report-presentation";

export type ReportReferenceOption = { reference: StructuredReferenceChip; number: number; title?: string };
export interface WorkbenchAgentComposerProps {
  composer: AgentWorkspaceState["composer"]; memberRole?: MemberRole; disabled?: boolean; streaming: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>; reports: ReportReferenceOption[]; sections: StructuredReferenceChip[];
  onChange: (patch: Partial<AgentWorkspaceState["composer"]>) => void;
  onSelectSkill: (skill: AgentSkillName) => void; onAddReference: (reference: StructuredReferenceChip) => void;
  onSend: (text?: string) => void; onCancelTurn: () => void;
  settings: ProjectKnowledgeSettings;
}
type MentionOption = { id: string; label: string; description?: string; group: "操作" | "引用"; reason?: string; skill?: AgentSkillName; reference?: StructuredReferenceChip };
const skillDescriptions: Record<string, string> = { research_query: "生成一份新报告", decompose_report: "解读一份报告的结构", compare_reports: "对比本项目中的几份报告", note_lookup: "从你的笔记里找" };
export default function WorkbenchAgentComposer(props: WorkbenchAgentComposerProps) {
  const { composer, textareaRef } = props, listId = useId(), areaRef = useRef<HTMLDivElement>(null);
  const [mention, setMention] = useState<{ start: number; end: number; filter: string } | null>(null), [selected, setSelected] = useState(0), [browsing, setBrowsing] = useState(false);
  const readonly = props.memberRole === "viewer", disabled = props.disabled || readonly;
  // A chip row sits above the textarea, so a changed selection can change the
  // height the draft needs even when the text itself did not change.
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(200, Math.max(40, element.scrollHeight))}px`;
  }, [composer.text, composer.selectedSkill, composer.references, textareaRef]);
  // Closing the picker only closes it: the draft belongs to the user, including
  // literal @handles that never matched an option.
  function dismissMention(focus = false) {
    if (!mention) return;
    setMention(null);
    if (focus) textareaRef.current?.focus();
  }
  useEffect(() => {
    if (!mention) return;
    const outside = (event: PointerEvent) => { if (!areaRef.current?.contains(event.target as Node)) dismissMention(); };
    // Escape also cancels an IME candidate window; leave composition alone.
    const escape = (event: KeyboardEvent) => { if (event.isComposing || event.keyCode === 229) return; if (event.key === "Escape") { event.preventDefault(); dismissMention(true); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [mention, composer.text]);
  const keyword = mention?.filter.toLocaleLowerCase();
  const reportsById = new Map(props.reports.map(report => [report.reference.id, report]));
  const mentionOptions: MentionOption[] = [
    ...Object.entries(SKILL_LABELS).map(([skill, label]) => ({ id: skill, label: `@${label}`, description: skillDescriptions[skill], group: "操作" as const, skill: skill as AgentSkillName,
      reason: ["decompose_report", "compare_reports"].includes(skill) && !props.settings.use_reports ? "请先在可用资料中开启项目报告" : skill === "note_lookup" && !props.settings.use_notes ? "请先在可用资料中开启笔记" : undefined })),
    ...props.reports.map(({ reference, number, title }) => ({
      id: reference.id, label: `@报告：${title ?? reportDisplayTitle(reference.label)}`, description: `报告 #${number}`,
      group: "引用" as const, reference, reason: !props.settings.use_reports ? "请先在可用资料中开启项目报告" : undefined,
    })),
    ...props.sections.map(reference => ({ id: reference.id, label: `@章节：${reference.sectionTitle || reference.label}`, group: "引用" as const, reference, reason: !props.settings.use_reports ? "请先在可用资料中开启项目报告" : undefined })),
  ];
  const options = mentionOptions.filter(option => !keyword || [
    option.label, option.reference?.label, option.reference?.kind === "report" ? option.description : undefined,
  ].some(label => label?.toLocaleLowerCase().includes(keyword)));
  const active = Math.min(selected, Math.max(0, options.length - 1));
  const skillLabel = composer.selectedSkill ? AGENT_SKILL_LABELS[composer.selectedSkill] : "";
  function detect(value: string, caret: number) {
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(value.slice(0, caret));
    setMention(match ? { start: caret - match[1].length - 1, end: caret, filter: match[1] } : null); setSelected(0); setBrowsing(false);
  }
  // Sending always ships the draft verbatim. The trigger is only consumed when
  // the user explicitly picks an option, never as a side effect of pressing send.
  function submit() {
    if (disabled || props.streaming || !composer.text.trim()) return;
    setMention(null);
    props.onSend(composer.text);
  }
  function choose(option: MentionOption) {
    if (disabled || option.reason) return;
    if (mention && mention.start !== mention.end) props.onChange({ text: composer.text.slice(0, mention.start) + composer.text.slice(mention.end) });
    if (option.skill) props.onSelectSkill(option.skill);
    if (option.reference) props.onAddReference(option.reference);
    setMention(null); textareaRef.current?.focus();
  }
  return <div className="wb-agent-compose-area" ref={areaRef} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dismissMention(); }}>
    <form className="wb-agent-composer" onSubmit={event => { event.preventDefault(); submit(); }}>
      <div className="wb-agent-reference-bar">
        {composer.references.map(reference => {
          const report = reportsById.get(reference.id);
          return <span className="wb-agent-reference-chip" data-ref-id={reference.id} data-kind={reference.kind} key={reference.id} title={reference.label}>
            {report && <small className="wb-agent-reference-number">#{report.number}</small>}
            <span>{reference.kind === "report" ? report?.title ?? reportDisplayTitle(reference.label) : reference.label}</span>
            <button className="wb-agent-reference-remove" type="button" aria-label={`移除引用：${reference.label}`}
              onClick={() => props.onChange({ references: composer.references.filter(item => item.id !== reference.id) })}>×</button>
          </span>;
        })}
      </div>
      <label className="wb-sr-only" htmlFor={`${listId}-text`}>消息</label>
      <textarea id={`${listId}-text`} ref={textareaRef} rows={1} value={composer.text} placeholder="提出问题，或输入 @ 选择技能与报告引用" disabled={disabled}
        aria-autocomplete="list" aria-expanded={!!mention} aria-controls={mention ? listId : undefined}
        aria-activedescendant={mention && browsing && options.length ? `${listId}-${active}` : undefined}
        onChange={event => { props.onChange({ text: event.target.value }); detect(event.target.value, event.target.selectionStart); }}
        onClick={() => { if (!mention) return; const caret = textareaRef.current?.selectionStart ?? 0; if (caret < mention.start || caret > mention.end) dismissMention(); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); return; }
          if (mention) {
            if (options.length && ["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); setBrowsing(true); setSelected(browsing ? (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length : (event.key === "ArrowDown" ? 0 : options.length - 1)); return; }
            if (options.length && (browsing || options.length === 1) && !event.ctrlKey && !event.metaKey && ["Enter", "Tab"].includes(event.key)) { event.preventDefault(); choose(options[active]); return; }
          }
        }} />
      {mention && <div id={listId} className="wb-agent-mention-menu" role="listbox" aria-label="技能与引用">
        {options.length ? ["操作", "引用"].map(group => <div role="group" aria-label={group} key={group}><p className="wb-agent-mention-group-label">{group}</p>{options.map((option, index) => option.group === group && <button type="button" role="option" id={`${listId}-${index}`} key={option.id}
          className="wb-agent-mention-option" aria-label={option.label} aria-description={option.reason || option.description} aria-selected={browsing && index === active} aria-disabled={disabled || !!option.reason} tabIndex={-1} disabled={disabled} title={option.reason || option.reference?.label || option.description}
          data-reference-kind={option.reference?.kind}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}><span className="wb-agent-mention-row"><span className="wb-agent-mention-label">{option.label}</span><small>{option.reason || option.description}</small></span></button>)}</div>) : <p role="status">没有匹配的操作或引用</p>}
      </div>}
      <div className="wb-agent-composer-controls"><div className="wb-agent-composer-tools">
        <button type="button" className="wb-agent-composer-at" title="选择技能与引用" aria-label="选择技能与引用" aria-haspopup="listbox" aria-expanded={!!mention} aria-controls={mention ? listId : undefined} disabled={disabled}
          onClick={() => { if (mention) { dismissMention(true); return; } const caret = textareaRef.current?.selectionStart ?? composer.text.length; setMention({ start: caret, end: caret, filter: "" }); setSelected(0); setBrowsing(false); textareaRef.current?.focus(); }}>@</button>
        {composer.selectedSkill && <span className="wb-agent-skill-pill" data-kind="skill">
          <span className="wb-agent-skill-pill-label">{skillLabel}</span><span className="wb-agent-skill-pill-divider" aria-hidden="true" />
          <button type="button" className="wb-agent-skill-pill-remove" aria-label={`移除技能：${skillLabel}`} onClick={() => props.onChange({ selectedSkill: null })}>×</button>
        </span>}
        </div>
        {props.streaming ? <button type="button" className="wb-agent-cancel-execution" onClick={props.onCancelTurn}>取消当前执行</button>
          : <button type="submit" className="wb-agent-primary wb-agent-send" title="发送" aria-label="发送" disabled={disabled || !composer.text.trim()}><ArrowUp size={20} strokeWidth={2.25} aria-hidden="true" /></button>}
      </div>
    </form><p className="wb-agent-composer-hint">{readonly ? "当前账号可浏览、删除自己的内容，不能新增。" : "Ctrl / ⌘ + Enter 发送"}</p></div>;
}
