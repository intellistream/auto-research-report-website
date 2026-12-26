import type { FlowIndex } from "./chapter-intros";
import { readJson, type Catalog } from "./report-preview-data";

// Local development previews can inspect uncompiled reports.
export async function loadFlowIndex(path: string, signal: AbortSignal) {
  const data = await readJson<FlowIndex>(path, signal);
  if (data?.schemaVersion !== 1 || !Array.isArray(data.entries) || !data.entries.every(entry =>
    typeof entry?.day === "string" && typeof entry.workId === "string" && typeof entry.title === "string"
    && typeof entry.stage === "string" && typeof entry.number === "string" && typeof entry.version === "string"
  )) throw new Error("PR 索引版本或格式不受支持。");
  return data;
}

export async function loadCatalog(path: string, signal: AbortSignal) {
  const data = await readJson<Catalog>(path, signal);
  if (data?.schemaVersion !== 1 || !data.days || typeof data.days !== "object" || Array.isArray(data.days)
    || !Object.values(data.days).every(day => Array.isArray(day?.versions)
      && day.versions.some(version => version?.sha256 === day.current && version?.counts && version.path))) {
    throw new Error("日报目录版本或格式不受支持。");
  }
  return data;
}
