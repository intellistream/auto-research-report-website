import { useState, type FormEvent } from "react";
import { ArrowRight } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { prepareHomeQuestion } from "../pages/research-prefill";
import { CopyText } from "./McpCopy";

const example = "在 vLLM Ascend 上，分块预填充怎样影响解码等待？请对照 PR 和论文，列出适用条件。";
const tools = [
  ["sage_submit_research", "提交问题", "query 为 2–120 字，days 为 7–365 天，默认 30 天。请把 idempotency_key 换成 1–128 个可打印的 ASCII 字符（不含空格）。同一任务重试时保持不变。"],
  ["sage_get_status", "查看进度", "job_id 取提交返回的 id。queued 或 running 时稍后再查，complete 时可以下载。failed 表示失败，请先核对原因。"],
  ["sage_download_markdown", "下载报告", "传入已完成任务的 job_id，保存带引用的 Markdown 报告。核对报告里的证据覆盖范围与限制。"],
  ["sage_download_hypotheses", "下载实验假设", "使用同一个 job_id 保存假设 JSON。假设可能为空，复测前请检查缺失条件。"],
] as const;

// The example is inert. No submission, credential or research status travels through the public reader.
export function ResearchPreview() {
  const [question, setQuestion] = useState(example);
  const navigate = useNavigate();
  const trimmed = question.trim();
  function prepare(e: FormEvent) {
    e.preventDefault();
    if (trimmed.length < 2 || trimmed.length > 120) return;
    prepareHomeQuestion(trimmed);
    navigate("/research");
  }
  return <>
    <div className="mcp-research">
      <h2>准备调研问题</h2>
      <p>网页版使用研究助手账号。这里只填写草稿，登录后再确认提交。</p>
      <form onSubmit={prepare}>
        <textarea aria-label="调研问题" className="site-field" rows={3} maxLength={120} required
          value={question} onChange={e => setQuestion(e.target.value)} placeholder="输入想研究的技术问题" />
        <div className="mcp-codebar">
          <span>{question.length} / 120 字</span>
          <button type="submit" className="field-button" disabled={trimmed.length < 2}>带到研究助手 <ArrowRight size={15} aria-hidden /></button>
        </div>
      </form>
    </div>
    <div className="mcp-research">
      <h2>通过 MCP 调研</h2>
      <p>已接入深度调研的客户端可使用以下提问。机器调用需要单独授权。</p>
      <div className="mcp-prompt">
        {trimmed.length >= 2 ? <>
          <p>{promptFor(trimmed)}</p>
          <CopyText label="复制提问" value={promptFor(trimmed)} />
        </> : <p>请至少输入 2 个字。</p>}
      </div>
    </div>
  </>;
}

function promptFor(query: string) {
  return "研究问题：" + query + "\n先确认检索范围，等我同意后再调用 sage_submit_research。保存任务 ID，完成后下载报告和实验假设。";
}

export function ResearchReference() {
  const [selected, setSelected] = useState(0);
  const [name, title, help] = tools[selected];
  const call = JSON.stringify({ name, arguments: selected === 0
    ? { query: example, days: 30, idempotency_key: "<替换为本次任务的唯一标识>" }
    : { job_id: "<提交返回的任务 ID>" } }, null, 2);
  return <>
    <div>
      <h2>调研任务</h2>
      <p>仅新任务消耗额度。用它的 ID 查询进度，文件下载到本机 ~/.sage-research。</p>
      <div className="mcp-research-tools" role="group" aria-label="调研操作">
        {tools.map(([tool, label], index) => <button key={tool} type="button" aria-pressed={index === selected}
          onClick={() => setSelected(index)}><strong>{label}</strong><code>{tool}</code></button>)}
      </div>
    </div>
    <div>
      <div className="mcp-codebar"><strong>{title}</strong><CopyText label="复制参数" value={call} /></div>
      <pre tabIndex={0} aria-label="MCP 调用参数">{call}</pre>
      <p>{help}</p>
    </div>
  </>;
}
