import TopicCardLink from "./TopicCardLink";
import { Link } from "react-router-dom";
import { analysisLink } from "./kv-quantization-data";
import { alignChoices, blockChoices, pageBudget, pageSource } from "./kv-page-budget";
import { guideLink, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import KvShareLink from "./KvShareLink";

const kib = (bytes: number) => (bytes / 1024).toLocaleString("zh-CN") + " KiB";
const anchor = "kv-page-budget";

export default function KvPageBudget({ selection, change }: { selection: GuideSelection; change: ChangeSelection }) {
  const { occupancy, block, align } = selection;
  const budget = pageBudget(occupancy, block, align);
  const parts = [
    ["已写 K/V", budget.data], ["页内空槽", budget.vacancies],
    ["缩放系数", budget.metadata], ["对齐填充", budget.padding],
  ] as const;
  return <figure className="kv-quant-figure kv-budget" id={anchor} tabIndex={-1}>
    <figcaption>多写 1 个 token，为什么会多占一整页？</figcaption>
    <p>先装满一页，再多放一个 token。这里单独看一层，设有 8 个 KV 头、每头 128 维。INT8 的 K 和 V 各按位置、按头保存一份 FP32 缩放系数。</p>
    <div className="kv-budget-tools">
      <label className="kv-size-control" data-selection-ignore="true">
        <span>已写入 <strong>{occupancy} 个 token</strong></span>
        <input aria-label="已写入的 token 数" type="range" min={1} max={256} value={occupancy}
          onChange={e => change({ occupancy: Number(e.target.value) }, anchor)} />
      </label>
      <label>每页槽位<select value={block} onChange={e => change({ block: Number(e.target.value) }, anchor)}>
        {blockChoices.map(n => <option key={n} value={n}>{n}</option>)}
      </select></label>
      <label>每页对齐<select value={align} onChange={e => change({ align: Number(e.target.value) }, anchor)}>
        {alignChoices.map(n => <option key={n} value={n}>{n ? n + " KiB" : "不额外对齐"}</option>)}
      </select></label>
    </div>
    <div className="kv-size-presets" role="group" aria-label="观察第一页边界">
      {[block - 1, block, block + 1].map((n, i) =>
        <button key={n} type="button" aria-pressed={occupancy === n} onClick={() => change({ occupancy: n }, anchor)}>
          {n} · {["差一个", "刚好满", "多一个"][i]}
        </button>)}
    </div>
    <div className="kv-budget-pages" aria-hidden="true" data-selection-ignore="true">
      {Array.from({ length: Math.max(2, budget.pages) }, (_, i) => {
        const used = Math.max(0, Math.min(block, occupancy - i * block));
        return <div key={i} data-empty={!used}>
          <i style={{width: used * 100 / block + "%"}} />
          <span>{used ? used + "/" + block : "尚未分配"}</span>
        </div>;
      })}
    </div>
    <div className="kv-budget-summary" role="status">
      <span>已分配 <strong>{budget.pages} 页</strong>，还空 {budget.empty} 个槽位</span>
      <span>BF16 <strong>{kib(budget.bf16)}</strong></span>
      <span>INT8 <strong>{kib(budget.int8)}</strong></span>
    </div>
    <div className="kv-budget-stack" aria-hidden="true">
      {parts.map(([label, bytes]) => <i key={label} style={{width: (100 * bytes / budget.int8) + "%"}} />)}
    </div>
    <dl className="kv-budget-key" aria-label="INT8 分项用量" data-selection-ignore="true">
      {parts.map(([label, bytes]) => <div key={label}><dt>{label}</dt><dd>{kib(bytes)}</dd></div>)}
    </dl>
    <details className="kv-attention-details">
      <summary>这些字节是怎样算的？</summary>
      <p>每个槽位有 2 × 8 × 128 个数。BF16 每个数占 2 字节，INT8 占 1 字节。INT8 的每个槽位另留 2 × 8 × 4 = 64 字节给系数，空槽的系数也算在内。每页把数据和系数相加，再按所选粒度向上取整。1 KiB 等于 1,024 字节。</p>
      <p data-selection-ignore="true">按当前设置，第 {budget.nextPage} 个 token 要再分一页。</p>
      <p>按需整页分配时，每页若有 128 个槽位，写入第 129 个 token 就需要第二页。对齐是教学假设。未计预分配、共享前缀、模型权重和临时区，不能据此推断整卡显存或请求速度。</p>
    </details>
    <div className="kv-quant-links">
      <a href={pageSource} target="_blank" rel="noreferrer">核对页大小公式</a>
      <TopicCardLink to={analysisLink("paged-layout", "pr-vllm-48411")}>搬运缓存时少算系数会怎样？</TopicCardLink>
      <Link to={analysisLink("budget-tradeoff") + "#kv-budget-16"}>固定预算，少存几段还是少用几位？</Link>
      <KvShareLink to={guideLink(selection, anchor)} label="复制分页算例" />
    </div>
  </figure>;
}

export function PageBoundaryTable() {
  return <details className="kv-window-example">
    <summary>展开算例 · 第 129 个 token 要多用多少显存？</summary>
    <p>单层、8 个 KV 头、每头 128 维，按需分配，每页有 128 个槽位。BF16 一页为 512 KiB。INT8 每页数据占 256 KiB，另有 K、V 各 4 KiB 的逐位置、逐头 FP32 系数。此处不额外对齐。</p>
    <table className="kv-serving-table kv-result-table kv-page-boundary">
      <caption>点 token 数可调整页大小和对齐。分配整页时，未写入的槽位也占空间。</caption>
      <thead><tr><th scope="col">已写 token</th><th scope="col">空槽</th><th scope="col">BF16</th><th scope="col">INT8</th></tr></thead>
      <tbody>{[127, 128, 129].map(occupancy => {
        const b = pageBudget(occupancy, 128, 0);
        return <tr key={occupancy}>
          <th scope="row"><Link to={guideLink({ occupancy }, anchor)}>{occupancy}</Link></th>
          <td>{b.empty}</td><td>{kib(b.bf16)}</td><td>{kib(b.int8)}</td>
        </tr>;
      })}</tbody>
    </table>
    <p>多写一个 token，INT8 就要再分一页。这里的逐行系数只是一种布局。<TopicCardLink to={analysisLink("paged-layout", "pr-vllm-48411")}>逐层卸载</TopicCardLink> 要把系数一起搬走，<TopicCardLink to={analysisLink("paged-layout", "pr-ascend-24792")}>昇腾 C8_MXFP 回收</TopicCardLink> 则需要恢复预先确定的 V 系数。</p>
  </details>;
}
