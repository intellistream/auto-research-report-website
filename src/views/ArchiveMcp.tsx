import { useRef, type KeyboardEvent } from "react";
import { Download, X } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { useInteractive } from "../shell/useInteractive";
import { CopyText } from "./McpCopy";
import { LookupPreview } from "./LookupPreview";
import "./archive-mcp.css";

const tabs = [
  ["#mcp", "接入指南"],
  ["#lookup", "在线试用"],
  ["#mcp-reference", "调用参数"],
] as const;
type Section = (typeof tabs)[number][0];
const scriptPath = "/absolute/path/sage_lookup_mcp.py";
const config = [
  "{",
  '  "mcpServers": {',
  '    "sage-daily": {',
  '      "command": "uv",',
  '      "args": [',
  '        "run", "--no-project", "--script",',
  '        "' + scriptPath + '"',
  '      ]',
  "    }",
  "  }",
  "}",
].join("\n");
const example = "用 sage_lookup 找一条 vLLM Ascend 优化分块预填充的 PR，说明适用条件并附上原文链接。";
const call = JSON.stringify({
  name: "sage_lookup", arguments: { keywords: "chunked prefill", scope: "ascend", limit: 1 },
}, null, 2);

export function useArchiveMcp() {
  const navigate = useNavigate();
  const location = useLocation();
  const trigger = useRef<HTMLButtonElement>(null);
  // Fragments are client-only. The server and the hydrating render both start closed.
  const interactive = useInteractive();
  const hash = interactive && import.meta.env.VITE_WORKBENCH_MODE === "enabled"
    ? tabs.find(([route]) => route === location.hash)?.[0] ?? "" : "";
  function select(next: Section | "") {
    navigate({ pathname: location.pathname, search: location.search, hash: next },
      { replace: true, preventScrollReset: true, state: location.state });
  }
  function onKeyDown(event: KeyboardEvent) {
    if (hash && event.key === "Escape" && !event.nativeEvent.isComposing && !event.defaultPrevented) {
      event.preventDefault();
      select("");
      trigger.current?.focus();
    }
  }
  return { hash, open: !!hash, trigger, select, onKeyDown };
}

function Setup() {
  const [before, after] = config.split(scriptPath);
  const snippet = <>
    <pre tabIndex={0} aria-label="客户端配置 JSON">{before}<mark>{scriptPath}</mark>{after}</pre>
    <p>首次运行会下载依赖。若找不到 <code>uv</code>，将 <code>command</code> 改为它的绝对路径。</p>
  </>;
  return <>
    <div className="mcp-setup">
      <h2>用 AI 助手检索日报</h2>
      <p><code>sage_lookup</code> 可查阅公开日报中的 PR 和论文，无需密钥。</p>
      <ol>
        <li>
          <strong>准备本地脚本</strong>
          <span>安装 <a href="https://docs.astral.sh/uv/getting-started/installation/" target="_blank" rel="noreferrer">uv</a>，将脚本保存到本机。</span>
          <a className="mcp-download" href="/api/reader/lookup/stdio" download="sage_lookup_mcp.py">
            <Download size={15} aria-hidden />下载脚本
          </a>
        </li>
        <li>
          <strong>配置 MCP 客户端</strong>
          <span>将 <code>sage-daily</code> 加入 <code>mcpServers</code>，把示例路径换成脚本的绝对路径。</span>
          <CopyText label="复制配置" value={config} />
          <details className="mcp-mobile-code"><summary>查看配置 JSON</summary>{snippet}</details>
        </li>
        <li>
          <strong>重载配置后提问</strong>
          <span>{example}</span>
          <CopyText label="复制提问" value={example} />
        </li>
      </ol>
    </div>
    <div className="mcp-desktop-code">
      <div className="mcp-codebar"><strong>客户端配置</strong><span>JSON · stdio</span></div>
      {snippet}
    </div>
  </>;
}

function Reference() {
  return <>
    <div>
      <h2>检索条件</h2>
      <dl className="mcp-args">
        <dt>keywords</dt><dd>必填，1–8 个关键词需在同一条目中匹配。</dd>
        <dt>scope</dt><dd>来源可选 all（默认）、vllm、ascend 或 papers。</dd>
        <dt>limit</dt><dd>返回 1–3 条，默认 3 条。</dd>
        <dt>max_age_hours</dt><dd>可选，回溯 1–8760 小时，按 UTC 日期筛选。</dd>
      </dl>
      <p><code>hit</code> 返回摘录与原文链接，<code>miss</code> 表示未命中，<code>stale</code> 表示命中项早于指定日期。<code>partial</code> 为真时仅覆盖部分日报。复用结果前请核对快照标识 <code>snapshot</code>。</p>
    </div>
    <div>
      <div className="mcp-codebar">
        <span>tools/call · params</span><CopyText label="复制参数" value={call} />
      </div>
      <pre tabIndex={0} aria-label="MCP 调用参数">{call}</pre>
      <a href="/api/reader/lookup/schema" target="_blank" rel="noreferrer">查看工具定义 ↗</a>
    </div>
  </>;
}

export function ArchiveMcp({ open, hash, select, onKeyDown, trigger }: ReturnType<typeof useArchiveMcp>) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  function move(event: KeyboardEvent, index: number) {
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    select(tabs[next][0]);
    tabRefs.current[next]?.focus();
  }
  return <div id="archive-mcp" role="region" aria-label="MCP 接入" className="archive-mcp" hidden={!open} onKeyDown={onKeyDown}>
    {open && <>
      <div className="mcp-toolbar">
        <div role="tablist" aria-label="MCP 工具">
          {tabs.map(([route, title], i) => <button key={route} type="button" role="tab" ref={el => { tabRefs.current[i] = el; }}
            id={"mcp-tab-" + i} aria-selected={hash === route} aria-controls={"mcp-view-" + i}
            tabIndex={hash === route ? 0 : -1} onClick={() => select(route)} onKeyDown={event => move(event, i)}>
            {title}
          </button>)}
        </div>
        <button type="button" className="mcp-collapse" aria-label="收起 MCP 接入"
          onClick={() => { select(""); trigger.current?.focus(); }}><X size={17} aria-hidden /></button>
      </div>
      <div role="tabpanel" id="mcp-view-0" aria-labelledby="mcp-tab-0" hidden={hash !== "#mcp"}><Setup /></div>
      <div role="tabpanel" id="mcp-view-1" aria-labelledby="mcp-tab-1" hidden={hash !== "#lookup"}><LookupPreview /></div>
      <div role="tabpanel" id="mcp-view-2" aria-labelledby="mcp-tab-2" hidden={hash !== "#mcp-reference"}><Reference /></div>
    </>}
  </div>;
}
