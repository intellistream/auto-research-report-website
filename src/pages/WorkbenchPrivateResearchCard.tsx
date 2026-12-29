import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WorkbenchAgentApi } from "./workbench-agent-api";
import { isAgentAbortError } from "./workbench-agent-contracts";
import { deepReceiptLabel } from "./WorkbenchDeepResearchMaterials";
import { materialRange } from "./workbench-deep-materials";
import { privateReceiptReasons, privateResearchError, type PrivateResearchAttempt, type PrivateResearchCard } from "./workbench-private-research";

export type PrivateResearchClient = Pick<WorkbenchAgentApi, "listPrivateResearchCards" | "confirmPrivateResearchCard" | "privateResearchAttempt" | "cancelPrivateResearch">;

/** Scope stamps hide old private data in the first render, before effect cleanup. */
export function usePrivateResearchCards(client: PrivateResearchClient, scope: string, sessionId: string | null, projectId: string | null, available: boolean) {
  const [saved, setSaved] = useState<{ scope: string; cards: PrivateResearchCard[] }>({ scope, cards: [] });
  const [reload, setReload] = useState(0);
  const version = useRef(0), liveScope = useRef(scope); liveScope.current = scope;
  useLayoutEffect(() => {
    version.current++;
    setSaved(previous => previous.scope === scope && available ? previous : { scope, cards: [] });
  }, [scope, available]);
  useEffect(() => {
    if (!sessionId || !projectId || !available) return;
    const controller = new AbortController(), generation = ++version.current;
    void client.listPrivateResearchCards(sessionId, controller.signal).then(cards => {
      if (controller.signal.aborted || liveScope.current !== scope || generation !== version.current) return;
      if (cards.some(c => c.sessionId !== sessionId || c.projectId !== projectId)) throw new Error("Invalid private scope");
      setSaved({ scope, cards });
    }).catch(() => {
      if (!controller.signal.aborted && liveScope.current === scope && generation === version.current) setSaved({ scope, cards: [] });
    });
    return () => controller.abort();
  }, [client, scope, sessionId, projectId, available, reload]);
  function add(card: PrivateResearchCard) {
    if (liveScope.current !== scope || card.sessionId !== sessionId || card.projectId !== projectId) return;
    version.current++;
    setSaved(previous => ({ scope, cards: [...(previous.scope === scope ? previous.cards.filter(c => c.callId !== card.callId) : []), card] }));
  }
  return { cards: available && saved.scope === scope ? saved.cards : [], add, reload: () => setReload(v => v + 1) };
}
const statusLabels: Record<PrivateResearchAttempt["status"], string> = {
  approved: "已批准，等待执行核实", running: "私有研究进行中", sealed: "私有研究已封存（只读）",
  failed: "私有研究未完成", cancelled: "已取消", revoked: "访问已撤销",
};
export function PrivateResearchCardView({ card, client, disabled, onChange }: {
  card: PrivateResearchCard; client: PrivateResearchClient; disabled?: boolean; onChange: (card: PrivateResearchCard) => void;
}) {
  const [attempt, setAttempt] = useState<PrivateResearchAttempt>();
  const [consent, setConsent] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false), [uncertain, setUncertain] = useState(false), [orderedDigest, setOrderedDigest] = useState("");
  const lock = useRef(false), life = useRef<AbortController | null>(null);
  const [reload, setReload] = useState(0);
  useLayoutEffect(() => {
    const controller = new AbortController(); life.current = controller;
    return () => { controller.abort(); life.current = null; };
  }, [card.callId]);
  useEffect(() => {
    const controller = new AbortController();
    // This describes the ordered excerpt pins. The server's input_digest also
    // binds its private protocol and must never be confused with this digest.
    const inputs = card.materials.filter(m => m.selected && m.expectedUse === "private_context").map(m => ({
      evidenceId: m.evidenceId, pinnedRevision: m.pinnedRevision, locator: m.locator,
      contentDigest: m.contentDigest, textDigest: m.textDigest, textBytes: m.textBytes,
    }));
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(inputs))).then(bytes => {
      if (!controller.signal.aborted) setOrderedDigest(Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join(""));
    });
    return () => controller.abort();
  }, [card]);
  useEffect(() => {
    if (!card.runId || !card.attemptId) return;
    const controller = new AbortController();
    setAttempt(undefined); setError("");
    void client.privateResearchAttempt(card, controller.signal).then(value => {
      if (!controller.signal.aborted) { setAttempt(value); setUnavailable(false); }
    }).catch(failure => {
      if (!controller.signal.aborted) { setAttempt(undefined); setUnavailable(true); setError(privateResearchError(failure)); }
    });
    return () => controller.abort();
  }, [client, card, reload]);
  async function act(kind: "confirm" | "cancel") {
    const controller = life.current;
    if (disabled || !controller || controller.signal.aborted || lock.current || unavailable || kind === "confirm" && (!consent || uncertain)) return;
    lock.current = true; setBusy(true); setError("");
    try {
      if (kind === "confirm") {
        const result = await client.confirmPrivateResearchCard(card, controller.signal);
        if (!controller.signal.aborted) { onChange({ ...card, runId: result.runId, attemptId: result.attemptId }); setConsent(false); }
      } else {
        const result = await client.cancelPrivateResearch(card, controller.signal);
        if (!controller.signal.aborted) setAttempt(result);
      }
    } catch (failure) {
      if (!controller.signal.aborted && !isAgentAbortError(failure)) {
        setError(privateResearchError(failure));
        // The server alone can resolve a dispatched confirmation. No new card
        // or public retry is offered for this uncertain approval.
        if (kind === "confirm") setUncertain(true);
        if (kind === "cancel") { setAttempt(undefined); setUnavailable(true); }
      }
    } finally { lock.current = false; if (!controller.signal.aborted) setBusy(false); }
  }
  const expired = card.expiresAt * 1000 <= Date.now();
  const terminal = attempt && ["sealed", "failed", "cancelled", "revoked"].includes(attempt.status);
  const visible = !unavailable && attempt?.status !== "revoked";
  return <section className="wb-agent-research-confirmation wb-private-research" aria-label="私有深研卡" aria-busy={busy}>
    <h3>{visible ? card.query : "私有研究暂不可读取"}</h3>
    <p>公开检索 {card.days} 天内的资料，再以选定摘录做一次私有比较。题目将走公开检索；私有原话只用于最后比较。</p>
    <p role="status">{attempt ? statusLabels[attempt.status] : card.runId ? "已批准，执行与费用待核" : uncertain ? "批准结果待核，发送与费用未知" : "尚未批准，材料未送"}</p>
    <p>{attempt?.feeStatus === "settled" ? `费用已核对：${((attempt.costNusd ?? 0) / 1e9).toFixed(6)} USD（不代表材料已采纳）`
      : attempt?.feeStatus === "refunded" ? "独立未启动证据已核实，已退款" : card.runId || uncertain ? "费用待核，可能存在未知负债；尚无退款结论" : "批准前不执行模型调用"}</p>
    {!visible ? <p role="alert">当前无法读取：可能已撤权或缺少完整见证，费用仍待核。</p> : <>
      <ul aria-label="私有研究逐项回执">{card.materials.map(m => {
        const receipt = (attempt?.receipts ?? (card.runId || uncertain ? [] : card.receipts)).find(r => r.evidenceId === m.evidenceId);
        return <li key={m.evidenceId}><strong>{m.kind === "author_fact" ? "作者陈述" : m.kind === "project_note" ? "项目笔记" : "文件或证据"}</strong>
          <p>{m.evidenceId} · {m.selected ? "选中" : "未选"} · {m.expectedUse === "private_context" ? "私有比较" : "公开检索线索"}</p>
          <p>{m.sourceKey.startsWith("local_file:") && `fileId: ${m.sourceKey.slice(11)} · `}parseVersion: {m.locator.parseVersion ?? "不适用"} · 固定版本 {m.pinnedRevision} · {materialRange(m.locator)} · 摘录 {m.textBytes ?? 0} 字节</p>
          <p>{receipt?.status === "received" ? "已收到（未消费）" : deepReceiptLabel(m, receipt)}{receipt?.reason && Object.hasOwn(privateReceiptReasons, receipt.reason)
            && ` · ${receipt.reason === "engine_materials_unsupported" ? "初始清单未送回执，以本次私有运行回执为准" : privateReceiptReasons[receipt.reason]}`}</p>
          {m.textDigest && <small>摘录摘要 {m.textDigest}</small>}
        </li>;
      })}</ul>
      {attempt?.findings.map(f => <article key={f.evidenceId} aria-label="私有比较结论"><h4>{f.evidenceId}</h4><p style={{ whiteSpace: "pre-wrap" }}>{f.analysis}</p>
        <ul>{f.sourceIds.map(id => { const s = attempt.sources.find(s => s.id === id); return s && <li key={id}><a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a></li>; })}</ul></article>)}
    </>}
    {!card.runId && !unavailable && <>
      <p>模型提供方 {card.provider} · {card.model} · 费用上限 {(card.maxCostNusd / 1e9).toFixed(6)} USD · 有效期至 {new Date(card.expiresAt * 1000).toLocaleString()}</p>
      <label><input type="checkbox" checked={consent} disabled={busy || disabled || expired || uncertain} onChange={e => setConsent(e.target.checked)} />我已核对公开题目、材料范围和预算，批准公开检索与一次私有比较</label>
      <button type="button" disabled={disabled || busy || !consent || expired || uncertain} onClick={() => void act("confirm")}>批准私有研究</button>
      {expired && <p role="alert">确认已过期，请调整材料并重建确认卡。</p>}
    </>}
    {card.runId && !terminal && !unavailable && <button type="button" disabled={disabled || busy} onClick={() => void act("cancel")}>取消私有研究</button>}
    <button type="button" disabled={busy} onClick={() => {
      if (card.runId) { setReload(v => v + 1); return; }
      const controller = life.current;
      if (!controller || lock.current) return;
      lock.current = true; setBusy(true);
      void client.listPrivateResearchCards(card.sessionId, controller.signal).then(cards => {
        if (controller.signal.aborted) return;
        const fresh = cards.find(c => c.callId === card.callId && c.projectId === card.projectId && c.digest === card.digest);
        if (!fresh) { setUnavailable(true); setError("原确认卡已不可用，请调整材料并重新核对。"); return; }
        onChange(fresh); setUncertain(false); setError("");
      }).catch(failure => { if (!controller.signal.aborted) { setUnavailable(true); setError(privateResearchError(failure)); } })
        .finally(() => { lock.current = false; if (!controller.signal.aborted) setBusy(false); });
    }}>刷新私有回执</button>
    {visible && <details><summary>确认摘要与有序输入</summary><p>清单版本 {card.revision} · manifestDigest {card.digest}</p>
      <p>有序摘录摘要 {orderedDigest || "核对中"}（此摘要仅标识上列有序输入，不是执行协议的 input_digest）</p>
      {card.materials.some(m => m.kind === "author_fact") && <p>作者陈述仅限本人逐条确认的原消息，不含助手推论、聊天历史、项目判断或问题卡全文。</p>}</details>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
