import type { FlowIndex } from "./chapter-intros";
import { reportAsset, type Catalog } from "./report-preview-data";

// Only retry idempotent index reads. Never restart a cancelled route or repeat
// an authentication denial. Keep an unresponsive origin from pinning the skeleton.
async function readIndex(path: string, signal: AbortSignal): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(abort, 15000);
    let status: number | undefined;
    try {
      const response = await fetch(reportAsset(path), { signal: controller.signal, cache: "no-cache" });
      status = response.status;
      if (!response.ok) throw new Error(`无法读取 ${path}（HTTP ${status}）`);
      return await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (attempt || (status && status >= 400 && status < 500 && status !== 408)) {
        if (controller.signal.aborted) throw new Error("读取超时");
        if (error instanceof SyntaxError) throw new Error("收到的索引文件不是有效的 JSON。");
        throw error;
      }
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    await new Promise(resolve => window.setTimeout(resolve, 500));
  }
}

export async function loadFlowIndex(path: string, signal: AbortSignal) {
  const data = await readIndex(path, signal) as FlowIndex;
  if (data?.schemaVersion !== 1 || !Array.isArray(data.entries) || !data.entries.every(entry =>
    typeof entry?.day === "string" && typeof entry.workId === "string" && typeof entry.title === "string"
    && typeof entry.stage === "string" && typeof entry.number === "string" && typeof entry.version === "string"
  )) throw new Error("PR 索引版本或格式不受支持。");
  return data;
}

export async function loadCatalog(path: string, signal: AbortSignal) {
  const data = await readIndex(path, signal) as Catalog;
  if (data?.schemaVersion !== 1 || !data.days || typeof data.days !== "object" || Array.isArray(data.days)
    || !Object.values(data.days).every(day => Array.isArray(day?.versions)
      && day.versions.some(version => version?.sha256 === day.current && version?.counts && version.path))) {
    throw new Error("日报目录版本或格式不受支持。");
  }
  return data;
}
