import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowUp, AtSign, Paperclip, Square, BookOpen, ScanSearch, FlaskConical, ClipboardCheck, X } from "lucide-react";
import { SelectionExcerpts, selectionKey } from "./AgentSelectionContext";
import type { MemberRole, ProjectKnowledgeSettings, StructuredReferenceChip } from "./workbench-agent-contracts";
import { READ_ONLY_ACCOUNT_NOTICE } from "./workbench-api";
import { workbenchActions } from "./workbench-action-menu";
import type { AgentWorkspaceState } from "./workbench-agent-state";
import { AGENT_SKILL_LABELS, NATURE_SKILLS, isNatureSkill, type ComposerSkill } from "./workbench-agent-skills";
import { reportDisplayTitle } from "./workbench-report-presentation";

import { selectionPrompts } from "./workbench-selection-prompts";

export type ReportReferenceOption = { reference: StructuredReferenceChip; number: number; title?: string };
export function SelectionSuggestions({ disabled, onChoose }: { disabled: boolean; onChoose: (text: string) => void }) {
  return <div className="wb-selection-suggestions" role="group" aria-label="选文快捷提问">
    {selectionPrompts.map(([label, text]) => <button key={label} type="button" disabled={disabled}
      onClick={() => onChoose(text)}>{label}</button>)}
  </div>;
}

export interface WorkbenchAgentComposerProps {
  selectionLength?: number;
  unverifiedPins?: ReadonlySet<string>;
  floatingMode?: "welcome" | "followUp";
  onAvailableSources?: () => void; sourcesDisabled?: boolean;
  composer: AgentWorkspaceState["composer"]; memberRole?: MemberRole; readOnly?: boolean; disabled?: boolean; sendPaused?: boolean; streaming: boolean;
  /** Only the local text draft; actions continue to obey disabled. */
  textDisabled?: boolean;
  /** Changes only when source revocation retires the previous input node. */
  revocationEditorEpoch?: number;
  textareaRef: RefObject<HTMLTextAreaElement | null>; localReferences?: StructuredReferenceChip[]; onUpload?: () => void;
  reports: ReportReferenceOption[]; sections: StructuredReferenceChip[];
  onTextInput?: (text: string) => void;
  onChange: (patch: Partial<AgentWorkspaceState["composer"]>) => void;
  onSelectSkill: (skill: ComposerSkill) => void; onAddReference: (reference: StructuredReferenceChip) => void;
  onSend: (text?: string) => void; onCancelTurn: () => void;
  settings: ProjectKnowledgeSettings; autoRetrieval?: boolean; natureSkills?: boolean;
}
const workflowIcons = { paper_reading: BookOpen, problem_definition: ScanSearch, method_design: FlaskConical, review_diagnosis: ClipboardCheck };
function WorkflowIcon({ skill }: { skill?: ComposerSkill }) {
  if (!isNatureSkill(skill)) return null;
  const Icon = workflowIcons[skill];
  return <Icon size={18} aria-hidden="true" />;
}
type MentionOption = { id: string; label: string; description?: string; group: "操作" | "研究工具" | "引用"; reason?: string; skill?: ComposerSkill; reference?: StructuredReferenceChip };
export default function WorkbenchAgentComposer(props: WorkbenchAgentComposerProps) {
  const { composer, textareaRef } = props, listId = useId(), areaRef = useRef<HTMLDivElement>(null);
  const excerpts = useContext(SelectionExcerpts);
  const inlineCount = !!excerpts && !!props.selectionLength && composer.references.length === 1;
  const suggest = props.floatingMode !== "welcome" && !composer.text && !composer.selectedSkill;
  const readonly = props.readOnly === true || props.memberRole === "viewer", disabled = props.disabled || readonly;
  const [mention, setMention] = useState<{ start: number; end: number; filter: string } | null>(null), [selected, setSelected] = useState(0), [browsing, setBrowsing] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const mentionOpen = !!mention && !disabled;
  useEffect(() => { if (disabled) setMention(null); }, [disabled]);
  // The floating host scrolls its composer; use the top layer to escape that clip.
  useLayoutEffect(() => {
    const menu = menuRef.current, input = textareaRef.current;
    if (!props.autoRetrieval || !mentionOpen || !menu || !input) return;
    const panel = input.closest<HTMLElement>(".wb-selection-assistant-panel");
    const form = input.closest<HTMLElement>("form");
    if (!panel || !form || typeof menu.showPopover !== "function") return;
    const position = () => {
      const bounds = panel.getBoundingClientRect(), anchor = form.getBoundingClientRect();
      const heading = panel.querySelector(":scope > header")?.getBoundingClientRect();
      const ceiling = Math.max(8, heading?.bottom ?? bounds.top + 56) + 8;
      const bottom = Math.min(bounds.bottom - 8, window.innerHeight - 8);
      const roomAbove = anchor.top - 8 - ceiling;
      const maxHeight = Math.max(40, Math.min(320, roomAbove >= 120 ? roomAbove : bottom - ceiling));
      const width = Math.max(1, Math.min(448, anchor.width, bounds.width - 32, window.innerWidth - 16));
      const left = Math.max(8, Math.min(anchor.left, bounds.right - width - 16, window.innerWidth - width - 8));
      Object.assign(menu.style, { position: "fixed", inset: "auto", margin: "0", left: `${left}px`, width: `${width}px`, maxHeight: `${maxHeight}px` });
      if (!menu.matches(":popover-open")) menu.showPopover();
      const height = menu.getBoundingClientRect().height;
      menu.style.top = `${roomAbove >= 120 ? Math.max(ceiling, anchor.top - height - 8) : ceiling}px`;
    };
    const onScroll = (event: Event) => { if (!menu.contains(event.target as Node)) position(); };
    position();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position); observer?.observe(panel); observer?.observe(form);
    window.addEventListener("resize", position); window.addEventListener("scroll", onScroll, true);
    return () => { observer?.disconnect(); window.removeEventListener("resize", position); window.removeEventListener("scroll", onScroll, true); if (menu.matches(":popover-open")) menu.hidePopover(); };
  }, [props.autoRetrieval, mentionOpen, textareaRef]);
  // A chip row sits above the textarea, so a changed selection can change the
  // height the draft needs even when the text itself did not change.
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(200, Math.max(40, element.scrollHeight))}px`;
  }, [composer.text, composer.selectedSkill, composer.references, textareaRef, props.revocationEditorEpoch]);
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
    ...workbenchActions(keyword ?? "", props.natureSkills === false).map(action => ({ ...action,
      reason: ["decompose_report", "compare_reports"].includes(action.skill) && !props.settings.use_reports ? "请先在使用范围中开启项目报告" : action.skill === "note_lookup" && !props.settings.use_notes ? "请先在使用范围中开启笔记" : action.skill === "public_daily_search" && !props.settings.use_public_daily ? "请先在使用范围中开启公开资料" : undefined })),
    ...props.reports.map(({ reference, number, title }) => ({
      id: reference.id, label: `@报告：${title ?? reportDisplayTitle(reference.label)}`, description: `报告 #${number}`,
      group: "引用" as const, reference, reason: !props.settings.use_reports ? "请先在使用范围中开启项目报告" : undefined,
    })),
    ...(props.localReferences || []).map(reference => ({ id: reference.id, label: `@${reference.kind === "note" ? "笔记" : "文件"}：${reference.label}`, group: "引用" as const, reference, reason: reference.kind === "note" && !props.settings.use_notes ? "请先在使用范围中开启笔记" : undefined })),

    ...props.sections.map(reference => ({ id: reference.id, label: `@章节：${reference.sectionTitle || reference.label}`, group: "引用" as const, reference, reason: !props.settings.use_reports ? "请先在使用范围中开启项目报告" : undefined })),
  ];
  const options = mentionOptions.filter(option => option.skill || (!keyword ? props.natureSkills === false : [
    option.label, option.reference?.label, option.reference?.kind === "report" ? option.description : undefined,
  ].some(label => label?.toLocaleLowerCase().includes(keyword))));
  const active = Math.min(selected, Math.max(0, options.length - 1));
  const skillLabel = composer.selectedSkill ? isNatureSkill(composer.selectedSkill) ? NATURE_SKILLS[composer.selectedSkill].label : AGENT_SKILL_LABELS[composer.selectedSkill] : "";
  useLayoutEffect(() => {
    if (mentionOpen) menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [mentionOpen, active, mention?.filter]);
  function detect(value: string, caret: number) {
    if (disabled) { setMention(null); return; }
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(value.slice(0, caret));
    setMention(match ? { start: caret - match[1].length - 1, end: caret, filter: match[1] } : null); setSelected(0); setBrowsing(false);
  }
  // Sending always ships the draft verbatim. The trigger is only consumed when
  // the user explicitly picks an option, never as a side effect of pressing send.
  function submit() {
    if (disabled || props.sendPaused || props.streaming || !composer.text.trim()) return;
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
      <div className="wb-agent-reference-bar" aria-label="当前对话的临时资料库">
        {!!composer.references.length && <small className="wb-materials-label">已选资料 · {composer.references.length}</small>}
        {composer.references.map(item => {
          const reference = props.unverifiedPins?.has(item.id)
            ? { ...item, label: "待核实的项目资料", unavailable: true } : item;
          const report = reportsById.get(reference.id);
          const quote = reference.kind === "public_selection" && excerpts?.get(selectionKey(reference));
          const version = reference.parseVersion ?? reference.reportVersion ?? reference.pinnedRevision
            ?? reference.noteVersion ?? reference.dailyVersion;
          return <span className="wb-agent-reference-chip" data-ref-id={reference.id} data-kind={reference.kind} key={reference.id} title={reference.label}>
            {report && <small className="wb-agent-reference-number">#{report.number}</small>}
            <span>{quote || (reference.kind === "report" ? report?.title ?? reportDisplayTitle(reference.label) : reference.label)}</span>
            {inlineCount && <small>{props.selectionLength} 字</small>}
            {!reference.unavailable && version && <small title={version}>版本 {version.slice(0, 8)}</small>}
            <button className="wb-agent-reference-remove" title="移除只取消优先使用，原文件仍可检索" type="button" aria-label={`移除引用：${reference.label}`} disabled={disabled}
              onClick={() => { if (!disabled) props.onChange({ references: composer.references.filter(item => item.id !== reference.id) }); }}><X size={14} aria-hidden /></button>
          </span>;
        })}
      </div>
    {composer.selectedSkill === "feedback_lookup" && <fieldset disabled={disabled || props.streaming} className="wb-feedback-query-filters"><legend>本人反馈查询范围</legend>
        <label>原文或说明关键词<input maxLength={4000} value={composer.feedbackLookup?.query || ""} onChange={event => props.onChange({ feedbackLookup: { limit: 10, ...composer.feedbackLookup, offset: 0, query: event.target.value } })} /></label>
        <label>反馈状态<select value={composer.feedbackLookup?.state || ""} onChange={event => props.onChange({ feedbackLookup: { query: "", limit: 10, ...composer.feedbackLookup, offset: 0, state: event.target.value || null } })}><option value="">全部</option><option value="active">有效</option><option value="withdrawn">已撤回</option></select></label>
        <label>评价<select value={composer.feedbackLookup?.rating || ""} onChange={event => props.onChange({ feedbackLookup: { query: "", limit: 10, ...composer.feedbackLookup, offset: 0, rating: event.target.value || null } })}><option value="">全部</option><option value="helpful">有帮助</option><option value="problem">存在问题</option></select></label>
        <label>审核状态<select value={composer.feedbackLookup?.status || ""} onChange={event => props.onChange({ feedbackLookup: { query: "", limit: 10, ...composer.feedbackLookup, offset: 0, status: event.target.value || null } })}><option value="">全部</option><option value="pending">待审核</option><option value="needs_evidence">资料不足</option><option value="accepted">已采纳</option><option value="declined">未采纳</option></select></label>
        <p>留空关键词可查询全部；输入问题后点击发送。修改问题会从第一页重新查询。</p>
      </fieldset>}
      {!!props.selectionLength && (!inlineCount || suggest) && <div className="wb-topic-question">
        {!inlineCount && <span>已引用 {props.selectionLength} 字</span>}
        {suggest && <SelectionSuggestions disabled={disabled || props.streaming}
          onChoose={text => { props.onChange({ text }); textareaRef.current?.focus(); }} />}
      </div>}
      <label className="wb-sr-only" htmlFor={`${listId}-text`}>消息</label>
      <textarea key={props.revocationEditorEpoch} id={`${listId}-text`} ref={textareaRef} rows={1} value={composer.text} placeholder={props.selectionLength ? "针对这段原文提问…" : props.floatingMode === "followUp" ? "继续追问…" : "有什么想问的？"} disabled={readonly || (props.textDisabled ?? props.disabled)}
        aria-autocomplete="list" aria-expanded={mentionOpen} aria-controls={mentionOpen ? listId : undefined}
        aria-activedescendant={mentionOpen && browsing && options.length ? `${listId}-${active}` : undefined}
        onChange={event => { if (props.onTextInput) props.onTextInput(event.target.value); else props.onChange({ text: event.target.value }); detect(event.target.value, event.target.selectionStart); }}
        onClick={() => { if (!mention) return; const caret = textareaRef.current?.selectionStart ?? 0; if (caret < mention.start || caret > mention.end) dismissMention(); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (mention && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismissMention(true); return; }
          if (event.key === "Enter" && !event.shiftKey && !event.altKey && (!mentionOpen || event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); return; }
          if (mentionOpen) {
            if (options.length && ["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); setBrowsing(true); setSelected(browsing ? (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length : (event.key === "ArrowDown" ? 0 : options.length - 1)); return; }
            if (!event.shiftKey && options.length && (browsing || options.length === 1) && !event.ctrlKey && !event.metaKey && ["Enter", "Tab"].includes(event.key)) { event.preventDefault(); choose(options[active]); return; }
          }
        }} />
      {mentionOpen && <div id={listId} ref={menuRef} popover={props.autoRetrieval && typeof HTMLElement.prototype.showPopover === "function" ? "manual" : undefined} className="wb-agent-mention-menu" role="listbox" aria-label="技能与引用">
        {options.length ? ["操作", "研究工具", "引用"].filter(group => options.some(option => option.group === group)).map(group => <div role="group" aria-label={group} key={group}><p className="wb-agent-mention-group-label">{group}</p>{options.map((option, index) => option.group === group && <button type="button" role="option" id={`${listId}-${index}`} key={option.id}
          className="wb-agent-mention-option" aria-label={option.label} aria-description={option.reason || option.description} aria-selected={browsing && index === active} aria-disabled={disabled || !!option.reason} tabIndex={-1} disabled={disabled} title={option.reason || option.reference?.label || option.description}
          data-reference-kind={option.reference?.kind}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}><WorkflowIcon skill={option.skill} /><span className="wb-agent-mention-row"><span className="wb-agent-mention-label">{option.label}</span><small>{option.reason || option.description}</small></span></button>)}</div>) : <p role="status">没有匹配的操作或引用</p>}
      </div>}
      <div className="wb-agent-composer-controls"><div className="wb-agent-composer-tools">
        <button type="button" className="wb-agent-composer-at" title="选择技能与引用" aria-label="选择技能与引用" aria-haspopup="listbox" aria-expanded={!!mention} aria-controls={mention ? listId : undefined} disabled={disabled}
          onClick={() => { if (mention) { dismissMention(true); return; } const caret = textareaRef.current?.selectionStart ?? composer.text.length; setMention({ start: caret, end: caret, filter: "" }); setSelected(0); setBrowsing(false); textareaRef.current?.focus(); }}><AtSign size={18} aria-hidden="true" /></button>
        {props.onUpload && <button type="button" className="wb-agent-attach" aria-label="上传文献" title="上传并引用" disabled={disabled} onClick={props.onUpload}><Paperclip size={18} aria-hidden="true" /></button>}
        {props.onAvailableSources && <button type="button" className="wb-agent-composer-sources" aria-label="使用范围" title="使用范围"
          aria-haspopup="dialog" disabled={props.sourcesDisabled} onClick={props.onAvailableSources}><BookOpen size={18} aria-hidden="true" /></button>}
        {composer.selectedSkill && <span className="wb-agent-skill-pill" data-kind="skill">
          <span className="wb-agent-skill-pill-label">{skillLabel}</span><span className="wb-agent-skill-pill-divider" aria-hidden="true" />
          <button type="button" className="wb-agent-skill-pill-remove" aria-label={`移除技能：${skillLabel}`} disabled={disabled} onClick={() => { if (!disabled) props.onChange({ selectedSkill: null }); }}>×</button>
        </span>}
        </div>
        {props.streaming ? <button type="button" className="wb-agent-send" aria-label="停止生成" title="停止生成" onClick={props.onCancelTurn}><Square size={14} fill="currentColor" aria-hidden="true" /></button>
          : <button type="submit" className="wb-agent-primary wb-agent-send" title="发送" aria-label="发送" disabled={disabled || props.sendPaused || !composer.text.trim()}><ArrowUp size={20} strokeWidth={2.25} aria-hidden="true" /></button>}
      </div>
    </form>{readonly && <p className="wb-agent-composer-hint">{props.readOnly === true ? READ_ONLY_ACCOUNT_NOTICE : "当前账号仅可浏览和删除自己的内容。"}</p>}</div>;
}
