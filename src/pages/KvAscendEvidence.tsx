import { useLocation } from "react-router-dom";
import TopicCardLink, { TopicReadingLink } from "./TopicCardLink";
import KvShareLink from "./KvShareLink";
import { analysisLink } from "./kv-quantization-data";
import { a3Comparison, qfaComparison } from "./kv-experiments";
import { baselineRun, int8Run, batchAnchor } from "./kv-batch";
import { qfaBlocks, qfaBoundary, qfaCache, qfaCase, qfaConditions, qfaRelease, qfaRows, qfaUrl } from "./kv-qfa";

const service = analysisLink("serving-benefit");

export function KvAscendDiagnosis() {
  return <section className="kv-diagnosis" id="kv-ascend-diagnosis" tabIndex={-1} aria-labelledby="kv-diagnosis-title">
    <h4 id="kv-diagnosis-title">换到昇腾没有提速，先查哪项数据？</h4>
    <p>先确认实际启用的缓存格式和注意力算子，再按希望改善的指标选一组对照。</p>
    <dl>
      <div>
        <dt>910B2 · 整批更慢</dt>
        <dd>
          <p>双卡跑同一批 MMLU-Pro 题，动态 INT8 单轮的输出速率提高 2.18%，实际输出量却增加 2.42%，整批晚了约 {(int8Run.seconds - baselineRun.seconds).toFixed(2)} 秒。下一轮固定每题输出长度和并发再测。等量推算只能给出假设下的耗时。</p>
          <div className="kv-quant-links">
            <TopicReadingLink to={service + "#" + batchAnchor("observed")}>核对输出量和总耗时</TopicReadingLink>
            <TopicCardLink to={analysisLink("serving-benefit", "pr-hust-693")}>核对 910B2 配置</TopicCardLink>
          </div>
        </dd>
      </div>
      <div>
        <dt>A3 · 首字更慢</dt>
        <dd>
          <p>输入 16K、输出 1K 的端到端对照中，C8 输出吞吐增加 23.1%，平均首字等待从 1.972 秒增至 2.100 秒。请求到达率也提高了。先固定请求到达时间和前缀复用，再统计 2 秒内收到首字的比例。均值无法给出这个比例或 P99。</p>
          <div className="kv-quant-links">
            <TopicReadingLink to={a3Comparison("ttft", "a3-e2e-16k")}>对照 16K 首字等待</TopicReadingLink>
          </div>
        </dd>
      </div>
      <div>
        <dt>A3 · 能装更多，生成却更慢</dt>
        <dd>
          <p>分组查询注意力（GQA）的 INT8 缓存能容纳近两倍的块。64K 输入、并发 2 时，每个后续 token 反而多用 3.0% 的时间。先固定并发，再单独改变共享前缀的比例。</p>
          <div className="kv-quant-links">
            <TopicReadingLink to={qfaComparison("qfa-64k-c2")}>比较两组 64K 负载</TopicReadingLink>
          </div>
        </dd>
      </div>
    </dl>
  </section>;
}

export function KvQfaComparison() {
  const { hash, search } = useLocation();
  const selected = hash === "#kv-qfa" ? qfaCase(new URLSearchParams(search).get("case")) : undefined;
  return <section id="kv-qfa" className="kv-metric-comparison" tabIndex={-1} aria-labelledby="kv-qfa-title">
    <h4 id="kv-qfa-title">缓存块接近翻倍，每个 token 也会更快吗？</h4>
    <p>{qfaConditions}{qfaBlocks}</p>
    <table className="kv-serving-table">
      <caption>每条输出 1K。每行比较相同负载下 INT8 相对 BF16 的变化。输出吞吐越高越好，后续每个 token 的平均耗时（TPOT）越低越好。</caption>
      <thead><tr><th scope="col">输入与前缀缓存</th><th scope="col">并发</th><th scope="col">输出吞吐</th><th scope="col">TPOT</th></tr></thead>
      <tbody>{qfaRows.map(row => <tr key={row.id} data-case={row.id} aria-current={selected === row ? "true" : undefined}>
        <th scope="row">{row.input}<small>前缀缓存 {row.prefix}</small></th>
        <td data-label="并发">{row.concurrency}</td>
        <td data-label="输出吞吐">{row.throughput}</td>
        <td data-label="TPOT" data-slower={row.tpot.startsWith("+") || undefined}>
          {row.tpot}{row.tpot !== "持平" && <span className="kv-tpot-direction">{row.tpot.startsWith("+") ? "变慢" : "变快"}</span>}
        </td>
      </tr>)}</tbody>
    </table>
    <p><strong>看中间两行。</strong>系统每秒生成的 token 都更多，但单条请求的后续生成在并发 2 时变慢，在并发 7 时变快。{qfaBoundary}</p>
    <div className="kv-quant-links">
      <TopicCardLink to={analysisLink("serving-benefit", qfaCache.id)}>核对 GQA 的量化与算子条件</TopicCardLink>
      <a href={qfaUrl} target="_blank" rel="noreferrer">#21570 原始表格</a>
      <a href={qfaRelease} target="_blank" rel="noreferrer">核对输出吞吐口径</a>
      <KvShareLink to={qfaComparison(selected?.id)} label="复制这组 GQA 对照" />
    </div>
  </section>;
}
