import type { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentApiError, isAgentAbortError } from "./workbench-agent-contracts";
import type { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard as Card, JudgmentRef } from "./workbench-research-contracts";
import type { WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { currentCard, eligible, sameSelection, relationIds, judgmentLimit, maxJudgments } from "./workbench-skill-judgments";
import "./workbench-skill-judgments.css";

const status = { hypothesis: "假设", supported_in_scope: "条件内支持", refuted: "已反驳", inconclusive: "尚无定论" };
const names = { hardware: "硬件", model: "模型", precision: "精度", parallelism: "并行", workload: "负载",
  memoryBudget: "内存预算", baselineTuning: "基线调优", metric: "指标", unknownFields: "未知项" };

export function JudgmentSummary({ card, full = false }: { card: Card; full?: boolean }) {
  const conditions = Object.entries(card.conditions).flatMap(([key, value]) =>
    value?.length ? [names[key as keyof typeof names] + " " + (Array.isArray(value) ? value.join("、") : value)] : []);
  const claim = Array.from(card.claim.trim() || card.mechanismKey);
  return <span className="wb-judgment-summary">
    <strong>{full ? claim.join("") : claim.slice(0, 160).join("")}{!full && claim.length > 160 && "…"}</strong>
    <small>v{card.revision} · {status[card.epistemicStatus]} · {conditions.join(" · ") || "未注明条件"}</small>
  </span>;
}

export function SkillJudgmentPicker({ api, evidence, collection, project, selected, disabled, previewing, onChange, onStale, onDenied }: {
  collection?: object; evidence: WorkbenchProjectEvidenceApi; api: WorkbenchProjectJudgmentsApi; project: string; selected: Card[]; disabled: boolean; previewing: boolean;
  onChange: (cards: Card[]) => void; onStale: () => void; onDenied: (error: AgentApiError) => void;
}) {
  const [open, toggle] = useState(false);
  const [items, setItems] = useState<Card[]>([]);
  const [pages, setPages] = useState(1), [more, setMore] = useState(false);
  const [loading, load] = useState(false), [error, warn] = useState("");
  const [refresh, retry] = useState(0);
  const latest = useRef({ selected, onStale, onDenied }); latest.current = { selected, onStale, onDenied };
  useEffect(() => { if (previewing) toggle(false); }, [previewing]);
  const watch = open || !!selected.length;
  // A collapsed, empty picker must not retain private results.
  useEffect(() => { if (!watch) { setItems([]); setPages(1); setMore(false); } }, [watch]);
  useLayoutEffect(() => {
    // Fence the old list and its in-flight reads before the refreshed page paints.
    setItems([]); setMore(false); warn("");
    if (!watch || disabled) return;
    api.beginRefresh(); evidence.beginRefresh();
    const request = new AbortController();
    let reading = false;
    async function read() {
      if (reading || document.visibilityState === "hidden") return;
      reading = true; load(true);
      try {
        const cards: Card[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < pages; i++) {
          const page = await api.list(project, { lifecycle: "active", limit: 25, cursor }, request.signal);
          if (request.signal.aborted) return;
          cards.push(...page.items.filter(currentCard));
          cursor = page.nextCursor ?? undefined;
          if (!cursor) break;
        }
        const pins = await evidence.byIds(project, cards.flatMap(relationIds), request.signal);
        if (request.signal.aborted) return;
        const byId = new Map(pins.map(pin => [pin.id, pin]));
        const available = cards.filter(card => eligible(card, byId));
        if (latest.current.selected.some(old => !available.some(c => sameSelection(old, c)))) {
          latest.current.onStale();
        }
        setItems(available); setMore(!!cursor);
        warn(available.length < cards.length ? "部分判断缺少有效的支持或反证定位，请在项目中修订后再选择。" : "");
      } catch (e) {
        if (request.signal.aborted || isAgentAbortError(e)) return;
        setItems([]); setMore(false);
        if (e instanceof AgentApiError && [401, 403, 404, 410].includes(e.status)) {
          latest.current.onDenied(e); return;
        }
        if (latest.current.selected.length) latest.current.onStale();
        warn("读取判断失败，请重试。");
      } finally {
        reading = false;
        if (!request.signal.aborted) load(false);
      }
    }
    void read();
    const timer = window.setInterval(read, 15_000);
    window.addEventListener("focus", read); window.addEventListener("online", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      request.abort(); clearInterval(timer); window.removeEventListener("focus", read); window.removeEventListener("online", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [api, evidence, collection, project, pages, watch, disabled, refresh]);

  return <section className="wb-skill-judgments" aria-label="本次项目判断">
    <button type="button" aria-expanded={open} disabled={disabled} onClick={() => {
      toggle(!open); warn("");
      if (!open) { setItems([]); retry(n => n + 1); }
    }}>项目判断 · 已选 {selected.length}/{maxJudgments} {open ? "收起" : "选择"}</button>
    {!!selected.length && <button type="button" disabled={disabled} onClick={() => { warn(""); onChange([]); }}>清空选择</button>}
    {open ? <div className="wb-judgment-list">
      {items.map(card => {
        const checked = selected.some(c => c.id === card.id && c.revision === card.revision);
        return <label key={card.id}><input type="checkbox" checked={checked} disabled={disabled}
          onChange={() => {
            const next = checked ? selected.filter(c => c.id !== card.id) : [...selected, card];
            const message = judgmentLimit(next); warn(message ?? "");
            if (!message) onChange(next);
          }} /><JudgmentSummary card={card}/></label>;
      })}
      {loading ? <small role="status">正在核对判断…</small> : !items.length && !error && <small>暂无可选判断</small>}
      {more && <button type="button" disabled={loading || disabled} onClick={() => setPages(n => n + 1)}>加载更多判断</button>}
      {error && <p role="alert">{error} {!items.length && <button type="button" disabled={disabled} onClick={() => retry(n => n + 1)}>重新读取</button>}</p>}
    </div> : !previewing && selected.map(card => <JudgmentSummary key={card.id} card={card}/>)}
  </section>;
}

export function SkillJudgmentHistory({ api, project, refs, stale, onDenied }: {
  api: WorkbenchSkillRunsApi; project: string; refs: JudgmentRef[]; stale: boolean; onDenied: () => void;
}) {
  const [open, toggle] = useState(false), [cards, show] = useState<Card[]>([]);
  const [failed, fail] = useState(false);
  const deny = useRef(onDenied); deny.current = onDenied;
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    api.judgmentHistory(project, refs, request.signal).then(items => {
      if (!request.signal.aborted) show(items);
    }).catch(error => {
      if (request.signal.aborted || isAgentAbortError(error)) return;
      if (error instanceof AgentApiError && [401,403,404,410].includes(error.status)) deny.current();
      else fail(true);
    });
    return () => request.abort();
  }, [api, project, refs, open]);
  return <section className="wb-skill-judgments" aria-label="产物引用判断">
    <button type="button" aria-expanded={open} onClick={() => { show([]); fail(false); toggle(!open); }}>
      引用判断 · {refs.length} 条 · {refs.map(r => "v" + r.revision).join("、")}
    </button>
    {(stale || cards.some(card => !currentCard(card))) && <p role="status">项目判断已变更或需复核，仅供历史追溯。请核对支持和反证定位后修订。</p>}
    {open && <div className="wb-judgment-list">{failed ? <p role="alert">未能核对原修订，请重新展开。</p> : !cards.length ? <small>正在读取原修订…</small>
      : cards.map(card => <JudgmentSummary key={card.id} card={card} full/>)}</div>}
  </section>;
}
