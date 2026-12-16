import { useLayoutEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ArrowUpRight, X, BookOpen, List } from "lucide-react";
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
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const close = useRef(onReturn);
  close.current = onReturn;

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    // The reader shares the directory area on desktop and uses a modal sheet on small screens.
    const media = window.matchMedia?.("(max-width: 759px), (max-height: 649px)");
    const present = () => {
      if (el.open) el.close?.();
      if (media?.matches && el.showModal) el.showModal();
      else el.open = true;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || media?.matches) return;
      if (document.querySelector("dialog[open].mx-dialog, [aria-modal=true]:not(.mx-inspector)")) return;
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      close.current();
    };
    present();
    media?.addEventListener("change", present);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
      media?.removeEventListener("change", present);
      if (el.open && media?.matches) el.close?.();
    };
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
  }, [scope, view]);

  return (
    <aside className="mx-rail" aria-label="查看详情">
      <dialog
        className="mx-inspector"
        ref={dialog}
        aria-labelledby={panel + "-heading"}
        id={panel + "-details"}
        onCancel={(e) => {
          e.preventDefault();
          onReturn();
        }}
        onClick={(e) => {
          if (e.target === dialog.current) onReturn();
        }}
      >
        <div className="mx-reader">
          <header className="mx-reader-head">
            <div className="mx-reader-title">
              <h3 id={panel + "-heading"} aria-label={stage ? labels[stage] : undefined}>
                {stage ? (
                  <span className="mx-picker">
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
                aria-label="关闭详情"
                title="关闭详情 (Esc)"
              >
                <span className="mx-dismiss-label">返回目录</span>
                <X size={17} aria-hidden />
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
                  PR 明细 <b>{entries.length.toLocaleString("en-US")}</b>
                </button>
              </div>
            )}
          </header>
          <div className="mx-reader-scroll" ref={content}>
            {stage && (
              <section className="mx-guide-content" hidden={!showingGuide} aria-label="环节原理">
                <p className="mx-purpose">{inferenceDemos[stage].purpose}</p>
                <InferenceStageDemo key={stage} stage={stage} guided onSelect={explain ?? select} />
              </section>
            )}
            <section
              hidden={showingGuide}
              onClickCapture={(event) => {
                if ((event.target as Element).closest(".map-v2-pagination button:enabled")) resetReaderScroll();
              }}
              onChangeCapture={resetReaderScroll}
              className="mx-related"
              aria-label={`查看 ${entries.length} 条实际 PR`}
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
                {stage && (!day || chapter?.day === day) && (
                  <ChapterIntro chapter={chapter || undefined} omitIntroPrefix />
                )}
                {selection === "classification_conflict" && (
                  <p className="mx-purpose">同一条 PR 在不同日报中归入了不同环节。每条仅计入总数一次。</p>
                )}
              </div>
              <PRList
                key={scope}
                items={entries}
                searchLabel={stage ? "搜索所选环节 PR" : "搜索 PR"}
                emptyMessage={day ? "当日所选范围没有收录 PR。" : "当前日期与来源范围内没有匹配的 PR。"}
              />
            </section>
          </div>
          <footer className="mx-reader-footer">
            <Link
              to={"/group-mods" + (stage ? "?stage=" + stage : "")}
              aria-label={stage ? "查看本环节的组内 MOD 与社区对照" : "组内 MOD 与社区对照"}
            >
              组内 MOD 对照 <ArrowUpRight size={14} aria-hidden />
            </Link>
            {day && showingGuide && <span>{day}</span>}
          </footer>
        </div>
      </dialog>
    </aside>
  );
}
