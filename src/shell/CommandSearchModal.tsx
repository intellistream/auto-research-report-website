import { usePublication } from "../features/reader/snapshot";
import { useSearchInput } from "./useSearchInput";
import { useReaderQuery } from "../features/reader/query";
import { matchTerms, type SearchCategory } from "../features/reader/command-terms";
import { computeCommandSearchResults, type SearchResultItem } from "./command-results";
import commands from "virtual:command-catalog";
import previewTerms from "virtual:preview-terms";
import previewPapers from "virtual:preview-papers";
import { parseArxivId } from "../features/reader/paper-identity";
import PublicProjectEvidenceEntry from "../pages/PublicProjectEvidenceEntry";
import type { PublicEvidenceTarget } from "../pages/public-project-evidence";
import directory from "virtual:topic-directory-index";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowRight, BookOpen, CalendarDays, Compass, GitPullRequest, Layers, Search, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { FlowIndex } from "../pages/chapter-intros";
import type { TopicIndex } from "../pages/TopicPages";
import { uniquePRs } from "../pages/ReportTrends";
import { useJson, type Catalog } from "../pages/report-preview-data";

export interface CommandSearchModalProps {
  open: boolean;
  onClose: () => void;
  days: string[];
  catalog?: Catalog;
  initialQuery?: string;
}

export default function CommandSearchModal({ open, onClose, days, catalog, initialQuery = "" }: CommandSearchModalProps) {
  const [attempts, setAttempts] = useState({ report: 0, mod: 0, pr: 0, topic: 0 });
  const reader = usePublication();
  const fallbackCatalog = useJson<Catalog>(open && !reader && !catalog ? "catalog.json" : undefined, { attempt: attempts.report });
  const resolvedCatalog = reader?.catalog ?? catalog ?? fallbackCatalog?.data;
  const resolvedDays = useMemo(() => days.length ? days : Object.keys(resolvedCatalog?.days || {}).sort().reverse(), [days, resolvedCatalog]);
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState<SearchCategory>("all");
  const [keyboard, setKeyboard] = useState(false);
  const [selectedId, select] = useState<string>();
  const { input, composing } = useSearchInput(query, setQuery, open);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const wantPR = open && (category === "all" || category === "pr");
  const wantTopics = open && (category === "all" || category === "topic");
  const previewFlow = useJson<FlowIndex>(import.meta.env.DEV && !reader && wantPR ? "flow-index.json" : undefined, { attempt: attempts.pr });
  const previewTopics = useJson<TopicIndex>(!reader && wantTopics ? "topics.json" : undefined, { attempt: attempts.topic });
  const needle = query.normalize("NFKC").trim().replace(/^#\s*/, "");
  const wantCards = open && !composing && category !== "report" && (wantPR || !!query.trim());
  const matches = useReaderQuery(wantCards
    ? { kind: "command", query: query.trim(), category, limit: category === "pr" ? 40 : needle ? 18 : 6 }
    : undefined, attempts.pr + attempts.mod + attempts.topic);
  const hits = useMemo(() => new Set(
    !reader && previewTerms && open && category !== "report"
      ? matchTerms(previewTerms, query, category) : matches?.data?.matches,
  ), [reader, query, category, open, matches?.data]);
  const flowResult = reader ? matches : previewFlow;
  const topics = reader ? reader.seed.directory ?? directory : previewTopics?.data;
  const needSearch = !!reader && !!query.trim();
  const cardsReady = !needSearch || matches?.data;

  useEffect(() => {
    if (!open) return;
    select(undefined);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !composing && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, composing, onClose]);

  const deduplicatedPRs = useMemo(() => {
    const raw = flowResult?.data?.entries;
    if (!Array.isArray(raw)) return [];
    return reader ? raw : uniquePRs(raw);
  }, [flowResult?.data, reader]);

  const knownPrCount = useMemo(() => reader?.seed.searchCount ?? new Set([
    ...deduplicatedPRs.map(pr => pr.workId),
    ...commands.parallel.flatMap(problem => problem.cards.flatMap(card => card.kind === "pr" ? [card.prId] : [])),
  ]).size, [deduplicatedPRs, reader]);

  const results = useMemo(() => computeCommandSearchResults({
    query, category, topics: topics?.topics, days: resolvedDays, catalog: resolvedCatalog,
    deduplicatedPRs, matched: !!reader, commands, hits,
    dailyPapers: reader ? matches?.data?.papers : previewPapers,
  }), [reader, resolvedCatalog, category, resolvedDays, deduplicatedPRs, query, topics, hits, matches?.data?.papers]);

  // Results may arrive while navigating the list. Keep the chosen destination
  // even when higher ranked hits move it to a new index.
  const activeIndex = Math.max(0, results.findIndex(item => item.id === selectedId));
  useEffect(() => { select(undefined); }, [query, category]);

  function selectResult(item: SearchResultItem) {
    onClose();
    navigate(item.to);
  }
  function evidenceTarget(item: SearchResultItem): PublicEvidenceTarget | undefined {
    const [path, search] = item.to.split("?");
    const params = new URLSearchParams(search);
    if (/^\/reports\/\d{4}-\d{2}-\d{2}$/.test(path) && params.get("version") && params.get("section"))
      return { kind: "daily", day: path.split("/")[2], version: params.get("version")!, number: params.get("section")! };
    const topic = path.split("/")[2];
    if (item.evidence && ["aclgraph", "pd-disaggregation"].includes(topic) && params.get("card") && params.get("problem"))
      return { kind: "topic", card: { sourceKey: `card:${topic}:${params.get("problem")}:${params.get("card")}`, paperIdentity: item.evidence.paperIdentity, title: item.title } };
  }

  function handleKeyDown(event: ReactKeyboardEvent) {
    if (event.target !== inputRef.current || composing || event.nativeEvent.isComposing || event.keyCode === 229 || !results.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") setKeyboard(true);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = (activeIndex + 1) % results.length;
      select(results[next].id);
      listRef.current?.querySelectorAll<HTMLElement>("[data-result-index]")[next]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = (activeIndex - 1 + results.length) % results.length;
      select(results[prev].id);
      listRef.current?.querySelectorAll<HTMLElement>("[data-result-index]")[prev]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = results[activeIndex];
      if (chosen) selectResult(chosen);
    }
  }

  if (!open) return null;
  const incomplete = ([
    { key: "pr", label: "日报 PR", ready: flowResult?.data, error: flowResult?.error },
    { key: "report", label: "日报期次", ready: resolvedCatalog || days.length, error: fallbackCatalog?.error },
    { key: "topic", label: "技术专题", ready: topics && cardsReady, error: previewTopics?.error ?? matches?.error },
    { key: "mod", label: "组内 MOD", ready: cardsReady, error: matches?.error },
  ] as const).filter(item => (category === "all" || category === item.key) && !item.ready);
  const loading = incomplete.filter(item => !item.error);
  const failed = incomplete.filter(item => item.error);
  const partialHint = results.length ? "已加载的结果可直接打开。" : "";
  function retry() {
    setAttempts(current => {
      const next = { ...current };
      for (const item of failed) next[item.key]++;
      return next;
    });
    inputRef.current?.focus();
  }

  return (
    <div className="cmd-backdrop" role="presentation" onClick={onClose}>
      <div
        className="cmd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局快速检索"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="cmd-input-row">
          <Search size={18} className="cmd-search-icon" aria-hidden />
          <input
            ref={inputRef}
            type="search"
            maxLength={512}
            {...input}
            placeholder="搜索 PR、日期、专题、MOD 名称或维护者…"
            aria-label="全局搜索关键词"
            autoComplete="off"
          />
          {query && (
            <button type="button" className="cmd-clear-btn" aria-label="清空输入" onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
              <X size={15} />
            </button>
          )}
          <button type="button" className="cmd-esc-btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="cmd-tabs" role="tablist" aria-label="搜索范围筛选">
          {(
            [
              ["all", "全部"],
              ["pr", `工程 PR (${knownPrCount}${reader || flowResult?.data ? "" : " 已知"})`],
              ["report", `日报期次 (${resolvedDays.length})`],
              ["topic", "专题与推理环节"],
              ["mod", "组内 MOD"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={category === key}
              className={category === key ? "cmd-tab active" : "cmd-tab"}
              onClick={() => setCategory(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {loading.length > 0 && <p className="cmd-index-note" role="status">
          正在载入{loading.map(item => item.label).join("、")}索引… {partialHint}
        </p>}
        {failed.length > 0 && <p className="cmd-index-note" role="alert">
          {failed.map(item => item.label).join("、")}索引暂不可用。{!loading.length && partialHint}
          <button type="button" onClick={retry}>重试</button>
        </p>}
        {!incomplete.length && category === "pr" && <p className="cmd-index-note">日报与专题合并统计，按仓库和 PR 编号去重。</p>}
        <div className="cmd-results" ref={listRef} role="listbox" aria-label="搜索结果">
          {results.length === 0 && !incomplete.length ? (
            <div className="cmd-empty">
              <p>{parseArxivId(query) ? `本站未收录 “${query}” 对应的论文或版本` : `未找到与 “${query}” 匹配的条目`}</p>
              <small>可尝试搜索 PR 编号（如 66324）、算子名称（如 FlashAttn / MoE / KV）或日期。</small>
            </div>
          ) : (
            results.map((item, idx) => {
              const Icon =
                item.kind === "pr"
                  ? GitPullRequest
                  : item.kind === "report"
                    ? CalendarDays
                    : item.kind === "topic" || item.kind === "paper"
                      ? BookOpen
                      : Compass;
              const target = evidenceTarget(item);
              return <div className="cmd-result-row" key={item.id}>
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  data-result-index={idx}
                  className={idx === activeIndex ? "cmd-item active" : "cmd-item"}
                  onMouseMove={() => select(item.id)}
                  onClick={() => selectResult(item)}
                >
                  <span className={`cmd-item-icon cmd-tone-${item.badgeTone ?? "stage"}`}>
                    <Icon size={16} aria-hidden />
                  </span>
                  <span className="cmd-item-body">
                    <span className="cmd-item-top">
                      <strong>{item.title}</strong>
                      {item.badge && (
                        <span className={`cmd-badge cmd-tone-${item.badgeTone ?? "stage"}`}>{item.badge}</span>
                      )}
                    </span>
                    <small>{item.subtitle}</small>
                  </span>
                  <ArrowRight size={15} className="cmd-item-arrow" aria-hidden />
                </button>
                {target && <PublicProjectEvidenceEntry target={target} />}
              </div>;
            })
          )}
        </div>

        {keyboard && <footer className="cmd-footer">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>Enter</kbd> 跳转
          </span>
          <span>
            <kbd>Esc</kbd> 关闭
          </span>
        </footer>}
      </div>
    </div>
  );
}
