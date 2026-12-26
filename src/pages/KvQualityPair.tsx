import { ArrowLeftRight } from "lucide-react";
import { guideLink, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import { formatPpl, qualityChoices, qualityPair, qualityPairId, qualityRows } from "./kv-quality";
import KvShareLink from "./KvShareLink";

const example = { first: qualityRows(4).quant, second: qualityRows(3).sparse };

export default function KvQualityPair({ selection, change }: { selection: GuideSelection; change: ChangeSelection }) {
  const { first, second } = qualityPair(selection.pair) ?? example;
  const update = (a: string, b: string) => change({ pair: a + "." + b }, qualityPairId);
  const gb = second.size - first.size, ppl = second.ppl - first.ppl;
  return <details className="kv-quality-pair kv-attention-details" id={qualityPairId} open={!!selection.pair}>
    <summary>多存 1 位，还是另存异常值？</summary>
    <p>跨位宽比较同一模型 LLaMA-7B。容量按 128K 长度估算，困惑度在 WikiText-2 上单独评测，越低越好。</p>
    <div data-selection-ignore="true">
      <div className="kv-pair-picker">
        {[first, second].map((choice, index) => <label key={index}>
          <strong>方案 {index ? "B" : "A"}</strong>
          <select value={choice.id} aria-label={index ? "对比方案 B" : "对比方案 A"}
            onChange={event => index ? update(first.id, event.target.value) : update(event.target.value, second.id)}>
            {qualityChoices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
          </select>
          <span className="kv-pair-full-name" aria-hidden="true">{choice.label}</span>
          <span>缓存 <b>{choice.size.toFixed(1)} GB</b> · 困惑度 <b>{formatPpl(choice.ppl)}</b></span>
        </label>)}
      </div>
      <p className="kv-pair-delta" aria-live="polite" aria-atomic="true">
        {first.id === second.id ? "A 和 B 是同一种存法。换一个方案查看差异。" : <>
          <strong>从 A 换到 B</strong>
          <span>{gb === 0 ? "缓存估算相同" : "缓存" + (gb < 0 ? "少占 " : "多占 ") + Math.abs(gb).toFixed(1) + " GB"}</span>
          <span>{ppl === 0 ? "困惑度相同" : "困惑度" + (ppl < 0 ? "降低 " : "升高 ") + formatPpl(Math.abs(ppl))}</span>
        </>}
      </p>
      <div className="kv-quant-links">
        <button type="button" disabled={first.id === second.id} onClick={() => update(second.id, first.id)}>
          <ArrowLeftRight size={15} aria-hidden="true" />交换 A、B
        </button>
        <KvShareLink to={guideLink({ bits: selection.bits, pair: first.id + "." + second.id }, qualityPairId)} label="复制两种方案的对照" />
      </div>
    </div>
  </details>;
}
