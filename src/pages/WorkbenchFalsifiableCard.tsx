import { DeferredDetails } from "./DeferredDetails";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AgentApiError } from "./workbench-agent-contracts";
import { judgmentSubmissionErrors, type JudgmentPage, type MatrixPage } from "./workbench-project-judgments-api";
import type { Conditions, ExperimentPlan, FalsifiableJudgmentCard, ProjectEvidenceItem, RouteFields, WriteJudgment } from "./workbench-research-contracts";
import "./workbench-project-judgments.css";
import { JudgmentSourceLink, VerifiedSourceButton } from "./WorkbenchJudgmentSourceLink";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { JudgmentNote } from "./workbench-judgment-notes";
import { WorkbenchJudgmentHistorySources } from "./WorkbenchJudgmentHistorySources";

const fields: Record<keyof RouteFields, string> = { nearestWorkGap: "近邻后续工作缝隙", sourceEvidence: "原文页码证据", brokenAssumption: "打破的隐含前提", coreBarrier: "核心壁垒", criticalConditions: "仍待验证临界条件", withdrawalCriterion: "撤回假设条件" };
const experiments = { baseline: "基线", intervention: "干预", metric: "指标", decisionRule: "判定规则" } as const;
const conditionLabels = { hardware: "硬件", model: "模型", precision: "精度", parallelism: "并行方式", workload: "负载", memoryBudget: "内存预算", baselineTuning: "基线调优", metric: "对比指标" };
const conditionFields = ["hardware", "model", "precision", "parallelism", "workload", "memoryBudget", "baselineTuning", "metric"] as const;
type Props = {
  card: FalsifiableJudgmentCard;
  evidence: readonly ProjectEvidenceItem[];
  matrix?: MatrixPage;
  onOpenNote?: (id: string) => void;
  onOriginal?: (anchor: LocalFileAnchor) => void;
  loadHistory?: (id: string, cursor?: string) => Promise<JudgmentPage>;
  resolveEvidence?: (ids: readonly string[]) => Promise<ProjectEvidenceItem[]>;
  loadNotes?: (requiredId?: string) => Promise<JudgmentNote[]>;
  prepareEdit?: () => void;
  onSave: (input: WriteJudgment, expectedRevision: number) => Promise<unknown>;
  onDelete: (expectedRevision: number) => Promise<unknown>; readOnly?: boolean;
};
type NoteChoice = { action: "keep"; expectedVersion?: number } | { action: "clear" } | { action: "link"; id: string; version: number };
export function WorkbenchFalsifiableCard(props: Props) {
  // A concurrent scientific revision must not erase an author's draft. A source
  // invalidation must erase it, including any cached evidence and history.
  const accessKey = JSON.stringify([props.card.needsReview, props.card.dependencyIssues, props.card.unlinkedEvidence, props.card.unlinkedRelations]);
  return <CardEditor key={`${props.card.projectId}:${props.card.id}:${accessKey}`} {...props} />;
}
function CardEditor({ card, evidence: pins, matrix, onOpenNote, onOriginal, loadHistory, resolveEvidence, loadNotes, prepareEdit, onSave, onDelete, readOnly = false }: Props) {
  const [opening, setOpening] = useState(false);
  const [editing, setEditing] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const [baseRevision, setBaseRevision] = useState(card.revision);
  const [baseNoteId, setBaseNoteId] = useState(card.noteId);
  const [noteChoice, setNoteChoice] = useState<NoteChoice>({ action: "keep" });
  const [notes, setNotes] = useState<JudgmentNote[]>([]);
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [mechanismKey, setMechanismKey] = useState(card.mechanismKey);
  const [claim, setClaim] = useState(card.claim);
  const [route, setRoute] = useState<RouteFields>(card.route);
  const [experiment, setExperiment] = useState<ExperimentPlan>(card.experiment ?? { baseline: "", intervention: "", metric: "", decisionRule: "", executionEvidenceIds: [] });
  const [conditions, setConditions] = useState<Conditions>(card.conditions);
  // Selected evidence can be on a later page. Never infer that it has
  // been removed just because the editor has not fetched that page.
  const [supporting, setSupporting] = useState(() => card.supportingEvidenceIds);
  const [counter, setCounter] = useState(() => card.counterEvidenceIds);
  const completeRelations = matrix?.projectId === card.projectId && matrix.nextCursor === null;
  const [relationsLoaded, setRelationsLoaded] = useState(completeRelations);
  const initialUnknown = () => Object.fromEntries((completeRelations ? matrix.items : [])
    .filter(item => item.judgmentId === card.id && item.judgmentRevision === card.revision && item.relation === "unknown")
    .map(item => [item.evidenceId, item.unknownReason ?? ""]));
  const [unknown, setUnknown] = useState<Record<string, string>>(initialUnknown);
  const [extra, setExtra] = useState<ProjectEvidenceItem[]>([]);
  const evidence = useMemo(() => extra.length
    ? [...new Map([...extra, ...pins].map(item => [item.id, item])).values()] : pins, [extra, pins]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [status, setStatus] = useState(card.epistemicStatus);
  const disabled = readOnly || pending;
  const stale = baseRevision !== card.revision;
  function resetDraft() {
    setBaseNoteId(card.noteId); setNoteChoice({ action: "keep" }); setNotes([]); setNotesLoaded(false);
    setBaseRevision(card.revision); setMechanismKey(card.mechanismKey); setClaim(card.claim);
    setRoute(card.route); setExperiment(card.experiment ?? { baseline: "", intervention: "", metric: "", decisionRule: "", executionEvidenceIds: [] });
    setConditions(card.conditions); setSupporting(card.supportingEvidenceIds); setCounter(card.counterEvidenceIds);
    setUnknown(initialUnknown()); setRelationsLoaded(completeRelations); setStatus(card.epistemicStatus); setExtra([]); setErrors({}); setMessage("");
  }
  useEffect(() => {
    if (!hasDraft && !unavailable && !deleted) resetDraft();
  }, [card, matrix, hasDraft, unavailable, deleted]); // Keep a draft bound to its original revision, including while viewing the original.
  function loseAccess() {
    setBaseNoteId(null); setNoteChoice({ action: "clear" }); setNotes([]); setNotesLoaded(false);
    setMechanismKey(""); setClaim(""); setRoute({}); setSupporting([]); setCounter([]); setUnknown({}); setExtra([]);
    setExperiment({ baseline: "", intervention: "", metric: "", decisionRule: "", executionEvidenceIds: [] });
    setConditions({}); setErrors({}); setUnavailable(true);
  }
  async function readNotes() {
    if (!loadNotes) return;
    setPending(true); setNotes([]); setNotesLoaded(false); setMessage("");
    const requiredId = noteChoice.action === "link" ? noteChoice.id : noteChoice.action === "keep" ? baseNoteId ?? undefined : undefined;
    try {
      const items = await loadNotes(requiredId);
      if (items.some(note => note.projectId !== card.projectId)) throw new Error("Foreign project note");
      if (requiredId && !items.some(note => note.noteId === requiredId)) { loseAccess(); return; }
      setNotes(items); setNotesLoaded(true);
      if (noteChoice.action === "keep" && noteChoice.expectedVersion === undefined && baseNoteId) {
        const current = items.find(note => note.noteId === baseNoteId);
        if (current) setNoteChoice({ action: "keep", expectedVersion: current.version });
      }
    } catch (error) {
      if (accessDenied(error)) loseAccess();
      else setMessage("笔记读取未完成，已保留关联草稿，请重新读取。");
    } finally { setPending(false); }
  }
  async function toggleEditor() {
    if (editing) { setEditing(false); return; }
    const available = new Set(evidence.filter(pin => pin.projectId === card.projectId).map(pin => pin.id));
    const missing = [...new Set([...supporting, ...counter, ...Object.keys(unknown), ...experiment.executionEvidenceIds])].filter(id => !available.has(id));
    if (missing.length && resolveEvidence) {
      setMessage(""); setPending(true);
      try {
        const loaded = await resolveEvidence(missing);
        if (new Set(loaded.map(pin => pin.id)).size !== missing.length || loaded.some(pin => pin.projectId !== card.projectId || !missing.includes(pin.id))) {
          throw new Error("Missing evidence");
        }
        setExtra(previous => [...previous, ...loaded]);
      } catch (error) {
        if (accessDenied(error)) { loseAccess(); return; }
        setMessage("原有引用暂时无法核对，请刷新资料后重试。");
        return;
      } finally { setPending(false); }
    }
    setMessage(""); setHasDraft(true); setEditing(true);
  }
  // Only enter the editor after the full, revision-matched relationships have been applied.
  useEffect(() => {
    if (!opening || disabled || stale || !relationsLoaded || unavailable || deleted) return;
    setOpening(false);
    void toggleEditor();
  }, [opening, disabled, stale, relationsLoaded, unavailable, deleted]);
  function input(readiness: "draft" | "ready", lifecycle = card.lifecycle): WriteJudgment {
    return { mechanismKey, claim, route, experiment, conditions, supportingEvidenceIds: supporting,
      counterEvidenceIds: counter, epistemicStatus: status, lifecycle, readiness,
      ...(noteChoice.action === "clear" ? { noteId: null } : noteChoice.action === "link"
        ? { noteId: noteChoice.id, expectedNoteVersion: noteChoice.version }
        : noteChoice.expectedVersion === undefined ? {} : { expectedNoteVersion: noteChoice.expectedVersion }),
      // Omitting this field preserves unknown relations on the server when the
      // caller has not loaded the complete matrix. Never replace a partial page.
      ...(relationsLoaded ? { mechanismEntries: [
        ...supporting.map(evidenceId => ({ evidenceId, relation: "supports" as const })),
        ...counter.map(evidenceId => ({ evidenceId, relation: "refutes" as const })),
        ...Object.entries(unknown).map(([evidenceId, unknownReason]) => ({ evidenceId, relation: "unknown" as const, unknownReason: unknownReason.trim() })),
      ] } : {}) };
  }
  function validate(): Record<string, string> {
    const result: Record<string, string> = {};
    if (!claim.trim()) result.claim = "请填写判断内容";
    for (const field of Object.keys(fields) as (keyof RouteFields)[]) if (!route[field]?.trim()) result[`route.${field}`] = `请填写${fields[field]}`;
    for (const field of Object.keys(experiments) as (keyof typeof experiments)[]) if (!experiment[field].trim()) result[`experiment.${field}`] = `请填写${experiments[field]}`;
    const resolvable = (id: string) => {
      const item = evidence.find(item => item.projectId === card.projectId && item.id === id);
      return !!item && !card.unlinkedEvidence?.some(pin => pin.id === id) && !!(item.locator.page
        || item.locator.section?.trim() || item.locator.locationId && item.locator.parseVersion);
    };
    for (const [ids, label] of [[supporting, "支持证据"], [counter, "反证"]] as const) {
      ids.forEach(id => {
        if (!resolvable(id)) result[`evidence.${id}`] = `${label}缺少可访问的原文定位，请补充页码、章节或固定解析位置`;
      });
    }
    if (status === "refuted") {
      if (!counter.some(resolvable)) result.counterEvidenceIds = "请选择至少一条含原文定位的可访问反证";
    } else if (status === "inconclusive") {
      if (![...supporting, ...counter].some(resolvable)) result.supportingEvidenceIds = "请选择至少一条含原文定位的支持证据或反证";
    } else if (!supporting.some(resolvable)) result.supportingEvidenceIds = "请选择至少一条含原文定位的可访问支持证据";
    return result;
  }
  async function perform(action: () => Promise<unknown>, success = "已保存", submitted?: WriteJudgment) {
    setMessage(""); setPending(true);
    try { await action(); setMessage(success); setConfirmDelete(false); }
    catch (error) {
      if (accessDenied(error)) { loseAccess(); return; }
      setErrors(judgmentSubmissionErrors(error, submitted));
      setMessage(error instanceof AgentApiError && error.status === 409 ? "版本冲突：判断或关联笔记已有更新，草稿已保留，请核对后再保存。" : "保存失败，请检查字段和来源权限后重试。");
    } finally { setPending(false); }
  }
  function save(readiness: "draft" | "ready", lifecycle = card.lifecycle) {
    const invalid = readiness === "ready" || status === "supported_in_scope" ? validate() : {};
    if (!mechanismKey || mechanismKey.length > 200 || /\s/.test(mechanismKey)) invalid.mechanismKey = "机制名称须为 1–200 个字符，不能含空格";
    for (const [id, reason] of Object.entries(unknown)) if (!reason.trim()) invalid[`unknown.${id}`] = "请说明未知原因";
    setErrors(invalid);
    if (!Object.keys(invalid).length) {
      const submitted = input(readiness, lifecycle);
      void perform(async () => { await onSave(submitted, baseRevision); setHasDraft(false); setEditing(false); }, "已保存", submitted);
    }
  }
  async function erase() {
    await onDelete(card.revision);
    setBaseNoteId(null); setNoteChoice({ action: "clear" }); setNotes([]); setNotesLoaded(false);
    setMechanismKey(""); setClaim(""); setRoute({}); setSupporting([]); setCounter([]); setUnknown({}); setExtra([]); setErrors({});
    setExperiment({ baseline: "", intervention: "", metric: "", decisionRule: "", executionEvidenceIds: [] });
    setConditions({ unknownFields: [] }); setDeleted(true);
  }
  if (deleted) return <section className="wb-judgments-panel" aria-label="判断卡删除收据"><p role="status">此判断卡及其修订记录已永久删除。</p></section>;
  if (unavailable) return <section className="wb-judgments-panel" aria-label="判断来源不可用"><p role="status">来源或判断已不可访问，请重新加载项目。</p></section>;
  const errorFor = (field: string) => errors[field] && <span id={`judgment-${card.id}-${field}-error`} role="alert">{errors[field]}</span>;
  const describedBy = (field: string) => errors[field] ? `judgment-${card.id}-${field}-error` : undefined;
  const noteValue = noteChoice.action === "link" ? JSON.stringify([noteChoice.id, noteChoice.version]) : noteChoice.action;
  const knownChoice = noteChoice.action !== "link" || notes.some(note => note.noteId === noteChoice.id && note.version === noteChoice.version);
  return <section className="wb-judgments-panel wb-falsifiable-card" aria-label="探新破局判断卡">
    <header><h2>{card.mechanismKey || "探新卡"}</h2>
      <span className="wb-state" data-state={card.lifecycle === "retracted" ? "retracted" : card.epistemicStatus}>
        {card.lifecycle === "retracted" ? "已科学撤回" : { hypothesis: "待验证", supported_in_scope: "已验证 · 限当前条件", refuted: "已被反证", inconclusive: "尚无定论" }[card.epistemicStatus]}
      </span>
      <button disabled={disabled && (!prepareEdit || editing || pending)} onClick={() => {
        if (readOnly && prepareEdit) { setOpening(true); prepareEdit(); }
        else void toggleEditor();
      }}>{editing ? "查看原稿" : "修订"}</button>
    </header>
    {card.needsReview && <p role="alert">来源关联已变化，待复核</p>}
    {editing && stale && <div role="alert">已有新修订，草稿仍基于修订 {baseRevision}。<button disabled={disabled} onClick={resetDraft}>放弃草稿并载入新修订</button></div>}
    {(editing || card.noteId) && <p>关联笔记：{card.noteId ? onOpenNote ? <button onClick={() => onOpenNote(card.noteId!)}>打开笔记</button> : card.noteId : "未关联"}</p>}
    {!editing ? <Summary card={card} /> : <>
    <fieldset disabled={disabled}><legend>关联项目笔记</legend>
      <button type="button" disabled={!loadNotes} onClick={() => void readNotes()}>{notesLoaded ? "刷新项目笔记" : "读取项目笔记"}</button>
      <label>笔记关系<select value={noteValue} onChange={event => {
        if (event.target.value === "keep") { setNoteChoice({ action: "keep", expectedVersion: notes.find(note => note.noteId === baseNoteId)?.version }); return; }
        if (event.target.value === "clear") { setNoteChoice({ action: "clear" }); return; }
        const note = notes.find(note => JSON.stringify([note.noteId, note.version]) === event.target.value);
        if (note) setNoteChoice({ action: "link", id: note.noteId, version: note.version });
      }}><option value="keep">{baseNoteId ? "保留现有笔记关联" : "保持未关联"}{noteChoice.action === "keep" && noteChoice.expectedVersion ? ` · 已核对 v${noteChoice.expectedVersion}` : ""}</option>
        <option value="clear">解除笔记关联</option>
        {!knownChoice && noteChoice.action === "link" && <option value={noteValue}>草稿笔记 · v{noteChoice.version}（待核对）</option>}
        {notes.map(note => <option key={note.noteId} value={JSON.stringify([note.noteId, note.version])}>{(note.noteMarkdown || note.highlightText || "笔记").slice(0, 80)} · v{note.version}</option>)}
      </select></label>{errorFor("noteId")}{errorFor("expectedNoteVersion")}
      {notes.filter(note => note.noteId === (noteChoice.action === "link" ? noteChoice.id : noteChoice.action === "keep" ? baseNoteId : null)).map(note =>
        <NotePreview card={card} key={note.noteId} note={note} onOriginal={onOriginal} />)}
      {noteChoice.action === "clear" && <p>保存后解除关联，笔记本身仍保留。</p>}
    </fieldset>
    <fieldset disabled={disabled}><legend>判断与六个标准字段</legend>
      <label>机制名称<input maxLength={200} value={mechanismKey} onChange={e => setMechanismKey(e.target.value)} aria-invalid={!!errors.mechanismKey} aria-describedby={describedBy("mechanismKey")} /></label>{errorFor("mechanismKey")}
      <label>判断内容<textarea value={claim} onChange={e => setClaim(e.target.value)} aria-invalid={!!errors.claim} aria-describedby={describedBy("claim")} /></label>{errorFor("claim")}
      {(Object.keys(fields) as (keyof RouteFields)[]).map(field => <div key={field}><label>{fields[field]}<textarea value={route[field] ?? ""} onChange={e => setRoute({ ...route, [field]: e.target.value })} aria-invalid={!!errors[`route.${field}`]} aria-describedby={describedBy(`route.${field}`)} /></label>{errorFor(`route.${field}`)}</div>)}
      <label>科学状态<select value={status} onChange={e => setStatus(e.target.value as typeof status)}><option value="hypothesis">待验证假说</option><option value="supported_in_scope">条件内得到支持</option><option value="refuted">已被反证</option><option value="inconclusive">尚无定论</option></select></label>
    </fieldset>
    <fieldset disabled={disabled}><legend>实验设计</legend>{(Object.keys(experiments) as (keyof typeof experiments)[]).map(field => <div key={field}><label>{experiments[field]}<textarea value={experiment[field]} onChange={e => setExperiment({ ...experiment, [field]: e.target.value })} aria-invalid={!!errors[`experiment.${field}`]} aria-describedby={describedBy(`experiment.${field}`)} /></label>{errorFor(`experiment.${field}`)}</div>)}</fieldset>
    <fieldset disabled={disabled}><legend>实验条件（未填表示未知）</legend>{conditionFields.map(field => <label key={field}>{conditionLabels[field]}<input value={conditions[field] ?? ""} onChange={e => setConditions({ ...conditions, [field]: e.target.value.trim() ? e.target.value : null })} /></label>)}
      {!!conditions.unknownFields?.length && <p>未核查条件：{conditions.unknownFields.join("、")}</p>}
    </fieldset>
    <fieldset disabled={disabled}><legend>支持、反证与未知</legend>
      {!relationsLoaded && <p>完整矩阵尚未载入，已有未知关系将保留；载入后可编辑未知原因。
        {completeRelations && <button onClick={resetDraft}>放弃草稿并载入完整矩阵</button>}</p>}
      {evidence.filter(item => item.projectId === card.projectId && !card.unlinkedEvidence?.some(pin => pin.id === item.id)).map((item, index) => {
        const title = item.displayName || (item.kind === "local_file" ? "本地文件 " + (index + 1) : item.sourceKey);
        const label = `${title} · ${item.pinnedRevision} · ${item.locator.section || item.locator.locationId || `页 ${item.locator.page ?? "未知"}`}`;
        const relation = supporting.includes(item.id) ? "supports" : counter.includes(item.id) ? "refutes" : Object.hasOwn(unknown, item.id) ? "unknown" : "";
        return <div key={item.id} className="wb-judgment-evidence"><p>{label}</p><small>{readDepthLabels[item.readDepth]} · {item.evidenceLevel || "证据级别未知"}</small>
          <JudgmentSourceLink judgmentId={card.id} revision={card.revision} item={item} onOriginal={onOriginal} />
          <DeferredDetails title="来源条件">{() => <dl>{conditionFields.map(key => <div key={key}><dt>{conditionLabels[key]}</dt><dd>{item.conditions[key] || "未知"}</dd></div>)}</dl>}</DeferredDetails>
          <label>证据关系<select aria-label={`证据关系 · ${label}`} value={relation} onChange={e => {
            const next = e.target.value;
            setSupporting(previous => [...previous.filter(id => id !== item.id), ...(next === "supports" ? [item.id] : [])]);
            setCounter(previous => [...previous.filter(id => id !== item.id), ...(next === "refutes" ? [item.id] : [])]);
            setUnknown(previous => { const result = { ...previous }; delete result[item.id]; if (next === "unknown") result[item.id] = previous[item.id] ?? ""; return result; });
          }}><option value="">未关联</option><option value="supports">支持</option><option value="refutes">反证</option><option value="unknown" disabled={!relationsLoaded}>未知</option></select></label>
          {relation === "unknown" && <><label>未知原因<textarea maxLength={2000} aria-label={`未知原因 · ${label}`} value={unknown[item.id]} onChange={e => setUnknown({ ...unknown, [item.id]: e.target.value })} aria-invalid={!!errors[`unknown.${item.id}`]} aria-describedby={describedBy(`unknown.${item.id}`)} /></label>{errorFor(`unknown.${item.id}`)}</>}
          {(relation === "supports" || relation === "refutes") && errorFor(`evidence.${item.id}`)}
        </div>;
      })}{!evidence.some(item => item.projectId === card.projectId) && <p>暂无可访问材料，机制关系未知。</p>}{errorFor("supportingEvidenceIds")}{errorFor("counterEvidenceIds")}
      {[...supporting.map((id, index) => ({ id, field: `supportingEvidenceIds.${index}` })), ...counter.map((id, index) => ({ id, field: `counterEvidenceIds.${index}` }))]
        .filter(item => !evidence.some(pin => pin.projectId === card.projectId && pin.id === item.id) || card.unlinkedEvidence?.some(pin => pin.id === item.id))
        .map(item => <p key={item.field}>来源尚未载入或已不可访问 · {item.id}{errorFor(`evidence.${item.id}`)}</p>)}
    </fieldset>
    <div className="wb-judgment-actions"><button disabled={disabled} onClick={() => save("draft")}>保存草稿</button><button disabled={disabled} onClick={() => save("ready")}>提交判断</button><button disabled={disabled || card.lifecycle === "retracted"} onClick={() => save(card.readiness ?? "draft", "retracted")}>科学撤回（保留历史）</button></div>
    </>}
    {!!card.unlinkedEvidence?.length && <details><summary>已取消项目关联的来源（待复核）</summary>{card.unlinkedEvidence.map(item => <p key={item.id}>{item.sourceKey} · 版本 {item.pinnedRevision} · 页 {item.locator.page ?? "未知"} {item.locator.section ?? item.locator.locationId}</p>)}{card.unlinkedRelations?.map(item => <p key={item.evidenceId}>{item.evidenceId} · 原关系 {item.relation} {item.unknownReason}</p>)}</details>}
    <RevisionHistory key={card.revision} card={card} loadHistory={loadHistory} onOriginal={onOriginal} onUnavailable={loseAccess} />
    <button disabled={disabled} onClick={() => setConfirmDelete(true)}>隐私彻底删除</button>
    {confirmDelete && <div role="dialog" aria-label="确认隐私删除"><p>这会永久删除所有修订、矩阵引用和关联记忆，无法恢复。</p><button disabled={disabled} onClick={() => void perform(erase, "已永久删除")}>永久删除</button><button disabled={pending} onClick={() => setConfirmDelete(false)}>取消</button></div>}
    {message && <p role="status">{message}</p>}
  </section>;
}

const Summary = memo(function Summary({ card }: Pick<Props, "card">) {
  return <>
      <p className="wb-claim">{card.claim || "尚未填写研究判断"}</p>
      {Object.values(card.route).some(Boolean) && <dl className="wb-canvas">{(Object.keys(fields) as (keyof RouteFields)[]).map(field => card.route[field] &&
        <div key={field}><dt>{fields[field]}</dt><dd>{card.route[field]}</dd></div>)}</dl>}
      <DeferredDetails title={<>实验设计与条件 · 修订 {card.revision}</>}>{() => <>
        {Object.entries(experiments).map(([key, title]) => <p key={key}>{title} · {card.experiment?.[key as keyof typeof experiments] || "待补充"}</p>)}
        {conditionFields.map(key => <p key={key}>{conditionLabels[key]} · {card.conditions[key] || "未知"}</p>)}
      </>}</DeferredDetails>
  </>;
});

function NotePreview({ card, note, onOriginal }: { card: FalsifiableJudgmentCard; note: JudgmentNote; onOriginal?: Props["onOriginal"] }) {
  const target = note.target;
  const anchor: LocalFileAnchor | undefined = target && "fileId" in target && target.fileId && target.parseVersion && target.locationId
    ? { fileId: target.fileId, parseVersion: target.parseVersion, locationId: target.locationId } : undefined;
  return <article aria-label="关联笔记预览"><p>{(note.noteMarkdown || note.highlightText).slice(0, 300)} · 当前 v{note.version}</p>
    {anchor && onOriginal && <VerifiedSourceButton item={note} judgmentId={card.id} revision={card.revision} label="打开笔记原文" onOpen={() => onOriginal(anchor)} />}
  </article>;
}

const readDepthLabels: Record<ProjectEvidenceItem["readDepth"], string> = { metadata: "仅元数据", abstract: "仅摘要", sections: "已核查分段", full_text: "已读全文", visual_checked: "已核查图表" };
function accessDenied(error: unknown) { return error instanceof AgentApiError && [401, 403, 404, 410].includes(error.status); }

function RevisionHistory({ card, loadHistory, onOriginal, onUnavailable }: Pick<Props, "card" | "loadHistory" | "onOriginal"> & { onUnavailable: () => void }) {
  const [page, setPage] = useState<JudgmentPage>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const [origins, setOrigins] = useState<Map<number, string | undefined>>(new Map());
  useEffect(() => () => { generation.current++; }, []);
  async function load() {
    if (inFlight.current || page?.nextCursor === null) return;
    if (!loadHistory) { setPage({ items: [card], nextCursor: null }); return; }
    const epoch = generation.current, cursor = page?.nextCursor;
    inFlight.current = true; setError(false); setLoading(true);
    try {
      const result = await loadHistory(card.id, cursor);
      if (epoch !== generation.current) return;
      if (result.nextCursor && result.nextCursor === page?.nextCursor) throw new Error("Repeated history cursor");
      const prior = page?.items ?? [];
      let through = prior.at(-1)?.revision ?? 0;
      const items = result.items.filter(item => item.revision <= card.revision);
      for (const item of items) {
        if (item.id !== card.id || item.projectId !== card.projectId || item.revision !== ++through) {
          throw new AgentApiError("Unrelated revision", "invalid_response", 200);
        }
      }
      if (!items.length || !result.nextCursor && through < card.revision) throw new AgentApiError("Historical revision unavailable", "not_found", 404);
      setOrigins(previous => new Map([...previous, ...items.map(item => [item.revision, cursor] as const)]));
      setPage({ items: [...prior, ...items], nextCursor: through < card.revision ? result.nextCursor : null,
        historyEvidence: [...page?.historyEvidence ?? [], ...result.historyEvidence ?? []] });
    } catch (error) {
      if (epoch !== generation.current) return;
      if (accessDenied(error) || error instanceof AgentApiError && (error.status === 409 || error.code === "invalid_response")) onUnavailable();
      setPage(undefined); setError(true);
    } finally { if (epoch === generation.current) { inFlight.current = false; setLoading(false); } }
  }
  return <details onToggle={event => {
    if (event.currentTarget.open && !page) void load();
    if (!event.currentTarget.open) { generation.current++; inFlight.current = false; setLoading(false); setPage(undefined); setOrigins(new Map()); setError(false); }
  }}>
    <summary>科学修订历史</summary>
    <p>科学反证和撤回保留记录及可访问来源。隐私删除会清除所有修订。</p>
    {page?.items.map(item => <article key={item.revision}>
      <h3>修订 {item.revision} · {item.lifecycle} · {item.epistemicStatus}</h3><p>{item.claim}</p>
      <dl>{(Object.keys(fields) as (keyof RouteFields)[]).map(field =>
        <div key={field}><dt>{fields[field]}</dt><dd>{item.route[field]}</dd></div>)}</dl>
      <WorkbenchJudgmentHistorySources card={item} source={page.historyEvidence?.find(source => source.judgmentId === item.id && source.judgmentRevision === item.revision)}
        onOriginal={onOriginal} onUnavailable={onUnavailable} refresh={loadHistory ? async () => {
          const result = await loadHistory(card.id, origins.get(item.revision));
          const current = result.items.find(row => row.id === item.id && row.projectId === item.projectId && row.revision === item.revision);
          const source = result.historyEvidence?.find(row => row.judgmentId === item.id && row.judgmentRevision === item.revision);
          if (!current || !source) throw new AgentApiError("Historical source unavailable", "not_found", 404);
          return { card: current, source };
        } : undefined} />
    </article>)}
    {loading && <p role="status">正在读取历史…</p>}
    {(error || page?.nextCursor) && <button type="button" disabled={loading} onClick={() => void load()}>
      {error ? "重新读取历史" : "加载更多修订记录"}</button>}
  </details>;
}
