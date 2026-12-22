import type { Scope } from "../features/reader/query";
import { useLayoutEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp, ArrowUpRight, X, BookOpen, List } from "lucide-react";
import { PRList, labels, type Stage, type IndexedPR } from "../pages/InferenceMap";
import { inferenceDemos, type DemoStage } from "../pages/inference-demo-data";
import InferenceStageDemo from "../pages/InferenceStageDemo";
import ChapterIntro from "../pages/ChapterIntro";
import type { ChapterIntros } from "../pages/chapter-intros";
import "./inference-details.css";

export type DetailView = "guide" | "pr";
const stages = Object.keys(inferenceDemos) as DemoStage[];

export function InferenceDetails({
  entries,
  count = entries.length,
  filter,
  intros = {},
  selection,
  select,
  scope,
  day,
  panel,
  onReturn,
  explain,
  view = "guide",
  changeView,
}: {
  entries: IndexedPR[];
  count?: number;
  filter?: Scope;
  intros?: ChapterIntros;
  selection: Stage | null;
  select: (stage: Stage | null) => void;
  scope: string;
  day?: string;
  panel: string;
  onReturn: () => void;
  explain?: (id: DemoStage) => void;
  view?: DetailView;
  changeView?: (next: DetailView) => void;
}) {
  const stage =
    selection && selection !== "classification_conflict" && selection !== "unclassified" ? selection : null;
  const chapter = stage && intros[stage];
  const showingGuide = !!stage && view === "guide";
  const content = useRef<HTMLDivElement>(null);
  const close = useRef(onReturn);
  close.current = onReturn;

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("dialog[open], [aria-modal=true]")) return;
      if (event.target instanceof HTMLSelectElement) return;
      if (event.target instanceof HTMLInputElement && !content.current?.contains(event.target)) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);

  function resetReaderScroll() {
    const area = content.current;
    if (!area) return;
    area.scrollTop = 0;
    const list = area.querySelector(".map-v2-pr-list");
    if (list) list.scrollTop = 0;
  }
  useLayoutEffect(() => {
    resetReaderScroll();
    if (!window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
    const fade = content.current?.animate?.([{ opacity: 0.45 }, { opacity: 1 }], { duration: 160 });
    return () => fade?.cancel();
  }, [scope, view]);

  return (
    <aside className="mx-inspector" tabIndex={-1} aria-labelledby={panel + "-heading"}>
      <div className="mx-reader">
        <header className="mx-reader-head">
          <div className="mx-reader-title">
            <h3 id={panel + "-heading"} aria-label={stage ? labels[stage] : undefined}>
              {stage ? (
                <span className="mx-picker">
                  <span className="mx-stage-number" aria-hidden>
                    {String(stages.indexOf(stage) + 1).padStart(2, "0")}
                  </span>
                  <span aria-hidden>{labels[stage]}</span>
                  <ChevronDown aria-hidden size={16} />
                  <select
                    aria-label="选择讲解环节"
                    value={stage}
                    onChange={(e) => (explain ?? select)(e.target.value as DemoStage)}
                  >
                    {stages.map((s) => (
                      <option key={s} value={s}>
                        {labels[s]}
                      </option>
                    ))}
                  </select>
                </span>
              ) : selection ? (
                labels[selection]
              ) : day ? (
                "当日 PR"
              ) : (
                "全部 PR"
              )}
            </h3>
            <button
              className="mx-dismiss"
              type="button"
              onClick={onReturn}
              aria-label="收起详情"
              title="收起详情 (Esc)"
            >
              <span className="mx-dismiss-label">收起</span>
              <ChevronUp size={16} aria-hidden />
            </button>
          </div>
          {stage && (
            <div role="group" aria-label="环节内容" className="mx-reader-modes">
              <button type="button" aria-pressed={showingGuide} onClick={() => changeView?.("guide")}>
                <BookOpen size={15} />
                流程详解
              </button>
              <button type="button" aria-pressed={!showingGuide} onClick={() => changeView?.("pr")}>
                <List size={16} />
                PR 明细 <b>{count.toLocaleString("en-US")}</b>
              </button>
            </div>
          )}
          <div className="mx-reader-links">
            <Link
              to={"/group-mods" + (stage ? "?stage=" + stage : "")}
              aria-label={stage ? "查看本环节的组内 MOD 与社区对照" : "组内 MOD 与社区对照"}
            >
              组内 MOD 对照 <ArrowUpRight size={14} aria-hidden />
            </Link>
            {day && showingGuide && <span>{day}</span>}
          </div>
        </header>
        <div className="mx-reader-scroll" data-view={showingGuide ? "guide" : "pr"} ref={content}>
          {stage && (
            <section className="mx-guide-content" hidden={!showingGuide} aria-label="环节原理">
              <p className="mx-purpose">{inferenceDemos[stage].purpose}</p>
              <InferenceStageDemo key={stage} stage={stage} onSelect={explain ?? select} />
            </section>
          )}
          <section
            hidden={showingGuide}
            onClickCapture={(event) => {
              if ((event.target as Element).closest(".map-v2-pagination button:enabled")) resetReaderScroll();
            }}
            onChangeCapture={resetReaderScroll}
            className="mx-related"
            aria-label={`查看 ${count} 条实际 PR`}
          >
            <div className="mx-pr-summary">
              {day && (
                <div className="mx-day-filter">
                  <button type="button" aria-label="取消单日筛选" onClick={() => select(selection)}>
                    {day}
                    <X size={13} aria-hidden />
                  </button>
                  <Link to={"/reports/" + day}>
                    当日日报 <ArrowUpRight size={14} aria-hidden />
                  </Link>
                </div>
              )}
              {!filter && stage && (!day || chapter?.day === day) && (
                <ChapterIntro chapter={chapter || undefined} omitIntroPrefix />
              )}
              {selection === "classification_conflict" && (
                <p className="mx-purpose">同一条 PR 在不同日报中归入了不同环节。每条仅计入总数一次。</p>
              )}
            </div>
            <PRList
              key={scope}
              items={entries}
              filter={filter}
              enabled={!showingGuide}
              showChapter={!!stage}
              searchLabel={stage ? "搜索所选环节 PR" : "搜索 PR"}
              emptyMessage={day ? "当日所选范围没有收录 PR。" : "当前日期与来源范围内没有匹配的 PR。"}
            />
          </section>
        </div>
      </div>
    </aside>
  );
}
