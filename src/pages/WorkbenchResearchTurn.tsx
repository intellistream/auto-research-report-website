import { forgetTurn, readTurn, reserveTurn, turnSlot } from "./workbench-turn-recovery";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BookOpen, ClipboardCheck, FileText, FlaskConical, ScanSearch } from "lucide-react";
import { JudgmentSummary } from "./WorkbenchSkillJudgments";
import { sameRefs } from "./workbench-skill-judgments";
import { AgentApiError } from "./workbench-agent-contracts";
import type { ResearchTurnInput } from "./workbench-research-contracts";
import type { ResearchFeed, ResearchItem } from "./workbench-research-turns";
import { isSkillRunBillingPending, skillRunErrorMessage, verificationMessages, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { getResearchSkillDisplay, summarizeResearchQuestion } from "./workbench-skill-display";
import "./workbench-research-turn.css";

const intents = { ask: "追问", challenge: "质疑", revise: "修订", append_ablation: "追加消融" };
const labels = { queued:"排队中", running:"运行中", completed:"已完成", partial:"部分完成", failed:"失败", cancelled:"已取消", revoked:"已撤销" };
const icons = { "book-open": BookOpen, "scan-search": ScanSearch, "flask-conical": FlaskConical, "clipboard-check": ClipboardCheck, "file-text": FileText };
const createdTime = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function SkillHeading({ item }: { item: ResearchItem }) {
  const skill = getResearchSkillDisplay(item.skillKey);
  const Icon = icons[skill.icon];
  const question = summarizeResearchQuestion(item.summary);
  const artifactsKnown = Array.isArray(item.artifactRefs) && item.artifactRefs.every(artifact =>
    artifact && typeof artifact === "object" && ["ready", "partial", "revoked"].includes(artifact.state));
  const artifacts = artifactsKnown ? item.artifactRefs.filter(artifact => artifact.state !== "revoked") : [];
  // A superseded draft is history, never another unfinished deliverable.
  const ready = new Set(artifacts.filter(artifact => artifact.state === "ready").map(artifact => artifact.kind));
  const count = !artifactsKnown ? "产物状态待同步" : ready.size ? String(ready.size) + " 项成果"
    : artifacts.length ? "已有阶段记录" : ["queued", "running"].includes(item.state) ? "" : "尚无产物";
  const date = new Date(item.createdAt * 1000);
  return <>
    <header className="wb-turn-heading">
      <strong className="wb-turn-skill"><Icon size={17} aria-hidden="true" />{skill.label}</strong>
      <span className="wb-turn-state">{labels[item.state]}</span>
    </header>
    {item.provisional ? <p className="wb-turn-question">正在同步任务详情…</p> : question.missing
      ? <p className="wb-turn-question">问题未提供</p>
      : question.expandable ? <details className="wb-turn-question" key={`${item.projectId}:${item.sessionId}:${item.runId}`}>
      <summary>
        <span className="wb-turn-question-preview"><span className="wb-turn-question-label">原问题节选</span><span>{question.preview}</span></span>
        <span className="wb-turn-question-toggle" aria-hidden="true"><span className="wb-turn-question-expand">展开</span><span className="wb-turn-question-collapse">收起</span></span>
      </summary>
      <p className="wb-turn-question-full" tabIndex={0} aria-label="原问题节选">{question.excerpt}</p>
    </details> : <p className="wb-turn-question"><span className="wb-turn-question-label">原问题</span><span>{question.preview}</span></p>}
    {!item.provisional && !question.missing && question.possiblyTruncated &&
      <small className="wb-turn-question-label">原问题节选（历史接口最多返回前 120 字，完整内容可能已截断）</small>}
    <div className="wb-turn-meta">
      {count && <span>{count}</span>}
      {!item.provisional && item.createdAt > 0 && Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()}>发起于 {createdTime.format(date)}</time>}
    </div>
  </>;
}
export function Difference({ diff }: Pick<ResearchItem,"diff">) {
  if (!diff) return null;
  return <details className="wb-turn-diff" open><summary>{diff.blockId} · {diff.op === "insert" ? "在此后插入" : "替换此段"}</summary>
    <p>原文</p><pre>{diff.before}</pre><p>提案</p><pre>{diff.after}</pre></details>;
}

function pendingCharge(row: ResearchItem) {
  return isSkillRunBillingPending(row.errorCode) || ["sent_unknown", "pending"].includes(row.errorCode ?? "")
    || row.verification?.nextAction === "reconcile";
}

export function WorkbenchResearchTurn({ item, feed, api, open, canWrite, owner }: {
  owner: string;
  item: ResearchItem; feed: ResearchFeed; api: WorkbenchSkillRunsApi; open: () => void; canWrite: boolean;
}) {
  const [blocked, block] = useState<ResearchItem>();
  const stale = blocked === item || item.judgmentsNeedReview || item.errorCode === "judgment_changed";
  const [error, setError] = useState("");
  const [busy, pending] = useState(false);
  const [query, write] = useState("");
  const [intent, choose] = useState<ResearchTurnInput["intent"]>("ask");
  // History can use follow_up; new submissions still use the wire intent ask.
  const displayIntent = item.intent === "follow_up" ? "ask" : item.intent;
  const intentQuestion = item.intent ? summarizeResearchQuestion(item.summary) : undefined;
  const winner = item.ref && feed.items?.find(i => i.runId === item.ref?.runId)?.successors?.[item.ref.artifactId];
  const current = winner && feed.items.find(i => i.runId === winner.runId);
  const complete = item.state === "completed" && (!item.intent || !!item.accepted);
  const ref = complete && feed.target?.runId === item.runId ? feed.target : undefined;
  const hasPins = !!item.judgmentRefs?.length || item.scopeDigest !== undefined;
  const active = !!ref && !stale && canWrite && feed.writable && hasPins;
  const [review, setReview] = useState<Awaited<ReturnType<WorkbenchSkillRunsApi["focusedJudgments"]>>>();
  const [confirmed, confirm] = useState(false);
  const [refresh, retry] = useState(0);
  const [reviewError, warn] = useState("");
  const signal = feed.options.signal;
  const invalidate = useRef(feed.options.onInvalidated);
  invalidate.current = feed.options.onInvalidated;
  const digest = item.scopeDigest;
  const ready = !!item.judgmentRefs?.length && !!digest && /^[a-f0-9]{64}$/.test(digest) && !item.provisional;
  useLayoutEffect(() => {
    confirm(false); setReview(undefined); warn("");
    if (!active || !ready || signal.aborted) return;
    const controller = new AbortController();
    const stop = () => { controller.abort(); confirm(false); setReview(undefined); };
    signal.addEventListener("abort", stop);
    api.focusedJudgments(item.projectId, item.judgmentRefs!, controller.signal).then(value => {
      if (!controller.signal.aborted) setReview(value);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof AgentApiError && [401, 403, 404, 410].includes(error.status))
        invalidate.current?.({ reason: error.status === 401 ? "authorization_expired" : "source_revoked", runId: item.runId });
      warn("无法核对原判断，请检查支持和反证定位，修订后重新选择材料另开任务。");
    });
    return () => { controller.abort(); signal.removeEventListener("abort", stop); };
  }, [active, ready, item, ref, signal, api, refresh]);
  useEffect(() => {
    if (!ref) return;
    const reset = () => { startNew(false); confirm(false); retry(n => n + 1); };
    const leave = () => { write(""); startNew(false); confirm(false); };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) { leave(); retry(n => n + 1); void feed.reload(true); }
    };
    window.addEventListener("pagehide", leave); window.addEventListener("pageshow", restore);
    window.addEventListener("offline", reset); window.addEventListener("online", reset);
    return () => {
      window.removeEventListener("pagehide", leave); window.removeEventListener("pageshow", restore);
      window.removeEventListener("offline", reset); window.removeEventListener("online", reset);
    };
  }, [ref, feed]);
  const needsConsent = hasPins && !(ready && confirmed && review);
  const billingPending = pendingCharge(item) || !!ref && !!feed.items?.some(row =>
    row.ref?.runId === item.runId && row.sessionId === item.sessionId && row.projectId === item.projectId && pendingCharge(row));
  const request = useRef({ input: "", key: "" });
  const [ticket, setTicket] = useState<{slot:string; key:string|null}>();
  const [match, setMatch] = useState<string>();
  const existing = match && feed.items?.find(row => row.runId === match && row.ref?.runId === item.runId
    && row.projectId === item.projectId && row.sessionId === item.sessionId && row.state !== "revoked");
  const [fresh, startNew] = useState(false);
  const [storageError, failed] = useState(false);
  const editing = !!ref && !stale && canWrite && feed.writable;
  useLayoutEffect(() => {
    setMatch(undefined); setTicket(undefined); startNew(false); failed(false); confirm(false);
    if (!editing && !stale && item.state !== "revoked") return;
    let live = true;
    turnSlot(owner, item.projectId, item.sessionId, item.runId).then(slot => {
      if (!live || signal.aborted) return;
      const key = readTurn(slot);
      if (stale || item.state === "revoked") {
        if (key) forgetTurn(slot,key);
      } else setTicket({slot,key});
    }).catch(() => { if (live) failed(true); });
    return () => { live = false; };
  }, [owner, item.projectId, item.sessionId, item.runId, item.state, editing, stale, signal, ref, digest]);
  async function send(accept: boolean) {
    if (stale || busy || !canWrite || !feed.writable || feed.options.signal.aborted || billingPending) return;
    if (!accept && (needsConsent || !ticket || storageError || !ref || (match && !fresh))) return;
    pending(true); setError("");
    let requestKey: string;
    if (accept) {
      if (request.current.input !== item.runId) request.current = { input:item.runId, key:crypto.randomUUID() };
      requestKey = request.current.key;
    } else if (ticket) {
      try {
        requestKey = reserveTurn(ticket.slot, ticket.key, fresh);
        setTicket({slot:ticket.slot,key:requestKey}); setMatch(undefined); startNew(false);
      } catch { failed(true); pending(false); confirm(false); return; }
    } else return;
    try {
      if (accept && item.ref) {
        await api.acceptResearchTurn(item.runId, { expectedRevision: item.ref.revision, requestKey }, feed.options);
        await feed.accepted(item.runId);
      } else if (ref) {
        const selection = hasPins ? { judgmentRefs: item.judgmentRefs, expectedDigest: digest } : {};
        confirm(false);
        const body = { ref, query, intent, expectedRevision: ref.revision, requestKey, ...selection };
        const run = match && fresh
          ? await api.submitResearchTurn(item.sessionId, body, feed.options, match)
          : await api.submitResearchTurn(item.sessionId, body, feed.options);
        if (!sameRefs(run.judgmentRefs, item.judgmentRefs)) throw new AgentApiError("Invalid response", "invalid_response", 200);
        if (feed.options.signal.aborted) return;
        if (ticket) { forgetTurn(ticket.slot,requestKey); setTicket(undefined); }
        feed.record(run); feed.select(undefined); feed.focus(run.id); write(""); await feed.reload();
      }
    } catch (e) {
      if (!accept && ticket && e instanceof AgentApiError &&
          ([401,403,404,410].includes(e.status) || ["source_revoked","judgment_changed","judgment_confirmation_required"].includes(e.code)))
        forgetTurn(ticket.slot,requestKey);
      if (feed.options.signal.aborted) return;
      if (!accept && e instanceof AgentApiError && e.code === "matching_turn" && typeof e.details?.runId === "string") {
        setMatch(e.details.runId);
        await feed.reload(true);
      } else if (!accept && e instanceof AgentApiError && e.code === "request_key_conflict") {
        setError("与未决提交不一致。请核对原操作、段落和问题，或明确选择新一轮。");
      } else if (e instanceof AgentApiError && ["judgment_changed", "judgment_confirmation_required"].includes(e.code)) {
        block(item);
        setError("判断或材料范围已变化，请刷新历史并重新确认。"); await feed.reload(true);
      } else if ((hasPins || !accept) && e instanceof AgentApiError && ([401,403,404,410].includes(e.status) || e.code === "source_revoked")) {
        block(item);
        setError("原判断或材料已不可用。");
      } else if (e instanceof AgentApiError && e.code === "revision_conflict") {
        setError("已有新版本。提案已保留，请对照最新稿。"); await feed.reload();
      } else setError(e instanceof AgentApiError && e.code === "confirmation_required" ? "请重新选择并确认材料范围。" : skillRunErrorMessage(e));
    } finally { pending(false); }
  }
  if (item.state === "revoked") return null;
  return <article className="wb-research-turn" data-state={item.state}>
    {displayIntent ? <><strong>{intents[displayIntent]} · {labels[item.state]}</strong><p>{intentQuestion?.missing ? "问题未提供" : intentQuestion?.excerpt}</p></> : <SkillHeading item={item} />}
    {stale && <p role="status">引用判断已变更，仅供追溯。</p>}
    {item.answer && <p>{item.answer}</p>}
    {item.state === "failed" && <p role="alert">{item.errorCode?.includes("timeout") || item.verification?.finish === "timeout"
      ? "执行已停止（超时）" : verificationMessages.get(item.errorCode ?? "") ?? "本阶段未完成，请查看核验记录。"}</p>}
    {billingPending && <p role="alert">费用待核销（系统不会自动重发），实际费用暂未知。</p>}
    {item.state === "completed" && item.intent && !!item.spanIds?.length && <small>依据已授权原文 {item.spanIds.length} 段</small>}
    <button type="button" onClick={() => { feed.focus(item.runId); open(); }}>查看{displayIntent === "ask" || displayIntent === "challenge" ? "答复" : "成果"}</button>
    <Difference diff={item.diff}/>
    {winner && !item.accepted && current?.diff && <details open><summary>已采纳的 v{winner.revision}</summary>
      <Difference diff={current.diff}/></details>}
    {item.accepted ? <strong>已采纳新版本</strong> : item.diff && !winner && !stale && canWrite && feed.writable &&
      <button disabled={busy || billingPending} onClick={() => void send(true)}>采纳新版本</button>}
    {ref && !stale && canWrite && feed.writable && <div className="wb-turn-editor">
      <strong>引用 v{ref.revision} · 第 {ref.blockId.slice(1)} 行</strong>
      <select aria-label="研究操作" value={intent} disabled={busy} onChange={e => { setMatch(undefined); startNew(false); confirm(false); choose(e.target.value as typeof intent); }}>
        {Object.entries(intents).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select>
      <textarea autoComplete="off" autoFocus aria-label="针对引用段落提问" maxLength={4000} value={query} disabled={busy} onChange={e => { setMatch(undefined); startNew(false); confirm(false); write(e.target.value); }}/>
      {storageError ? <p role="alert">无法安全保存或核对请求，请刷新并检查任务历史后再试。</p>
        : !ticket ? <small>正在核对未决提交…</small> : ticket.key && <section>
          {match ? <>
            <p role="status">找到相同追问，本次没有新建或计费。{existing ? "原运行" + labels[existing.state] : "请核对运行历史和费用。"}</p>
            <button type="button" disabled={busy} onClick={() => {
              if (ticket.key) forgetTurn(ticket.slot, ticket.key);
              write(""); confirm(false); feed.select(undefined); feed.focus(match); open();
            }}>查看原运行</button>
          </> : <p>上次提交可能已执行，请先查看任务历史及费用。恢复时请使用原段落、操作和问题。</p>}
          <label><input autoComplete="off" type="checkbox" disabled={busy || billingPending} checked={fresh}
            onChange={e => { startNew(e.target.checked); confirm(false); }}/>
            放弃恢复并另开一轮（可能重复计费）</label>
        </section>}
      {hasPins && <section className="wb-turn-consent" aria-label="本轮判断确认">
        {!ready || reviewError ? <><p role="alert">{reviewError || "尚未核对原稿的判断范围。"}</p>
          <button type="button" disabled={busy} onClick={() => { retry(n => n + 1); void feed.reload(); }}>刷新历史</button></>
          : !review ? <small role="status">正在核对原判断…</small> : <>
            <div className="wb-judgment-list">{review.cards.map(card => {
              const experiment = card.experiment;
              return <div key={card.id}>
                <JudgmentSummary card={card} full/>
                <p>反证 · {card.counterEvidenceIds.map(id => review.labels.get(id)).join("、") || "未关联"}</p>
                {experiment && <p>实验 · 基线 {experiment.baseline} · 干预 {experiment.intervention} · 指标 {experiment.metric} · 判据 {experiment.decisionRule}
                  {experiment.executionEvidenceIds.map(id => <span key={id}> · {review.labels.get(id)}</span>)}</p>}
              </div>;
            })}</div>
            <label><input autoComplete="off" type="checkbox" disabled={busy} checked={confirmed} onChange={e => confirm(e.target.checked)}/>
              本轮{intents[intent]}确认再次发送原稿选段及以上 {review.cards.length} 条判断</label>
            <small>若要更换或移除判断，请重新预览材料另开任务。</small>
          </>}
      </section>}
      <button disabled={busy || billingPending || (!!match && !fresh) || !ticket || storageError || needsConsent || !query.trim()} onClick={() => void send(false)}>{ticket?.key && !fresh ? "恢复提交" : "提交"}{intents[intent]}（可能计费）</button>
      <button disabled={busy} onClick={() => feed.select(undefined)}>取消引用</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </article>;
}
