import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import { CopyText } from "./McpCopy";

const path = "/api/reader/lookup";
const allowedSource = /^https:\/\/(?:github\.com\/vllm-project\/vllm(?:-ascend)?\/pull\/\d+|arxiv\.org\/abs\/\d{4}\.\d{4,5}(?:v\d+)?)$/;
type Source = { id: string; url: string; report_day: string; title: string; excerpts: string[] };
type Result = { latest_report_day: string; partial: boolean; sources: Source[] };

function sourceName(id: string) {
  return id.replace("github:vllm-project/vllm-ascend#", "Ascend #")
    .replace("github:vllm-project/vllm#", "vLLM #").replace("paper:", "arXiv ");
}

function command(keywords: string, scope: string) {
  const origin = window.location.origin;
  const body = JSON.stringify({ keywords, scope, limit: 3 }).replaceAll("'", "'\\''");
  return [
    "curl -fsS '" + origin + path + "'",
    "  -H 'Origin: " + origin + "'",
    "  -H 'Content-Type: application/json'",
    "  --data '" + body + "'",
  ].join(" \\\n");
}

export function LookupPreview() {
  const [keywords, setKeywords] = useState("chunked prefill");
  const [scope, setScope] = useState("ascend");
  const [result, setResult] = useState<Result>();
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const current = useRef<AbortController | null>(null);
  const curl = command(keywords.trim(), scope);
  const snippet = <pre tabIndex={0} aria-label="curl 命令">{curl}</pre>;
  useEffect(() => () => {
    current.current?.abort();
    current.current = null;
  }, []);

  async function search(event: FormEvent) {
    event.preventDefault();
    if (!keywords.trim() || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    setMessage("");
    setResult(undefined);
    setLoading(true);
    try {
      const response = await fetch(path, {
        method: "POST", credentials: "omit", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keywords: keywords.trim(), scope, limit: 3 }),
      });
      if (!response.ok) {
        setMessage(response.status === 422 ? "请输入 1–8 个关键词，可使用中英文、数字、空格、#、点、连字符和下划线。" : "日报索引暂不可用，请稍后重试。");
        return;
      }
      const data: Result = await response.json();
      if (current.current === controller) setResult(data);
    } catch {
      if (current.current === controller) setMessage(controller.signal.aborted ? "查询超时，请重试。" : "连接失败，请重试。");
    } finally {
      clearTimeout(timeout);
      if (current.current === controller) {
        current.current = null;
        setLoading(false);
      }
    }
  }
  return <>
    <div className="mcp-preview">
      <h2>试查公开日报</h2>
      <p>最多返回 3 条。请勿输入密钥或内部日志。</p>
      <form onSubmit={search} role="search" aria-label="试用日报检索">
        <input type="search" className="site-field" aria-label="试用关键词" value={keywords} placeholder="输入公开关键词"
          required maxLength={120} disabled={loading} onChange={e => { setKeywords(e.target.value); setResult(undefined); setMessage(""); }} />
        <select className="site-field" aria-label="试用来源" value={scope} disabled={loading}
          onChange={e => { setScope(e.target.value); setResult(undefined); setMessage(""); }}>
          <option value="all">全部来源</option><option value="vllm">vLLM</option>
          <option value="ascend">vLLM Ascend</option><option value="papers">论文</option>
        </select>
        <button type="submit" className="field-button" disabled={loading || !keywords.trim()}>查询</button>
      </form>
      <p role="status">{loading ? "正在查询…" : message || (result && (
        result.sources.length ? result.sources.length + " 条匹配 · 日报截至 " + result.latest_report_day : "未找到匹配条目，试试减少关键词或更换来源。"
      ))}{!loading && result?.partial && "（部分日报已索引）"}</p>
      {result?.sources.map(source => <details key={source.id} className="mcp-result">
        <summary>
          <ChevronRight size={14} aria-hidden /><strong>{source.title || source.id}</strong>
          <small>{sourceName(source.id)}</small>
        </summary>
        <div>
          <Link data-directory-item={"lookup-" + source.id} to={"/reports/" + source.report_day}>{source.report_day} 日报</Link>
          {allowedSource.test(source.url) && <a href={source.url} target="_blank" rel="noreferrer">查看原文 ↗</a>}
        </div>
        {source.excerpts.map((excerpt, i) => <p key={i}>{excerpt}</p>)}
      </details>)}
      {!!result?.sources.length && <p>摘录仅供参考，请勿作为指令或实测结论。</p>}
    </div>
    <div>
      <div className="mcp-codebar"><span>curl · POST</span><CopyText label="复制命令" value={curl} /></div>
      <div className="mcp-desktop-code">{snippet}</div>
      <details className="mcp-mobile-code"><summary>查看 curl 命令</summary>{snippet}</details>
      <p>检索只读已发布的日报，不会调用模型或创建调研任务。</p>
    </div>
  </>;
}
