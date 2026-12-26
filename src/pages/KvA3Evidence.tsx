import TopicCardLink from "./TopicCardLink";
import { Link, useLocation } from "react-router-dom";
import { a3Conditions, a3Rows, a3Url } from "./kv-a3";
import { a3Case, a3Comparison } from "./kv-experiments";
import { analysisLink } from "./kv-quantization-data";
import KvShareLink from "./KvShareLink";

const views = [
  { id: "output", label: "每秒输出多少？", unit: "token/s", digits: 2,
    take: "同为 128K 输入，只看生成稳态时输出吞吐提高了 72.0%，包含读入、共享 90% 前缀的端到端测试中提高了 3.9%。两组负载不同，差值无法代表读入阶段的损失。" },
  { id: "ttft", label: "首字等多久？", unit: "秒", digits: 3,
    take: "看两条端到端记录。16K 这组的平均首字等待从 1.972 秒变为 2.100 秒，C8 三轮都超过 2 秒目标。请求到达率也提高了。" },
  { id: "tpot", label: "后续每个词元呢？", unit: "ms", digits: 2,
    take: "128K 的生成稳态可以每秒处理更多输出，但平均生成一个后续 token 反而多花 0.77 ms。客户端在途数从 128 增至 164。" },
] as const;
export default function KvA3Evidence() {
  const { hash, search, state } = useLocation();
  const selected = a3Case(new URLSearchParams(search).get("case"));
  const link = (id: typeof views[number]["id"]) => a3Comparison(id, selected?.id);
  const current = views.find(v => hash === "#kv-a3-" + v.id) ?? views[0];
  return <div className="kv-a3 kv-metric-comparison" id={"kv-a3-" + current.id} tabIndex={-1}>
    <h4>昇腾 A3 的吞吐提高了，首字和后续生成也会更快吗？</h4>
    <p>{a3Conditions}每条请求输出 1K。下表每行单独对照，客户端在途数包含排队的请求。</p>
    <nav className="kv-a3-switch" aria-label="切换昇腾 A3 服务指标">
      {views.map(v => <Link key={v.id} replace state={state} aria-current={v === current ? "true" : undefined} to={link(v.id)}>{v.label}</Link>)}
    </nav>
    {views.map(v => <table className="kv-serving-table" hidden={current !== v} key={v.id}>
      <caption>{v.label} {v.id === "output" ? "合计输出速率" : v.id === "ttft" ? "平均首 token 延迟（TTFT）" : "平均后续 token 耗时（TPOT）"}，单位为 {v.unit}，在途数的箭头从历史基线指向 C8。</caption>
      <thead><tr><th scope="col">输入与范围</th><th scope="col">在途请求</th><th scope="col">历史基线</th><th scope="col">C8 均值</th></tr></thead>
      <tbody>{a3Rows.map(row => <tr key={row.id} data-case={row.id} aria-current={current === v && selected === row ? "true" : undefined}>
        <th scope="row">{row.length} · {row.stage}<small>{row.prefix}</small></th>
        <td data-label="在途请求">{row.inFlight.join(" → ")}</td>
        {row[v.id].map((value, i) => <td key={i} data-label={i === 0 ? "历史基线" : "C8 均值"}>{value.toLocaleString("en", {minimumFractionDigits: v.digits, maximumFractionDigits: v.digits})}</td>)}
      </tr>)}</tbody>
    </table>)}
    <p className="kv-problem-example" role="status">{current.take}</p>
    <details className="kv-attention-details">
      <summary>并发上限、实际在途数和请求到达率有什么区别？</summary>
      <p>并发上限限制最多可以同时发出多少个请求。实际在途数还受发送速度和请求耗时影响。表中在途数包含排队，所以不能当作设备同时执行的请求数。</p>
      <ul>{a3Rows.map(row => <li key={row.id}>
        <strong>{row.length} · {row.stage}</strong>　并发上限 {row.limit.join(" → ")}，请求到达率（请求/秒）{row.rate}。
      </li>)}</ul>
      <p>以 128K 生成稳态为例，C8 客户端有 164 个在途请求，四个生成引擎平均共运行 121.69 个。比较历史基线与 C8 时还应核对块大小、调度和前缀复用条件。</p>
    </details>
    <p>要测量单独切换 KV 精度的作用，还要固定并发、到达率、输入、输出和前缀复用条件。</p>
    <div className="kv-quant-links">
      <TopicCardLink to={analysisLink("serving-benefit", "pr-ascend-25441")}>看 A2/A3 的实现和限制</TopicCardLink>
      <a href={a3Url} target="_blank" rel="noreferrer">核对 A3 原始表格</a>
      <KvShareLink to={link(current.id)} label="复制这项 A3 对照" />
    </div>
  </div>;
}
