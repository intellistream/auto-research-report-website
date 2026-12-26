import TopicCardLink from "./TopicCardLink";
import { Link } from "react-router-dom";
import { guideLink, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import { analysisLink } from "./kv-quantization-data";
import KvShareLink from "./KvShareLink";

const codes = [0, 1, 2, 3, 4, 5, 6, 7];

type Props = { selection: GuideSelection; change: ChangeSelection };

export function roundingExample(largest: number, split: boolean, fixed = false) {
  const values = [0.2, 0.3, 0.5, largest];
  return values.map((value, index) => {
    const maximum = fixed ? 0.7 : split && index < 2 ? values[1] : largest;
    const step = maximum / 7;
    // The slider uses tenths. Form the ratio in integers so exact ties round up.
    const code = Math.min(7, Math.round((value * 10 * 7) / (maximum * 10)));
    const restored = code * step;
    return { value, step, code, restored, error: Math.abs(restored - value) };
  });
}

export default function KvQuantizationExample({ selection, change }: Props) {
  const { largest, split } = selection;
  const rows = roundingExample(largest, split);
  const target = rows[1];

  return <figure className="kv-quant-figure kv-rounding">
    <figcaption>旁边的大数会怎样影响 0.3？</figcaption>
    <p>这是一个简化的 4 位对称整数量化示例。编号从 −7 到 7，图中只用非负值。拖动滑块改变第四个数，或者切换分组，看看 0.3 最接近哪个刻度。</p>
    {/* Only the fixed explanation is part of the published reader. Share changing numbers via the demo URL. */}
    <div className="kv-rounding-controls" data-selection-ignore="true">
      <label className="kv-size-control">
        <span>第四个数 <strong>{largest.toFixed(1)}</strong></span>
        <input type="range" min="0.5" max="8" step="0.1" value={largest} aria-label="第四个数"
          onChange={event => change({ largest: Number(event.target.value) }, "kv-quantize-value")} />
      </label>
      <div className="kv-size-presets" role="group" aria-label="共享刻度的范围">
        <button type="button" aria-pressed={!split} onClick={() => change({ split: false }, "kv-quantize-value")}>四个数一组</button>
        <button type="button" aria-pressed={split} onClick={() => change({ split: true }, "kv-quantize-value")}>每两个数一组</button>
      </div>
    </div>
    <div className="kv-quant-reading">
      <div className="kv-ruler-panel">
        <strong>0.3 所在组的刻度</strong>
        <div className="kv-quant-ruler" aria-hidden="true">
          <span className="kv-ruler-value" style={{ left: `${target.value / (7 * target.step) * 100}%` }}>0.3</span>
          {codes.map(code => <span className="kv-ruler-tick" key={code} data-nearest={code === target.code}>
            {code}
          </span>)}
        </div>
        <p role="status">每格约 {target.step.toFixed(3)}。0.3 编码为 <strong>{target.code}</strong>，读回 <strong>{target.restored.toFixed(3)}</strong>，误差为 {target.error.toFixed(3)}。</p>
      </div>
      <table className="kv-rounding-table" data-selection-ignore="true">
        <caption>四个数的写入与读回</caption>
        <thead><tr><th scope="col">原值</th><th scope="col">间距</th><th scope="col">编号</th><th scope="col">读回</th><th scope="col">绝对误差</th></tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index} data-focus={index === 1} data-new-group={split && index === 2}>
          <th scope="row" data-label="原值">{row.value.toFixed(1)}</th>
          <td data-label="间距">{row.step.toFixed(3)}</td><td data-label="编号">{row.code}</td>
          <td data-label="读回">{row.restored.toFixed(3)}</td><td data-label="绝对误差">{row.error.toFixed(3)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <details className="kv-attention-details">
      <summary>怎样算出表里的数？</summary>
      <p>每组的间距等于组内最大绝对值除以 7。原值除以间距，四舍五入得到编号。读回值等于编号乘以间距。表里保留三位小数，计算使用未舍入的间距。</p>
      <p>例如第四个数是 8 时，四个数共用一把尺子，每格约 1.143，前三个数都落在 0。改成每两个数一组，前两个数的间距约为 0.043，0.3 可以准确读回。0.5 仍和 8 共用刻度，读回值仍是 0。</p>
    </details>
    <KvShareLink to={guideLink(selection, "kv-quantize-value")} label="复制舍入示例" />
  </figure>;
}

const presets = [
  { label: "范围内 · 0.7", largest: 0.7, split: false },
  { label: "超出范围 · 8.0", largest: 8, split: false },
  { label: "拆成两组 · 8.0", largest: 8, split: true },
];
const calibrationId = "kv-calibration";

export function KvCalibration({ selection, change }: Props) {
  const { largest, split } = selection;
  const fixed = roundingExample(largest, split, true);
  const dynamic = roundingExample(largest, split);
  const clipped = largest > 0.7;
  return <figure className="kv-quant-figure kv-calibration" id={calibrationId} tabIndex={-1}>
    <figcaption>先定好刻度，再遇到更大的数怎么办？</figcaption>
    <p>沿用上面的四个数。假设提前看过的样本最大绝对值是 0.7，就把每格定成 0.1，这叫静态校准。另一种做法是写入时看当前组有多大，再定每格的大小，这叫动态量化。</p>
    <div className="kv-size-presets" role="group" aria-label="校准示例">
      {presets.map(preset => <button key={preset.label} type="button"
        aria-pressed={largest === preset.largest && split === preset.split}
        onClick={() => change({ largest: preset.largest, split: preset.split }, calibrationId)}>{preset.label}</button>)}
    </div>
    <div className="kv-calibration-grid">
      {([["提前定好", fixed], ["写入时重算", dynamic]] as const).map(([name, rows]) =>
        <div key={name}>
          <strong>{name}</strong>
          {([1, 3] as const).map(i => <div key={i} className="kv-readback" data-selection-ignore="true">
            <span>{rows[i].value.toFixed(1)} → <b>{rows[i].restored.toFixed(3)}</b></span>
            <small>每格 {rows[i].step.toFixed(3)}</small>
          </div>)}
        </div>)}
    </div>
    <p role="status">当前{split ? "每两个数" : "四个数"}一组。{clipped
      ? "固定刻度的最大编号是 7，第四个数超出范围，只能读回 0.7。这叫截断。"
      : "这批数都落在原来的范围内，固定刻度没有截断。"}
      {split ? "重算时 0.3 只和 0.2 一组，可以准确读回，但要多存一套刻度。"
        : dynamic[1].error < 1e-9 ? "重算后 0.3 也正好落在刻度上。"
          : <>重算后第四个数能准确读回，0.3 却被舍入到 {dynamic[1].restored.toFixed(3)}。</>}
    </p>
    <details className="kv-attention-details">
      <summary>真实的 8 位缓存也这样做吗？</summary>
      <p>上图为对称 4 位整数教学例。读工程实现时，分别问谁共用系数、何时确定、读时去哪里找。</p>
      <p><TopicCardLink to={analysisLink("quantization-granularity", "pr-vllm-30141")}>预先校准的 FP8</TopicCardLink> 可以让一个头的不同位置共用一份系数，由引擎加载。<TopicCardLink to={analysisLink("quantization-granularity", "pr-vllm-38378")}>Triton 的逐位置方案</TopicCardLink> 在写入时给每个位置的每个 KV 头单独计算 K、V 系数，读取时还要按页和槽位找到它们。</p>
      <p><TopicCardLink to={analysisLink("model-quality", "pr-vllm-70427")}>另一种截断发生在非对称 INT4</TopicCardLink>。即使逐行重算，若零点编号放不下，也有可能丢掉一端的值。</p>
    </details>
    <div className="kv-quant-links">
      <Link to={guideLink(selection, "kv-quantize-value")}>回到上图调整第四个数</Link>
      <KvShareLink to={guideLink(selection, calibrationId)} label="复制校准示例" />
    </div>
  </figure>;
}
