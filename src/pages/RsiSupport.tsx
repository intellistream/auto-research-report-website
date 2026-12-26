import { useState, type ReactNode } from "react";
import {
  ArrowRight, ArrowUpRight, BookOpen, Boxes, ChevronDown, ChevronRight, Combine,
  Cpu, Gauge, Github, Layers, MemoryStick, Network, Route, ScanEye, Terminal, Workflow,
  type LucideIcon,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { CopyText } from "../views/McpCopy";
import { experts, revision } from "./rsi-experts.json";
import RsiFlow from "./RsiFlow";
import "./rsi-support.css";

const workbench = "https://workbench.sage.org.ai";
const project = "https://github.com/vLLM-HUST/vllm-hust-RSI";
const repo = project + "/blob/" + revision;
const example = { keywords: "prefill", scope: "ascend", limit: 1 };
const examples = {
  cURL: [
    "curl -fsS '" + workbench + "/api/reader/lookup'",
    "  -H 'Origin: " + workbench + "'",
    "  -H 'Content-Type: application/json'",
    "  --data '" + JSON.stringify(example) + "'",
  ].join(" \\\n"),
  MCP: ['{', '  "name": "sage_lookup",', '  "arguments": ' + JSON.stringify(example), '}'].join("\n"),
};

const icons: Record<string, LucideIcon> = {
  "kv-reuse": MemoryStick,
  "slo-inference-execution": Gauge,
  "speculative-decoding": Route,
  aclgraph: Workflow,
  "pd-disaggregation": Network,
  "distributed-parallel-optimization": Combine,
  "model-execution": Cpu,
  "kernel-attention": ScanEye,
  "kernel-moe": Boxes,
  "kernel-norm": Layers,
};

function ReportLink({ hash, children }: { hash: string; children: ReactNode }) {
  const path = "/reports#" + hash;
  return import.meta.env.VITE_WORKBENCH_MODE === "enabled"
    ? <Link to={path}>{children}</Link> : <a href={workbench + path}>{children}</a>;
}

function LookupExample() {
  const [mode, setMode] = useState<keyof typeof examples>("cURL");
  const text = examples[mode];
  return <div className="rs-example">
    <div className="rs-codebar">
      <div role="group" aria-label="选择查询示例">
        {(["cURL", "MCP"] as const).map(key => <button key={key} type="button"
          aria-pressed={key === mode} onClick={() => setMode(key)}>{key}</button>)}
      </div>
      <CopyText key={mode} label="复制" value={text} />
    </div>
    <pre aria-label={mode + " 查询示例"}>{text}</pre>
    <p>{mode === "cURL" ? "无需密钥，请保留 Origin 请求头。" : "连接 MCP 后，使用此参数调用 tools/call。"}</p>
  </div>;
}

function ExpertDirectory() {
  const [query, setQuery] = useSearchParams();
  const expert = experts.find(item => item.id === query.get("expert")) ?? experts[0];
  return <div className="rs-directory">
    <nav aria-label="专题专家">
      {experts.map(item => {
        const Icon = icons[item.id] ?? BookOpen;
        return <Link key={item.id} to={"?expert=" + item.id} preventScrollReset
          aria-current={item === expert ? "true" : undefined}>
          <Icon aria-hidden />{item.name}{item === expert && <ChevronRight aria-hidden />}
        </Link>;
      })}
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
        <summary><span aria-hidden>Q{index + 1}</span>{entry.question}<ChevronDown aria-hidden /></summary>
        <dl>
          <dt>核对记录</dt>
          <dd><ul>{entry.observe.map(metric => <li key={metric}>{metric}</li>)}</ul></dd>
          <dt>何时换方向</dt><dd>{entry.check}</dd>
        </dl>
        <Link to={entry.path}>阅读对应专题<ArrowRight aria-hidden /></Link>
      </details>)}
    </div>
  </div>;
}

export default function RsiSupport() {
  return <article className="rsi-support">
    <header className="rs-hero">
      <div>
        <h1>RSI Support</h1>
        <p>RSI Agent 从推理日报中查找优化线索，按需咨询专题专家，再结合本机运行证据选择下一轮实验。</p>
        <nav aria-label="了解 RSI">
          <a href={project}><Github aria-hidden />RSI 项目<ArrowUpRight aria-hidden /></a>
          <Link to="/topics/rsi">推理引擎自进化专题<ArrowRight aria-hidden /></Link>
        </nav>
      </div>
      <RsiFlow />
    </header>

    <section className="rs-lookup" aria-labelledby="rs-query">
      <div>
        <h2 id="rs-query"><Terminal aria-hidden />日报查询接口</h2>
        <p>通过 MCP 工具 <code>sage_lookup</code> 或 HTTP 接口查询已发布的日报。每次最多返回 3 条论文或 PR 摘录，附原文链接。</p>
        <p>试查 Ascend 上的预填充优化。请只提交公开关键词。未命中时不会自动启动深度调研。</p>
        <nav aria-label="日报查询工具">
          <ReportLink hash="lookup">在线试查<ArrowRight aria-hidden /></ReportLink>
          <ReportLink hash="mcp">接入 MCP</ReportLink>
          <ReportLink hash="mcp-reference">参数说明</ReportLink>
          <a href={repo + "/docs/agent/SAGE_RESEARCH.zh.md"}>RSI 配置<ArrowUpRight aria-hidden /></a>
        </nav>
      </div>
      <LookupExample />
    </section>

    <section aria-labelledby="rs-experts">
      <div className="rs-heading">
        <h2 id="rs-experts"><BookOpen aria-hidden />技术专题与专家 Agent</h2>
        <span>{experts.length} 位专家 · {experts.reduce((count, item) => count + item.entries.length, 0)} 个诊断问题</span>
      </div>
      <p>专家的判断方法来自技术专题。启用 <code>--topic-experts</code> 后，主 Agent 每轮最多咨询两位专家，证据充分时可直接决策。专家只分析主 Agent 提供的记录，不联网查日报，也不提交实验。</p>
      <ExpertDirectory />
      <nav className="rs-sources" aria-label="RSI 专家资料">
        <a href={repo + "/docs/agent/TOPIC_EXPERTS.zh.md"}>离线咨询示例<ArrowUpRight aria-hidden /></a>
        <a href={repo + "/python/rsi_agent/manifests/topic_experts.json"}>专家配置 · {revision.slice(0, 7)}<ArrowUpRight aria-hidden /></a>
      </nav>
    </section>
  </article>;
}
