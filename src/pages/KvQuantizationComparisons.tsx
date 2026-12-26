import { useRef } from "react";
import TopicCardLink, { TopicReadingLink } from "./TopicCardLink";
import KvShareLink from "./KvShareLink";
import { a3Case, a3Comparison, experimentAlternatives, experimentCount, experimentQuery, experimentSearch, guideLink, loads, platformCount, platformFilters, platformMatches, platforms, qfaComparison, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import { qfaCase } from "./kv-qfa";
import { vectorLoadCase } from "./kv-vector-loads";
import { vectorReadingId } from "./KvAttentionReplay";
import { Link, useLocation } from "react-router-dom";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { analysisLink, kvquantPdf } from "./kv-quantization-data";
import { h100Anchor, h100Metrics, platformCases, quantizationMethods, type H100Run } from "./kv-quantization-comparisons";
import { bitWidths, formatPpl, qualityRows, qualityTable, type Bits } from "./kv-quality";
import KvQualityPair from "./KvQualityPair";
import "./kv-quantization-comparisons.css";

type ComparisonProps = { selection: GuideSelection; change: ChangeSelection };

// Keep every published table in the reader snapshot, even when another width is selected.
function QualityTable({ bits, selected }: { bits: Bits; selected: boolean }) {
  return <table hidden={!selected} aria-label={`${bits} 位方法与 FP16 的容量和困惑度对照`} aria-describedby="kv-quality-scope">
    <thead><tr><th scope="col">表示方法</th><th scope="col">128K 缓存估算</th><th scope="col">困惑度</th></tr></thead>
    <tbody>{qualityTable(bits).map(({ method, size, ppl }) => <tr key={method}>
      <th scope="row">{method}</th>
      <td data-label="128K 缓存估算"><div className="kv-quality-size">
        <span className="kv-size-track" aria-hidden="true"><i style={{ width: `${size / 64 * 100}%` }} /></span>
        <span>{size.toFixed(1)} GB</span>
      </div></td>
      <td data-label="困惑度">{formatPpl(ppl)}</td>
    </tr>)}</tbody>
  </table>;
}

function QualityComparison({ selection, change }: ComparisonProps) {
  const { bits } = selection;
  const { quant, sparse } = qualityRows(bits);
  return <figure className="kv-quant-figure kv-quality" id="kv-quality" tabIndex={-1}>
    <figcaption>同一模型、相同位宽，保留的信息一样多吗？</figcaption>
    <p>用 LLaMA-7B 比较几种存法。困惑度（PPL）越低，模型越能预测这份语料里的下一个 token。切换位宽，看看额外保留 1% 的异常值会怎样。</p>
    <div className="kv-size-presets" role="group" aria-label="对比位宽">
      {bitWidths.map(value => <button type="button" key={value}
        aria-pressed={bits === value} onClick={() => change({ bits: value }, "kv-quality")}>{value} 位</button>)}
    </div>
    <p id="kv-quality-scope"><strong>128K 只用于估算缓存容量。</strong>困惑度来自 WikiText-2 的独立评测，不能据此判断 128K 问答质量。</p>
    {bitWidths.map(value => <QualityTable key={value} bits={value} selected={value === bits} />)}
    <p role="status">同为 {bits} 位，单独保存 1% 异常值后，KVQuant 的缓存估算多了 {(sparse.size - quant.size).toFixed(1)} GB，困惑度从 {quant.ppl.toFixed(2)} 降至 {sparse.ppl.toFixed(2)}。</p>
    <KvQualityPair selection={selection} change={change} />
    <details className="kv-attention-details">
      <summary>为什么相同位宽会有不同结果？</summary>
      <p>均匀整数的刻度等距，NormalFloat 在不同区间分配不同密度的刻度。KVQuant 还用校准样本选择刻度，并调整 K 的分组和旋转位置。多项设计一起变化，表中差距无法只归因于某一项。</p>
      <p>ATOM 和 FlexGen 在组内用等距刻度。2 位和 3 位结果来自 KVQuant 作者对这两种方法的扩展。表 1 注释和第 4.1 节对两者的分组大小记载不一致，表中按原论文的行名列出结果。</p>
      <p>论文用 16 条长度为 2K 的训练样本校准 KVQuant。容量估算忽略了模型原生长度上限。要判断服务速度，还需在目标硬件上测量吞吐和延迟。</p>
    </details>
    <div className="kv-quant-links">
      <a href={kvquantPdf + "#page=7"} target="_blank" rel="noreferrer">核对 KVQuant 表 1 和 §4.1</a>
      <Link to={analysisLink("quantization-granularity")}>看 K 和 V 的分组示意</Link>
      <Link to={analysisLink("model-quality")}>长文问答还能答对吗？</Link>
      <KvShareLink to={guideLink({ bits }, "kv-quality")} label="复制位宽对比链接" />
    </div>
  </figure>;
}

export function KvMethodComparison(props: ComparisonProps) {
  return <section aria-labelledby="kv-methods">
    <h2 id="kv-methods" tabIndex={-1}>同一篇长文，哪种量化方法值得先试？</h2>
    <p>先查后端能读哪种格式，再看有没有校准样本、能否接受额外的计算。下面五种方法各有适用条件，比较速度还需固定模型和负载。</p>
    <table className="kv-methods" aria-label="五种 KV 量化方案的表示、适用条件和代价">
      <thead><tr><th scope="col">方法</th><th scope="col">K 和 V 怎么存</th><th scope="col">什么时候试</th><th scope="col">要付出什么代价</th></tr></thead>
      <tbody>{quantizationMethods.map(row => <tr key={row.name}>
        <th scope="row">
          <TopicCardLink to={analysisLink(row.problem, row.card)}>{row.name} <ArrowUpRight size={15} aria-hidden="true" /></TopicCardLink>
          <span>{row.scope}</span>
        </th>
        <td>{row.storage}</td>
        <td><span className="kv-mobile-label">适用</span>{row.use}</td>
        <td><span className="kv-mobile-label">代价</span>{row.cost}</td>
      </tr>)}</tbody>
    </table>
    <QualityComparison {...props} />
  </section>;
}

export function experimentRecovery(keyword: string) {
  const options = experimentAlternatives(keyword);
  if (!options.length) return null;
  return <nav className="kv-query-alternatives" aria-label="放宽一项条件后检索实验" data-selection-ignore="true">
    {options.map(({ removed, to, query, count }) => <TopicReadingLink key={to} to={to}>
      <span>去掉「{removed}」</span><strong>{query} · {count} 项实验</strong>
    </TopicReadingLink>)}
  </nav>;
}

export function experimentScope(keyword: string, onlyExperiments: boolean) {
  const filters = platformFilters(keyword);
  return <div className="kv-scope-note" data-selection-ignore="true">
    实验检索共 {experimentCount} 个入口，含导引的 {platformCount} 组平台对照和质量、计时等记录。
    {filters && <TopicReadingLink to={guideLink(filters, "kv-platforms")}>
      {keyword.trim() ? "用相同条件看导引" : "查看导引的平台对照"}
    </TopicReadingLink>}
    {onlyExperiments && !keyword.trim() && <nav className="kv-query-examples" aria-label="常用实验条件">
      {["H100 并发 8", "910B2 输入 16K", "A3 TTFT", "KVQuant 3 位"].map(query =>
        <TopicReadingLink key={query} to={experimentQuery(query)}>{query}</TopicReadingLink>)}
    </nav>}
  </div>;
}

function H100ServiceTable({ runs, model, id, selected }: {
  runs: readonly H100Run[]; model: string; id: string; selected: string;
}) {
  return <table className="kv-serving-table kv-h100-service">
    <caption>{model} · 首字等待和生成间隔取中位数</caption>
    <thead><tr><th scope="col">指标</th>
      {runs.map(run => <th key={run.format} scope="col">{run.format}</th>)}
    </tr></thead>
    <tbody>{h100Metrics.map(({ key, name, term, unit, digits }) => {
      const anchor = h100Anchor(id, key);
      return <tr key={key} id={anchor} tabIndex={-1} aria-current={selected === anchor ? "true" : undefined}>
        <th scope="row">{name}{name !== term && "（" + term + "）"} <small>{unit}</small></th>
        {runs.map(run => <td key={run.format} data-label={run.format}>{run[key].toFixed(digits)}</td>)}
      </tr>;
    })}</tbody>
  </table>;
}

export function KvPlatformComparison({ selection, change }: ComparisonProps) {
  const { platform, load, matches, opened } = selection;
  const fragment = useLocation().hash.slice(1);
  function sharedAnchor(id: string) {
    return h100Metrics.some(m => fragment === h100Anchor(id, m.key)) ? fragment : "kv-platforms";
  }
  const platformSelect = useRef<HTMLSelectElement>(null);
  const loadSelect = useRef<HTMLSelectElement>(null);
  function filter(newPlatform: string, newLoad: string) {
    change({ platform: platforms.find(value => value === newPlatform) ?? "",
      load: loads.find(value => value === newLoad) ?? "", opened: [] }, "kv-platforms");
  }

  return <section aria-labelledby="kv-platforms">
    <h2 id="kv-platforms" tabIndex={-1}>换了硬件、输入长度或并发数，结论还成立吗？</h2>
    <p>只写一份摘要，可以先看相邻两个 token 的生成间隔。多人同时请求摘要，还要看整批何时完成、有多少人能按时收到回复。展开一行可看测试条件、适用范围和原始数据。</p>
    <div className="kv-case-list">
      <div className="kv-case-tools" data-selection-ignore="true">
        <label>硬件平台<select ref={platformSelect} value={platform} onChange={event => filter(event.target.value, load)}>
          {["", ...platforms].map(value => <option key={value} value={value}>
            {value || "全部平台"}（{platformMatches(value, load).length} 组）
          </option>)}
        </select></label>
        <label>负载类型<select ref={loadSelect} value={load} onChange={event => filter(platform, event.target.value)}>
          {["", ...loads].map(value => <option key={value} value={value}>
            {value || "全部负载"}（{platformMatches(platform, value).length} 组）
          </option>)}
        </select></label>
        <div className="kv-case-count"><span role="status">共 {matches.length} 组对照</span>
          <button type="button" onClick={() => filter("", "")} disabled={!platform && !load && opened.length === 0}>重置筛选</button>
        </div>
      </div>
      <p className="kv-scope-note">
        导引共 {platformCount} 组平台对照。实验检索还含质量、计时等记录，共 {experimentCount} 个入口。
        <span data-selection-ignore="true"><TopicReadingLink to={experimentSearch(selection)}>
          {platform || load ? "用相同条件检索实验" : "查看全部实验"}
        </TopicReadingLink></span>
      </p>
      {matches.length === 0 && <div className="kv-case-empty" data-selection-ignore="true">
        <p>本页还没有这组条件的公开对照。可保留一个条件继续找。</p>
        <div className="kv-relax">
          <button type="button" onClick={() => { filter(platform, ""); loadSelect.current?.focus(); }}>
            只看{platform}（{platformMatches(platform, "").length} 组）
          </button>
          <button type="button" onClick={() => { filter("", load); platformSelect.current?.focus(); }}>
            只看{load}（{platformMatches("", load).length} 组）
          </button>
        </div>
      </div>}
      {/* Repeated conditions need the same block positions as the unfiltered reader snapshot. */}
      {platformCases.map(item => <details key={item.id} className="kv-case" id={"kv-" + item.id}
        hidden={!matches.includes(item)} open={opened.includes(item.id)}>
        <summary onClick={event => {
          event.preventDefault();
          change({ opened: opened.includes(item.id) ? opened.filter(id => id !== item.id) : [...opened, item.id] }, "kv-platforms");
        }}>
          <span className="kv-case-platform"><strong>{item.platform}</strong> <span>{item.model}</span></span>{" "}
          <span className="kv-case-input"><strong>{item.load}</strong> <span>{item.input} token</span></span>{" "}
          <span className="kv-case-result"><span>{item.metric}</span> {item.result}</span>
          <ChevronDown aria-hidden="true" size={18} />
        </summary>
        <div className="kv-case-body">
          <p><strong>实验条件</strong> {item.conditions}</p>
          {"service" in item && <H100ServiceTable runs={item.service} model={item.model} id={item.id} selected={fragment} />}
          <p><strong>怎样判断</strong> {item.advice}</p>
          <div className="kv-quant-links">
            <a href={item.url} target="_blank" rel="noreferrer">{item.source} <ArrowUpRight size={15} aria-hidden="true" /></a>
            {a3Case(item.id) && <div className="kv-a3-links">
              <span>并排对照</span>
              <TopicReadingLink to={a3Comparison("output", item.id)}>输出吞吐</TopicReadingLink>
              <TopicReadingLink to={a3Comparison("ttft", item.id)}>首字等待</TopicReadingLink>
              <TopicReadingLink to={a3Comparison("tpot", item.id)}>后续 token 耗时</TopicReadingLink>
            </div>}
            {qfaCase(item.id) && <TopicReadingLink to={qfaComparison(item.id)}>并排看四组吞吐与 TPOT</TopicReadingLink>}
            {item.id === vectorLoadCase.id && <TopicReadingLink to={guideLink({ ...selection, path: "tile", step: 1 }, vectorReadingId)}>看一条指令读多少字节</TopicReadingLink>}
            <KvShareLink to={guideLink({ platform, load, opened: [item.id] }, "service" in item ? sharedAnchor(item.id) : "kv-platforms")} label="复制这组实验链接" />
          </div>
        </div>
      </details>)}
    </div>
    <p>每行只比较该实验内的配置。要判断自己的服务能否受益，固定模型、后端、输入和输出长度，只调整并发数。再让模型自然结束，复核实际输出长度、质量和完成时间。</p>
    <div className="kv-quant-links">
      <KvShareLink to={guideLink(selection, "kv-platforms")} label="复制整套演示和筛选" />
      <Link to={analysisLink("serving-benefit")}>看服务指标与答题质量</Link>
      <TopicCardLink to={analysisLink("serving-benefit", "pr-hust-693")}>核对昇腾配置与实测边界</TopicCardLink>
    </div>
  </section>;
}
