import type { LocalFileRecord } from "./workbench-local-files-types";
import { filePositionLabel } from "./workbench-local-files-types";
const labels = { processing: "处理中", ready: "已入库", failed: "处理失败", deleted: "来源已删除" };
export default function WorkbenchLocalFileStatus({ file }: { file: LocalFileRecord }) {
  return <div className="wb-file-state" data-file-state={file.state}>
    <span className="wb-file-state-label">{file.state === "processing" && file.parseVersion ? "补充处理中 · 现有内容仍可使用" : labels[file.state]}{file.state === "ready" && file.phase === "failed" ? " · 补充处理失败" : ""}{file.state === "processing" ? file.phase === "queued" ? " · 排队中" : " · 正在解析" : ""}</span>
    {file.state === "processing" && <progress aria-label={`${file.filename} 处理进度`} />}
    {file.error && <p role="status">{file.error.category === "configuration" ? "处理配置不可用：" : ""}{file.error.message}</p>}
    {file.coverage.totalPages > 0 && file.state === "ready" && <small>{file.coverage.usablePages.length} / {file.coverage.totalPages} 页可用</small>}
    {file.coverage.missing.length > 0 && <ul aria-label="未识别位置">{file.coverage.missing.map((item, i) => <li key={i}>{typeof item === "number" ? `第 ${item} 页未能识别` : `${item.page ? filePositionLabel({ kind: "pdf", page: item.page }) + "：" : ""}${item.message}`}</li>)}</ul>}
    {file.coverage.issues.length > 0 && <details><summary>查看处理说明</summary><ul>{file.coverage.issues.map((issue, i) => <li key={i}>{issue.page ? `第 ${issue.page} 页：` : ""}{issue.category === "configuration" ? "配置或页图传输许可未就绪；" : ""}{issue.message}</li>)}</ul></details>}
  </div>;
}
