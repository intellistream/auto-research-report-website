import LoadingSkeleton from "../shell/LoadingSkeleton";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import { useEffect, useState } from "react";
import { AgentApiError, type RetrievalTraceHit, type TurnEvidence } from "./workbench-agent-contracts";
import { isSafeHttpUrl } from "../shell/safe-http-url";

const SOURCE_TYPES: Record<string, string> = { public_daily: "公开日报", report: "项目报告", session: "历史对话", history: "历史对话", note: "笔记", notes: "笔记", local_file: "本地文献", memory: "记忆" };

// The sealed reader hashes the versioned document identity and exact anchor
// into resourceId. sourceId belongs to the retrieval record, not the excerpt.
// Leave legacy hits and unfamiliar scope/location metadata separate.
const sealedFields = new Set([
  "resourceId", "sourceId", "sourceType", "sourceArchived", "sourcePath", "level",
  "title", "text", "modelId", "score", "scoreKind", "cited",
]);

function evidenceRows(hits: RetrievalTraceHit[]) {
  const rows: RetrievalTraceHit[][] = [];
  const groups = new Map<string, RetrievalTraceHit[]>();
  for (const hit of hits) {
    if (hit.sourceType !== "public_daily" || hit.sourceArchived !== false ||
      !/^public:[a-f0-9]{64}$/.test(hit.resourceId) || !/^sealed-public:[a-f0-9]{64}$/.test(hit.sourceId) ||
      Object.keys(hit).some(key => !sealedFields.has(key))) {
      rows.push([hit]);
      continue;
    }
    const key = JSON.stringify([hit.resourceId, hit.level, hit.sourcePath, hit.title, hit.text, hit.modelId, hit.scoreKind]);
    const group = groups.get(key);
    if (group) group.push(hit);
    else {
      const first = [hit];
      groups.set(key, first);
      rows.push(first);
    }
  }
  return rows;
}

function relevance(hit: RetrievalTraceHit) {
  return typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score.toFixed(3) : "未提供";
}

export default function WorkbenchTurnEvidence({ turnId, load, onOpenReport, onOpenLocalFile }: {
  turnId: string; load: (turnId: string, signal: AbortSignal) => Promise<TurnEvidence>;
  onOpenReport?: (id: string, sectionId?: string) => void; onOpenLocalFile?: (anchor: LocalFileAnchor) => void;
}) {
  const [open, setOpen] = useState(false), [revision, setRevision] = useState(0);
  const [response, setResponse] = useState<{ turnId: string; load: typeof load; value: TurnEvidence } | null>(null);
  const [error, setError] = useState("");
  const result = response?.turnId === turnId && response.load === load ? response.value : null;
  useEffect(() => {
    if (!open) { setResponse(null); return; }
    const controller = new AbortController(); setResponse(null); setError("");
    void load(turnId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (value.turnId && value.turnId !== turnId) throw new Error("Unexpected turn");
      setResponse({ turnId, load, value });
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof AgentApiError && [403, 404, 410].includes(cause.status)
        ? "本次依据已不可用，来源可能已删除或访问权限已变化。" : "依据读取失败，请重试。");
    });
    return () => controller.abort();
  }, [open, turnId, load, revision]);
  const rows = open && result?.status === "ready" ? evidenceRows(result.hits) : [];
  return <details className="wb-agent-retrieval-card" data-evidence-turn-id={turnId}
    onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>查看本次依据</summary>
    {open && <>
      <p className="wb-agent-meta">以下是本轮查到的资料。回答中标注的来源才是实际引用的依据。</p>
      {error ? <p role="alert">{error}<button type="button" onClick={() => setRevision(value => value + 1)}>重试读取依据</button></p>
        : !result ? <LoadingSkeleton layout="inline" label="正在读取本次依据…" /> : <>
          {result.status === "ready" && result.materialReadings?.map((line,index) => <p key={index}>{line}</p>)}
          {result.status === "not_recorded" ? <p>这轮回答没有可恢复的检索记录，不会重新检索替代原记录。</p>
            : result.status === "unavailable" ? <p>本次依据已不可用，来源可能已删除、归档或访问权限已变化。</p>
            : result.summary ? <p>{result.summary}</p>
            : rows.length === 0 ? result.materialReadings?.length ? null : <p>本轮检索没有命中资料。</p> : <p>本次依据：{rows.length} 条</p>}
          {!!result.unavailableCount && rows.length > 0 && <p>部分依据已不可用，已隐藏相应片段。</p>}
          {(result.truncated || result.callsTruncated) && <p>记录较长，当前展示部分依据。</p>}
          <ul>{rows.map((records, index) => {
            const hit = records[0];
            return <li key={`${hit.resourceId}:${index}`}>
              {records.some(record => record.cited) && <strong>回答已引用 · </strong>}
              <span className="wb-agent-relevance-badge">{SOURCE_TYPES[hit.sourceType || ""] || "资料"}</span>{" "}<strong>{hit.title || "未命名来源"}</strong>
              <p>{hit.sourcePath}</p>{hit.day && <p>{hit.day}</p>}
              {records.length === 1 ? <p className="wb-agent-meta">检索相关性：{relevance(hit)}</p> :
                <details className="wb-evidence-records">
                  <summary>查看 {records.length} 条检索记录</summary>
                  {records.map((record, i) => <p key={i} className="wb-agent-meta">
                    记录 {i + 1} · 检索相关性：{relevance(record)}<br />
                    来源标识 <code>{record.sourceId}</code>
                  </p>)}
                </details>}
              <p>{hit.text}</p>
              <div className="wb-agent-actions">{hit.fileId && hit.parseVersion && hit.locationId && onOpenLocalFile && <button type="button" onClick={() => onOpenLocalFile(hit as LocalFileAnchor)}>查看文件原文</button>}{hit.reportId && onOpenReport && <button type="button" onClick={() => onOpenReport(hit.reportId!, hit.sectionId)}>查看来源章节</button>}
              {hit.url && isSafeHttpUrl(hit.url) && <a href={hit.url} target="_blank" rel="noopener noreferrer">打开原始来源</a>}
              {hit.reportUrl && /^\/#\/reports\/\d{4}-\d{2}-\d{2}\?section=[A-Za-z0-9_-]+$/.test(hit.reportUrl) && <a href={hit.reportUrl} target="_blank" rel="noopener noreferrer">打开公开日报</a>}</div>
            </li>;
          })}</ul>
        </>}
    </>}
  </details>;
}
