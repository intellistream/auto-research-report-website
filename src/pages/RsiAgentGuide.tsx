import { Link, useSearchParams } from "react-router-dom";
import { CopyText } from "../views/McpCopy";
import { experts, revision } from "./rsi-experts.json";
import "./rsi-agent.css";

const workbench = "https://workbench.sage.org.ai";
const repo = "https://github.com/vLLM-HUST/vllm-hust-RSI/blob/" + revision;
const curl = [
  "curl -fsS '" + workbench + "/api/reader/lookup'",
  "  -H 'Origin: " + workbench + "'",
  "  -H 'Content-Type: application/json'",
  '  --data \'{"keywords":"prefill","scope":"ascend","limit":1}\'',
].join(" \\\n");

function ReportLink({ hash, children }: { hash: string; children: string }) {
  const path = "/reports#" + hash;
  return import.meta.env.VITE_WORKBENCH_MODE === "enabled"
    ? <Link to={path}>{children}</Link> : <a href={workbench + path}>{children}</a>;
}

export default function RsiAgentGuide() {
  const [query, setQuery] = useSearchParams();
  const expert = experts.find(item => item.id === query.get("expert")) ?? experts[0];
  return <article className="rsi-agent">
    <section>
      <h2>从日报查找优化线索</h2>
      <p>主 Agent 可以用 <code>sage_lookup</code> 查询已发布的日报。每次最多返回 3 条论文或 PR 摘录及原文链接。命中后还要核对本机版本和负载，未命中时不会自动发起深度调研。</p>
      <nav aria-label="日报查询工具">
        <ReportLink hash="lookup">在线试查</ReportLink>
        <ReportLink hash="mcp">接入 MCP</ReportLink>
        <ReportLink hash="mcp-reference">查询参数</ReportLink>
      </nav>
      <details>
        <summary>HTTP 接口示例 · 查询 Ascend 预填充优化</summary>
        <pre>{curl}</pre>
        <CopyText label="复制 curl" value={curl} />
        <p>无需密钥。请只提交公开关键词，保留示例中的 Origin 请求头。</p>
      </details>
    </section>
    <section>
      <h2>用专题专家判断下一步测什么</h2>
      <p>开启 <code>--topic-experts</code> 后，主 Agent 每轮可咨询 0～2 位专家。专家根据技术专题整理的判断方法，分析主 Agent 提供的运行记录，不联网查日报，也不执行实验。主 Agent 结合建议选择候选或停止。</p>
      <div className="rsi-picker">
        <label>选择专家
          <select value={expert.id} onChange={event => {
            const next = new URLSearchParams(query);
            next.set("expert", event.target.value);
            setQuery(next, { preventScrollReset: true });
          }}>
            {experts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <p aria-live="polite">{expert.when}</p>
      </div>
      <div key={expert.id}>
        {expert.entries.map((entry, index) => <details key={entry.path} open={index === 0}>
          <summary>{entry.question}</summary>
          <dl>
            <dt>核对记录</dt><dd>{entry.observe}</dd>
            <dt>何时换方向</dt><dd>{entry.check}</dd>
          </dl>
          <Link to={entry.path}>阅读对应专题 →</Link>
        </details>)}
      </div>
      <nav aria-label="RSI 专家资料">
        <a href={repo + "/docs/agent/TOPIC_EXPERTS.zh.md"}>运行离线示例</a>
        <a href={repo + "/python/rsi_agent/manifests/topic_experts.json"}>专家配置 · {revision.slice(0, 7)}</a>
      </nav>
    </section>
  </article>;
}
