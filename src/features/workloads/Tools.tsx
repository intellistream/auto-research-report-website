import { lastArrival } from "../../../workloads/arrival.js";
import { useRef, useState } from "react";
import { ArrowRight, FileText, Pencil, Upload } from "lucide-react";
import { Link } from "react-router-dom";
import { pools, sourceName, workspacePath as path } from "./navigation";
import { type LoadWorkspace, ResearchView } from "./ResearchView";

const defaults = { pool: "GSM8K", count: "64", limit: "256", timing: "uniform", rate: "4", seed: "42" };
const arrivals = { uniform: "匀速", poisson: "泊松到达", burst: "突发" };
const fields = [
  ["count", "请求数", 1, 5000], ["limit", "每条输出上限（token）", 1, 32767],
  ["rate", "计划速率（请求/秒）", 0.001, 100000], ["seed", "随机种子", 0, 2147483647],
] as const;

// Temporary, non-sensitive parameters only. No files or report content in storage.
let draft = defaults;
function plan(values: typeof defaults) {
  return { mode: "pool_recipe", pool: values.pool, filters: {}, count: +values.count, seed: +values.seed,
    timing: values.timing, rate_rps: +values.rate, max_new_tokens: +values.limit };
}
export function quickPlan(source: string) {
  return pools.includes(source) ? plan({ ...draft, pool: source }) : undefined;
}
export function Recipe({ source, load }: { source?: string; load: LoadWorkspace }) {
  const [values, setValues] = useState(() => pools.includes(source ?? "") ? { ...draft, pool: source! } : draft);
  const [spec, setSpec] = useState<object>();
  function change(field: keyof typeof defaults, value: string) {
    draft = { ...values, [field]: value };
    setValues(draft);
  }
  const tooLong = +values.count >= 1 && +values.count <= 5000 && +values.rate > 0 && lastArrival({ count: +values.count, timing: values.timing, rate_rps: +values.rate, seed: +values.seed }) > 604800000;
  function number(index: number) {
    const [key, label, min, max] = fields[index];
    return <label>{label}
      <input className="site-field" type="number" name={key} min={min} max={max} step={key === "rate" ? "any" : 1}
        value={values[key]} required onChange={e => change(key, e.target.value)} />
    </label>;
  }
  return <>
    <div className="wk-title"><h1>构造负载</h1>
      <Link className="wk-secondary" to={path("recipe/" + values.pool + "/mix")}>多源混合与自然语言构造</Link>
      {spec && <button className="wk-secondary" onClick={() => setSpec(undefined)}><Pencil size={15} />修改参数</button>}
    </div>
    {spec ? <>
      <dl className="wk-stats">
        <div><dt>数据来源</dt><dd>{sourceName(values.pool)}</dd></div>
        <div><dt>请求数</dt><dd>{values.count} 条</dd></div>
        <div><dt>输出上限</dt><dd>{values.limit} token</dd></div>
        <div><dt>到达方式</dt><dd>{arrivals[values.timing as keyof typeof arrivals]}</dd></div>
        <div><dt>计划速率</dt><dd>{values.rate} 请求/秒</dd></div>
        <div><dt>随机种子</dt><dd>{values.seed}</dd></div>
      </dl>
      <div className="wk-heading"><h2>构造与核验</h2></div>
      <p className="wk-note">请在装有工作台、benchmark 和固定读取器的授权服务器上执行。将 STUDIO_DIR 设为首行输出的工作目录。</p>
      <ResearchView load={load} route="recipe" recipe={spec} />
    </> : <form className="wk-box" onSubmit={event => {
      event.preventDefault();
      if (tooLong) return;
      draft = values;
      setSpec(plan(values));
    }}>
      <h2>请求参数</h2>
      <div className="wk-fields">
        <label>数据来源<select name="pool" className="site-field" value={values.pool} onChange={e => change("pool", e.target.value)}>
          {pools.map(id => <option key={id} value={id}>{sourceName(id)}</option>)}</select></label>
        {number(0)}{number(1)}
        <label>到达方式<select name="timing" className="site-field" value={values.timing} onChange={e => change("timing", e.target.value)}>
          {Object.entries(arrivals).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
        {number(2)}{number(3)}
      </div>
      {tooLong && <p role="alert">最后一条请求的到达时间超过七天，请提高速率或减少请求数。</p>}
      <div className="wk-form-footer"><span>可用样本数由服务器核验</span>
        <button type="submit" disabled={tooLong} className="wk-primary">生成实验方案<ArrowRight size={16} /></button></div>
    </form>}
  </>;
}

type Bin = { start: number; requests: number; tokens: number };
export function analyzeTraffic(text: string) {
  const bins = new Map<number, Bin>();
  const lines = text.trim().split(/\r?\n/);
  for (const line of lines) {
    const row = JSON.parse(line);
    if (!row || Object.keys(row).length !== 2 || ![row.arrival_ms, row.input_tokens].every(n => Number.isSafeInteger(n) && n >= 0))
      throw Error("fields");
    const start = Math.floor(row.arrival_ms / 1000);
    const bin = bins.get(start) ?? { start, requests: 0, tokens: 0 };
    bin.requests++;
    bin.tokens += row.input_tokens;
    if (!Number.isSafeInteger(bin.tokens)) throw Error("overflow");
    bins.set(start, bin);
  }
  const rows = [...bins.values()].sort((a,b) => a.start - b.start);
  const peak = (key: "requests" | "tokens") => rows.reduce((max, row) => row[key] > max[key] ? row : max);
  const requests = peak("requests"), tokens = peak("tokens");
  const shared = rows.find(r => r.requests === requests.requests && r.tokens === tokens.tokens);
  const tied = rows.some(r => (r !== requests && r.requests === requests.requests) || (r !== tokens && r.tokens === tokens.tokens));
  return { count: lines.length, windows: rows.length, requests, tokens, overlap: !!shared, shared, tied };
}

export function Traffic() {
  const [result, show] = useState<ReturnType<typeof analyzeTraffic>>();
  const [error, warn] = useState("");
  const [label, setLabel] = useState("");
  const revision = useRef(0);
  async function open(file: File) {
    const id = ++revision.current;
    show(undefined);
    warn("");
    if (!file.size) return warn("文件为空，请选择其他文件。");
    if (file.size > 8388608) return warn("文件超过 8 MiB，请截取较短的时间范围。");
    try {
      const text = await file.text();
      if (revision.current !== id) return;
      show(analyzeTraffic(text));
      setLabel("本地流量");
    } catch {
      if (revision.current === id) warn("每行须为一个 JSON 对象，仅包含 arrival_ms 和 input_tokens 两个非负整数。");
    }
  }
  return <>
    <div className="wk-title"><h1>分析流量</h1></div>
    <div className="wk-box wk-upload">
      <FileText size={28} />
      <h2>匿名请求记录</h2>
      <p>JSONL · 最大 8 MiB · 仅在本机处理</p>
      <code>{'{"arrival_ms":1200,"input_tokens":512}'}</code>
      <div className="wk-actions">
        <label className="wk-primary"><Upload size={16} />选择流量文件
          <input type="file" accept=".jsonl,.ndjson,.txt" onChange={e => {
            const file = e.target.files?.[0];
            if (file) void open(file);
            e.target.value = "";
          }} />
        </label>
        <button className="wk-secondary" onClick={() => {
          ++revision.current;
          warn(""); setLabel("示例流量");
          show(analyzeTraffic([64,128,64,4096].map((input_tokens,i) =>
            JSON.stringify({ arrival_ms: [0,100,300,1200][i], input_tokens })).join("\n")));
        }}>查看示例</button>
      </div>
    </div>
    {error && <p role="alert" className="wk-error">{error}</p>}
    <div aria-live="polite">{result && <>
      <div className="wk-heading"><h2>{label}</h2><span>共 {result.windows.toLocaleString()} 秒有请求</span></div>
      <dl className="wk-stats">
        <div><dt>请求总量</dt><dd>{result.count.toLocaleString()} 条</dd></div>
        <div><dt>每秒请求峰值</dt><dd>{result.requests.requests.toLocaleString()} 条</dd></div>
        <div><dt>每秒输入峰值</dt><dd>{result.tokens.tokens.toLocaleString()} token</dd></div>
      </dl>
      <div className="wk-box">
        <h3>{result.overlap ? "请求数和输入量在同一秒达到峰值" : "请求数和输入量的峰值错开"}</h3>
        {(result.shared ? [result.shared] : [result.requests, result.tokens]).map(r => <p key={r.start}>{r.start}–{r.start + 1} 秒　{r.requests.toLocaleString()} 条请求，输入 {r.tokens.toLocaleString()} token</p>)}
        {result.tied && <p>{result.shared ? "显示两个峰值首次重合的时间。" : "并列时显示各自首次达到峰值的时间。"}</p>}
        <Link className="wk-link" to={path("instances")}>选择实验负载<ArrowRight size={15} /></Link>
      </div>
    </>}</div>
  </>;
}
