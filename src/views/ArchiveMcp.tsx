import { useRef, type KeyboardEvent } from "react";
import { BookOpenText, Check, Download, Search, X } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useInteractive } from "../shell/useInteractive";
import { CopyText } from "./McpCopy";
import { LookupPreview } from "./LookupPreview";
import { ResearchPreview, ResearchReference } from "./ResearchPreview";
import "./archive-mcp.css";

const modes = [
  { title: "快速检索", note: "查日报里的 PR 和论文", access: "免密钥", icon: Search,
    routes: ["#mcp", "#lookup", "#mcp-reference"] },
  { title: "深度调研", note: "生成报告和实验假设", access: "需授权", icon: BookOpenText,
    routes: ["#mcp-deep", "#deep-preview", "#deep-reference"] },
] as const;
const tabs = ["接入指南", "在线试用", "调用参数"] as const;
type Section = (typeof modes)[number]["routes"][number];
const quickExample = "用 sage_lookup 找一条 vLLM Ascend 优化分块预填充的 PR，说明适用条件并附上原文链接。";
const deepExample = "调研分块预填充对解码等待的影响。先列出研究问题，等我确认后再提交，返回任务 ID。";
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
    ? modes.flatMap(mode => mode.routes).find(route => route === location.hash) ?? "" : "";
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

function Setup({ deep }: { deep: boolean }) {
  const filename = deep ? "sage_research_mcp.py" : "sage_lookup_mcp.py";
  const scriptPath = "/absolute/path/" + filename;
  const name = deep ? "sage-research" : "sage-daily";
  const config = [
    "{",
    '  "mcpServers": {',
    '    "' + name + '": {',
    '      "command": "uv",',
    '      "args": [',
    '        "run", "--no-project", "--script",',
    '        "' + scriptPath + '"',
    "      ]",
    "    }",
    "  }",
    "}",
  ].join("\n");
  const [before, after] = config.split(scriptPath);
  const example = deep ? deepExample : quickExample;
  const snippet = <>
    <pre tabIndex={0} aria-label="客户端配置 JSON">{before}<mark>{scriptPath}</mark>{after}</pre>
    <p>{deep ? <>通过客户端的私密环境变量设置服务地址 <code>SAGE_RESEARCH_BASE_URL</code> 和令牌 <code>SAGE_RESEARCH_API_TOKEN</code>。请勿把令牌写进提问。</>
      : <>首次运行会下载依赖。若找不到 <code>uv</code>，将 <code>command</code> 改为它的绝对路径。</>}</p>
  </>;
  return <>
    <div className="mcp-setup">
      <h2>{deep ? "让 AI 助手调研一个问题" : "用 AI 助手检索日报"}</h2>
      <p>{deep ? <>提交后先返回任务 ID，报告在后台生成。新任务会使用调研额度。</>
        : <><code>sage_lookup</code> 直接返回最多 3 条摘录和原文链接，不消耗调研额度。</>}</p>
      <ol>
        <li>
          <strong>{deep ? "准备调研客户端" : "准备本地脚本"}</strong>
          <span>安装 <a href="https://docs.astral.sh/uv/getting-started/installation/" target="_blank" rel="noreferrer">uv</a>，
            {deep ? <>把脚本和管理员提供的 <code>sage_research_tool.py</code> 放在同一目录。</> : "将脚本保存到本机。"}</span>
          <a className="mcp-download" href={deep ? "/api/reader/lookup/research-stdio" : "/api/reader/lookup/stdio"} download={filename}>
            <Download size={15} aria-hidden />下载脚本
          </a>
        </li>
        <li>
          <strong>配置 MCP 客户端</strong>
          <span>将 <code>{name}</code> 加入 <code>mcpServers</code>，{deep ? "替换脚本路径并设置服务地址与令牌。" : "把示例路径换成脚本的绝对路径。"}</span>
          <CopyText label="复制配置" value={config} />
          <details className="mcp-mobile-code"><summary>{deep ? "查看配置与环境变量" : "查看配置 JSON"}</summary>{snippet}</details>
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
  const deep = modes[1].routes.some(route => route === hash);
  const mode = modes[deep ? 1 : 0];
  const section = Math.max(0, mode.routes.findIndex(route => route === hash));
  function move(event: KeyboardEvent, index: number) {
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    select(mode.routes[next]);
    tabRefs.current[next]?.focus();
  }
  return <div id="archive-mcp" role="region" aria-label="MCP 接入" className="archive-mcp" hidden={!open} onKeyDown={onKeyDown}>
    {open && <>
      <div className="mcp-modes" role="group" aria-label="选择调研方式">
        {modes.map(option => <button key={option.title} type="button" aria-pressed={mode === option}
          aria-label={option.title} aria-describedby={"mcp-mode" + option.routes[0].slice(1)}
          onClick={() => select(option.routes[section])}>
          <option.icon size={19} aria-hidden />
          <span><strong>{option.title}</strong>
            <span id={"mcp-mode" + option.routes[0].slice(1)}><span>{option.note}</span><small>{option.access}</small></span>
          </span>
          {mode === option && <Check size={16} aria-hidden />}
        </button>)}
      </div>
      <div className="mcp-toolbar">
        <div role="tablist" aria-label={mode.title}>
          {tabs.map((title, i) => <button key={title} type="button" role="tab" ref={el => { tabRefs.current[i] = el; }}
            id={"mcp-tab-" + i} aria-selected={section === i} aria-controls={"mcp-view-" + i}
            tabIndex={section === i ? 0 : -1} onClick={() => select(mode.routes[i])} onKeyDown={event => move(event, i)}>
            {title}
          </button>)}
        </div>
        <button type="button" className="mcp-collapse" aria-label="收起 MCP 接入"
          onClick={() => { select(""); trigger.current?.focus(); }}><X size={17} aria-hidden /></button>
      </div>
      <div role="tabpanel" id="mcp-view-0" aria-labelledby="mcp-tab-0" hidden={section !== 0}><Setup key={mode.title} deep={deep} /></div>
      <div role="tabpanel" id="mcp-view-1" aria-labelledby="mcp-tab-1" hidden={section !== 1}>
        <div hidden={deep} className="mcp-trial"><LookupPreview /></div>
        <div hidden={!deep} className="mcp-trial"><ResearchPreview /></div>
      </div>
      <div role="tabpanel" id="mcp-view-2" aria-labelledby="mcp-tab-2" hidden={section !== 2}>
        {deep ? <ResearchReference /> : <Reference />}
      </div>
      <Link className="mcp-rsi" to="/topics/rsi?view=agent">RSI Agent 如何使用日报与专题专家 →</Link>
    </>}
  </div>;
}
