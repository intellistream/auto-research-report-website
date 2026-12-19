import { Link, useLocation } from "react-router-dom";
import { baselineRun, batchAnchor, batchCases, batchNumber, int8Run, type BatchCase } from "./kv-batch";
import { analysisLink, kvAscendBenchmark } from "./kv-quantization-data";
import KvShareLink from "./KvShareLink";

const link = (id: BatchCase) => analysisLink("serving-benefit") + "#" + batchAnchor(id);

export default function KvBatchDuration() {
  const { hash, state } = useLocation();
  const current = batchCases.find(row => hash === "#" + batchAnchor(row.id)) ?? batchCases[0];
  return <figure className="kv-duration" id={batchAnchor(current.id)} tabIndex={-1}>
    <figcaption>这 200 题，INT8 要少写多少才能追平？</figcaption>
    <p>双卡 910B2 · MMLU-Pro。默认 KV 生成 {batchNumber(baselineRun.tokens, 0)} 个 token，用时 {batchNumber(baselineRun.seconds)} 秒。下方只改变 INT8 的输出量。</p>
    <nav className="kv-batch-switch" aria-label="选择整批输出量">
      {batchCases.map(row => <Link key={row.id} replace state={state} to={link(row.id)}
        aria-current={current === row ? "true" : undefined}>{row.name}</Link>)}
    </nav>
    {batchCases.map(row => {
      const difference = row.seconds - baselineRun.seconds;
      const scale = 50 / 16;
      const position = 50 + difference * scale;
      const observed = row.id === "observed";
      return <div key={row.id} hidden={current !== row} className="kv-duration-case" data-case={row.id}>
        <p><strong>{observed ? "原始实测 · 每种配置单轮" : "固定速率推算 · 未实测"}</strong></p>
        <div className="kv-duration-math">
          <span>{row.id === "balance" ? "约 " : ""}{batchNumber(row.tokens, 0)} token</span>
          <span>÷ {batchNumber(int8Run.rate)} token/s</span>
          <strong>≈ {batchNumber(row.seconds)} 秒</strong>
        </div>
        <div className="kv-duration-plot" aria-hidden="true">
          <div><i style={{ left: Math.min(50, position) + "%", width: Math.abs(position - 50) + "%" }} />
            <b style={{ left: position + "%" }} /></div>
          <span>早 16 秒</span><span>持平</span><span>晚 16 秒</span>
        </div>
        <p><strong>{difference === 0 ? "两组耗时接近" :
          "比默认 KV " + (difference > 0 ? "晚 " : "早 ") + batchNumber(Math.abs(difference)) + " 秒"}</strong>　{row.note}</p>
      </div>;
    })}
    <p className="kv-duration-source">按未舍入的原数复算，图中数字已取近似值。
      <a href={kvAscendBenchmark.quickTest + "#L15-L28"} target="_blank" rel="noreferrer">核对这批题的输出量和计时</a>
    </p>
    <KvShareLink to={link(current.id)} label="复制整批耗时对照" />
  </figure>;
}
