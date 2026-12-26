import { useReaderQuery, type Scope } from "../features/reader/query";
import { useSearchInput } from "../shell/useSearchInput";
import ChapterIntro from "./ChapterIntro";
import { useState, type ReactNode } from "react";
import { ArrowUpRight, Box, Cable, ChevronLeft, ChevronRight, GitBranch, Recycle, Search, Sparkles } from "lucide-react";
import { Link } from "react-router-dom";
import CompleteInferenceFlow from "./CompleteInferenceFlow";
import "./inference-map.css";
import inferenceStages from "../inference-stages.json";

export const labels = { ...inferenceStages, classification_conflict: "分类不一致", unclassified: "待分类" };

export type Stage = keyof typeof labels;
export type IndexedPR = { day: string; version: string; stage: string; number: string; workId: string; title: string; originalTitle?: string; searchText?: string };

const stages = Object.keys(inferenceStages) as (keyof typeof inferenceStages)[];
const main = [
  { key: "scheduling", action: "排队 → 成批" },
  { key: "prefill", action: "输入 → KV 与首 token" },
  { key: "decode", action: "复用 KV → 逐步生成" },
  { key: "output_return", action: "边生成 → 边返回" },
] as const;
const supportArt = {
  startup: { icon: Box, note: "服务启动时" },
  pd_transfer: { icon: Cable, note: "可选 · 从输入到生成" },
  speculative: { icon: Sparkles, note: "可选 · 草稿 → 验证" },
  resource_reclaim: { icon: Recycle, note: "结束后释放引用 · 缓存按条件复用" },
} as const;

function isAscend({ workId }: IndexedPR) {
  return workId.startsWith("github:vllm-project/vllm-ascend#");
}

function StageVolume({ total, ascend, max }: { total: number; ascend: number; max: number }) {
  const upstream = total - ascend;
  return (
    <span className="map-v2-volume">
      <span className="map-v2-count" aria-hidden="true"><b>{total}</b> PR</span>
      <span className="map-v2-sr-only">{total} 个 PR，vLLM {upstream} 个，vLLM Ascend {ascend} 个</span>
      <span className="map-v2-track" aria-hidden="true" title={`vLLM ${upstream} · vLLM Ascend ${ascend}`}>
        <span className="map-v2-upstream" style={{ width: 100 * upstream / max + "%" }} />
        <span className="map-v2-ascend" style={{ width: 100 * ascend / max + "%" }} />
      </span>
    </span>
  );
}

export function PRList({ items, filter, enabled = true, showChapter, searchLabel = "搜索所选环节 PR", emptyMessage = "当前日期与来源范围内，这个环节没有收录 PR。" }: {
  items: IndexedPR[]; filter?: Scope; enabled?: boolean; showChapter?: boolean; searchLabel?: string; emptyMessage?: string;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const search = useSearchInput(query, value => { setQuery(value); setPage(0); });
  const size = 8;
  const needle = query.trim().toLowerCase().replace(/^#\s*/, "");
  const matching = items.filter(({ title, workId }) => `${title} ${workId}`.toLowerCase().includes(needle));
  const [attempt, retry] = useState(0);
  const result = useReaderQuery(enabled && filter ? { kind: "evidence", scope: filter, query, limit: size, offset: page * size } : undefined, attempt);
  const total = filter ? result?.data?.total ?? 0 : matching.length;
  const pages = Math.ceil(total / size);
  const current = Math.min(page, Math.max(0, pages - 1));
  const rows = filter ? result?.data?.entries ?? [] : matching.slice(current * size, (current + 1) * size);
  const pending = enabled && !!filter && !result;
  return (
    <div className="map-v2-details">
      {showChapter && filter && result?.data && <ChapterIntro chapter={result.data.chapter} omitIntroPrefix />}
      <div className="map-v2-detail-heading">
        <label className="map-v2-search">
          <Search size={16} aria-hidden />
          <input type="search" name="pr" autoComplete="off" aria-label={searchLabel} placeholder="搜索标题或 PR 编号…"
            {...search.input} maxLength={512} />
        </label>
      </div>
      <div className="map-v2-pr-list" aria-live="polite">
        {pending && <p role="status">正在读取 PR…</p>}
        {result?.error && <button type="button" onClick={() => retry(n => n + 1)}>重试读取 PR</button>}
        {rows.map((item) => {
          const ascend = isAscend(item);
          const search = new URLSearchParams({ section: item.number, version: item.version });
          return (
            <Link key={item.workId} className="map-v2-pr-row" to={{ pathname: `/reports/${item.day}`, search: search.toString() }}>
              <span className="map-v2-repo">{ascend ? "vLLM Ascend" : "vLLM"} <b>#{item.workId.split("#").at(-1)}</b></span>
              <span className="map-v2-pr-title"><strong>{item.title}</strong></span>
              <time dateTime={item.day}>{item.day}</time>
              <ArrowUpRight size={16} aria-hidden />
            </Link>
          );
        })}
        {!pending && !result?.error && !total && <p className="map-v2-empty">{needle ? "没有匹配的 PR，试试其他关键词。" : emptyMessage}</p>}
      </div>
      {pages > 0 && <div className="map-v2-pagination">
        <span role="status">共 {total} 个 · 第 {current + 1} / {pages} 页</span>
        <div>
          <button type="button" aria-label="上一页 PR" disabled={current === 0} onClick={() => setPage(current - 1)}><ChevronLeft size={17} /></button>
          <button type="button" aria-label="下一页 PR" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight size={17} /></button>
        </div>
      </div>}
    </div>
  );
}

export default function InferenceMap({ entries, selection, select: choose, panel, fullFlow, setFullFlow }: {
  entries: IndexedPR[]; selection: Stage | null; select: (stage: Stage) => void; panel: string;
  fullFlow: boolean; setFullFlow: (value: boolean) => void;
}) {
  const grouped = new Map<string, { items: IndexedPR[]; ascend: number }>();
  for (const entry of entries) {
    const group = grouped.get(entry.stage) ?? { items: [], ascend: 0 };
    group.items.push(entry);
    if (isAscend(entry)) group.ascend++;
    grouped.set(entry.stage, group);
  }
  const count = (stage: Stage) => grouped.get(stage)?.items.length ?? 0;
  const busiest = stages.reduce((best, stage) => count(stage) > count(best) ? stage : best);
  const max = Math.max(1, count(busiest));
  const selected = selection;
  const conflicts = count("classification_conflict");

  function stageButton(stage: Stage, content: ReactNode, main = false) {
    return (
      <button type="button" id={panel + "-" + stage}
        data-stage={stage}
        className={main ? "map-v2-node map-v2-primary" : "map-v2-node"}
        aria-pressed={selected === stage} aria-controls={panel + "-details"} onClick={() => choose(stage)}>
        {content}
      </button>
    );
  }

  return (
    <section className="inference-map-v2" aria-labelledby={panel + "-map-title"}>
      <header className="map-v2-heading">
        <div>
          <div className="map-v2-title-row">
            <h2 id={panel + "-map-title"}>沿着推理流程，查看社区改动</h2>
            <button type="button" className="map-v2-flow-toggle" aria-pressed={fullFlow}
              aria-expanded={fullFlow} aria-controls={panel + "-selector"} onClick={() => setFullFlow(!fullFlow)}>
              <GitBranch size={15} aria-hidden />显示完整连线
            </button>
          </div>
          <p>跟随同一条请求，理解每一步的输入、变化与结果，再查看对应的实际 PR。</p>
        </div>
        <div className="map-v2-communities" aria-label="社区图例">
          <span><i className="map-v2-upstream" />vLLM</span>
          <span><i className="map-v2-ascend" />vLLM Ascend</span>
        </div>
      </header>
      <div className="map-v2-layout">
        <div className="map-v2-selector" id={panel + "-selector"}>
          {fullFlow ? <CompleteInferenceFlow entries={entries} selection={selected ?? null} onSelect={choose} embedded /> : (
          <div className="map-v2-diagram" role="group" aria-label="推理流程与社区改动" aria-describedby={panel + "-flow-description"}>
          <p id={panel + "-flow-description"} className="map-v2-sr-only">
            服务启动时准备模型。请求经调度与输入处理开始生成；后续调度、生成与流式返回交替推进。
            P/D 分离时，输入处理经由缓存交接进入循环生成。推测解码是循环生成的可选分支。
            请求结束后释放资源引用；符合条件且未被淘汰的缓存可供后续请求复用。
          </p>
          <div className="map-v2-flow">
            {stages.map((stage) => {
              const volume = <StageVolume total={count(stage)} ascend={grouped.get(stage)?.ascend ?? 0} max={max} />;
              const step = main.findIndex(({ key }) => key === stage);
              if (step >= 0) {
                return (
                  <div key={stage} className={`map-v2-stage map-v2-main-step map-v2-${stage}`}>
                    {stageButton(stage, <>
                      <span className="map-v2-main-label">
                        <span className="map-v2-order" aria-hidden="true">0{step + 1}</span>
                        <span><strong className="map-v2-node-name">{labels[stage]}</strong><small>{main[step].action}</small></span>
                      </span>
                      {volume}
                    </>, true)}
                  </div>
                );
              }

              const { icon: Icon, note } = supportArt[stage as keyof typeof supportArt];
              return (
                <div key={stage} className={`map-v2-stage map-v2-support-step map-v2-${stage}`}>
                  {stageButton(stage, <>
                    <span className="map-v2-support-label">
                      <Icon size={17} aria-hidden />
                      <span><strong className="map-v2-node-name">{labels[stage]}</strong><small>{note}</small></span>
                    </span>
                    {volume}
                  </>)}
                </div>
              );
            })}
          </div>
          <p className="map-v2-flow-note">主线按依赖关系阅读；实际执行中，调度、循环生成与流式返回会交替推进。</p>
          </div>)}
          {!!(conflicts || selected === "classification_conflict") && (
            <div className="map-v2-unplaced">
              {stageButton("classification_conflict", <><span>分类不一致</span><strong>{conflicts} PR</strong></>)}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
