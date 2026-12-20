import TopicCardLink from "./TopicCardLink";
import { Link, useLocation } from "react-router-dom";
import { budgetResults, hybridTable, pruningTable } from "./kv-budget-research";
import { analysisLink, kvTopicPath } from "./kv-quantization-data";
import KvShareLink from "./KvShareLink";

const problem = "budget-tradeoff";
const link = (id: string) => analysisLink(problem) + "#kv-budget-" + id;
const choices = [
  { bits: 16, keep: [1, 8] },
  { bits: 8, keep: [1, 3, 5, 8] },
  { bits: 4, keep: [1, 2, 3, 4, 5, 6, 7, 8] },
];
const passages = ["初稿", "条款", "金额", "附件", "修订", "签署", "说明", "落款"];

// A scalar ranking exercise with a fixed range; no model or real dates are encoded.
export function contractExample(bits: number) {
  const choice = choices.find(c => c.bits === bits) ?? choices[0];
  const levels = 2 ** (choice.bits - 1) - 1;
  const decode = (value: number) => Math.round(value * levels) / levels;
  const original = decode(0.45);
  const revision = choice.keep.includes(5) ? decode(0.49) : null;
  return { ...choice, original, revision };
}

export default function KvBudgetTradeoff() {
  const { hash } = useLocation();
  const active = choices.find(c => hash === "#kv-budget-" + c.bits);
  const { bits, keep, original, revision } = contractExample(active?.bits ?? 16);
  const current = link(String(bits));
  return <section className="kv-problem-inset kv-tradeoff" aria-labelledby="kv-contract">
    <div id={"kv-budget-" + bits} tabIndex={-1} className="kv-contract-demo">
      <h3 id="kv-contract">同样写错日期，错在没存，还是没分清？</h3>
      <p>合同第 1 段写着 6 月 1 日，第 5 段把交付日改成 6 月 8 日。假设只有 <strong>8 字节</strong>保存每段的一个 K 和一个 V。换一档位宽，先找修订段，再看能否把它和初稿分开。</p>
      <nav className="kv-a3-switch" aria-label="相同预算下选择保留方案">
        {choices.map(choice => <Link key={choice.bits} to={link(String(choice.bits))} replace
          aria-current={choice.bits === bits ? "true" : undefined}>{choice.bits} 位 · 留 {choice.keep.length} 段</Link>)}
      </nav>
      <ol className="kv-passages" aria-label="合同各段的保留情况">
        {passages.map((title, i) => <li key={title} data-retained={keep.includes(i + 1)}>
          <strong>{i + 1} {title}</strong><span>{keep.includes(i + 1) ? "保留" : "丢弃"}</span>
        </li>)}
      </ol>
      <div className="kv-problem-example" role="status">
        <p><strong>{keep.length} 段 × 2 个数 × {bits} 位 = 64 位</strong>。初稿匹配分 {original.toFixed(3)}，{revision === null ? "修订段已丢弃" : "修订段匹配分 " + revision.toFixed(3)}。</p>
        <p>{revision === null
          ? "没存下来。只看缓存，找不到 6 月 8 日这条证据。"
          : revision === original
            ? "两段都在，却分不出高低。如果同分时取前一段，就会误选 6 月 1 日。"
            : "这一档保留了修订段，它的分数也更高。按最高分选择，可以找回 6 月 8 日。"}</p>
      </div>
      <details className="kv-attention-details">
        <summary>这个教学例子怎么算？</summary>
        <p>手工指定各档保留的段落。只比较两个日期，假设查询是 1，初稿和修订段的 K 分别为 0.45、0.49。对称整数均匀覆盖 −1 至 1，用 b 位时，正半轴分为 2<sup>b−1</sup> − 1 格。4 位时一格是 1/7，两个数都舍入为 3/7。</p>
        <p>这里用最高分选段，同分取靠前的段。真实注意力会对 V 加权求和。V 在这里仅占用预算，未模拟日期的编码和生成。预算也未含系数、索引或分页开销。下表才是论文实验。</p>
      </details>
      <KvShareLink to={current} label="复制这档保留方案" />
    </div>
    <h4 id="kv-budget-table" tabIndex={-1}>同样的名义预算，哪一档分数更高？</h4>
    <table className="kv-serving-table kv-tradeoff-table">
      <caption>Llama-3-8B-Instruct · PyramidKV · 每行的位置数乘位宽均为 8,192。两列各自比较，得分越高越好。</caption>
      <thead><tr><th scope="col">保留位置数 × 位宽</th><th scope="col">RULER 8K 检索</th><th scope="col">LongBench 代码补全</th></tr></thead>
      <tbody>{budgetResults.map(row => <tr key={row.bits}>
        <th scope="row">{row.tokens.toLocaleString("en")} × {row.bits} 位</th>
        <td>{row.ruler === Math.max(...budgetResults.map(r => r.ruler)) ? <strong>{row.ruler.toFixed(1)}</strong> : row.ruler.toFixed(1)}</td>
        <td>{row.code === Math.max(...budgetResults.map(r => r.code)) ? <strong>{row.code.toFixed(1)}</strong> : row.code.toFixed(1)}</td>
      </tr>)}</tbody>
    </table>
    <p>检索在保留 2,048 个位置时最高。代码补全在 1,024 个位置时高出 0.4 分，差距很小。这组论文结果不能说明所有任务都适合某一档，也没有证明三种配置在引擎里占用相同字节。</p>
    <div className="kv-quant-links">
      <a href={pruningTable} target="_blank" rel="noreferrer">核对论文表 2</a>
      <TopicCardLink to={analysisLink(problem, "paper-more-tokens")}>读实验条件</TopicCardLink>
      <KvShareLink to={link("table")} label="复制任务对照" />
    </div>
    <h4 id="kv-budget-joint" tabIndex={-1}>让不同段用不同位宽，能同时保住质量和速度吗？</h4>
    <p>HqeKV 允许丢弃部分块，把省下的位数留给其他块。在 Qwen3-8B 的 LongBench 测试中，KIVI-2 和 HqeKV-2 均分为 50.36 和 51.37，FP16 为 51.24。这里的 2 指目标平均位宽。</p>
    <p>同文的首 token 延迟改用 Llama-3.1-8B，WikiText-2 输入 161、生成 338 个 token。两种压缩方案依次为 9.35 秒、10.64 秒。模型与任务换了，无法据此推算上面那批长文的等待时间。<a href={hybridTable} target="_blank" rel="noreferrer">核对表 4 与表 5</a></p>
    <div className="kv-quant-links">
      <TopicCardLink to={analysisLink(problem, "paper-hqekv")}>查看 HqeKV 的联合分配</TopicCardLink>
      <Link to={kvTopicPath + "?used=129#kv-page-budget"}>把页内空槽和系数算回来</Link>
      <TopicCardLink to={analysisLink(problem, "paper-kv-pareto")}>除了 KV 缓存，显存还要留给谁？</TopicCardLink>
    </div>
    <p><strong>沿着一段历史继续看。</strong> <Link to="/topics/sparse-kv">稀疏 KV</Link> 选择本次读哪些位置，暂时跳过的内容可能还在。<Link to="/topics/kv-eviction">KV 驱逐</Link> 决定腾出哪些缓存空间。<Link to="/topics/kv-reuse">KV 复用</Link> 还要判断下一个请求能否沿用已保存的结果。</p>
  </section>;
}
