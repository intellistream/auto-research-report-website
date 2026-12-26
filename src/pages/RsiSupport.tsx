import { ArrowRight, ArrowUpRight, BookOpen, ChevronRight, Terminal } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { CopyText } from "../views/McpCopy";
import { experts, revision } from "./rsi-experts.json";
import "./rsi-support.css";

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

export default function RsiSupport() {
  const [query, setQuery] = useSearchParams();
  const expert = experts.find(item => item.id === query.get("expert")) ?? experts[0];
  return <article className="rsi-support">
    <header>
      <h1>RSI Support</h1>
      <p>RSI Agent 可以从日报中查找优化方案，再借助专题专家分析本机运行记录，判断哪些方案值得实验。</p>
    </header>

    <section className="rs-lookup" aria-labelledby="rs-query">
      <div>
        <h2 id="rs-query"><Terminal aria-hidden />日报查询接口</h2>
        <p>主 Agent 通过 MCP 工具 <code>sage_lookup</code> 检索已发布的日报。每次最多返回 3 条论文或 PR 摘录及原文链接。也可以直接调用 HTTP 接口，查询未命中时不会自动发起深度调研。</p>
        <nav aria-label="日报查询工具">
          <ReportLink hash="lookup">在线试查</ReportLink>
          <ReportLink hash="mcp">接入 MCP</ReportLink>
          <ReportLink hash="mcp-reference">参数说明</ReportLink>
          <a href={repo + "/docs/agent/SAGE_RESEARCH.zh.md"}>RSI 配置<ArrowUpRight aria-hidden /></a>
        </nav>
      </div>
      <div className="rs-example">
        <div><strong>查询 Ascend 预填充优化</strong><CopyText label="复制 curl" value={curl} /></div>
        <pre>{curl}</pre>
        <p>无需密钥。只提交公开关键词，保留 Origin 请求头。</p>
      </div>
    </section>

    <section aria-labelledby="rs-experts">
      <h2 id="rs-experts"><BookOpen aria-hidden />技术专题与专家 Agent</h2>
      <p>RSI 将技术专题中的分析方法整理成 {experts.length} 位专家的知识卡。开启 <code>--topic-experts</code> 后，主 Agent 每轮最多咨询两位专家，证据充分时可直接决策。专家只分析主 Agent 提供的记录，不联网查日报，也不提交实验。</p>
      <div className="rs-directory">
        <nav aria-label="专题专家">
          {experts.map(item => <Link key={item.id} to={"?expert=" + item.id} preventScrollReset
            aria-current={item === expert ? "true" : undefined}>
            {item.name}{item === expert && <ChevronRight aria-hidden />}
          </Link>)}
        </nav>
        <label>选择专家
          <select value={expert.id} onChange={event => setQuery({ expert: event.target.value }, { preventScrollReset: true })}>
            {experts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <div className="rs-problems">
          <div aria-live="polite" aria-atomic="true">
            <h3>{expert.name}</h3>
            <p>{expert.when}</p>
          </div>
          {expert.entries.map((entry, index) => <details key={expert.id + entry.path} open={index === 0}>
            <summary>{entry.question}</summary>
            <dl>
              <dt>核对记录</dt><dd>{entry.observe}</dd>
              <dt>何时换方向</dt><dd>{entry.check}</dd>
            </dl>
            <Link to={entry.path}>阅读对应专题<ArrowRight aria-hidden /></Link>
          </details>)}
        </div>
      </div>
      <nav className="rs-sources" aria-label="RSI 专家资料">
        <Link to="/topics/rsi">推理引擎自进化专题<ArrowRight aria-hidden /></Link>
        <a href={repo + "/docs/agent/TOPIC_EXPERTS.zh.md"}>离线咨询示例<ArrowUpRight aria-hidden /></a>
        <a href={repo + "/python/rsi_agent/manifests/topic_experts.json"}>专家配置 · {revision.slice(0, 7)}<ArrowUpRight aria-hidden /></a>
      </nav>
    </section>
  </article>;
}
