import { useDonutPreview } from "../../useDonutPreview";
import { donutArc, donutColor } from "../../donut";
import { comparisonLabels, comparisonTypes, countResearchComparisons } from "./research-comparisons";
import { researchAtlas } from "./research-atlas";

const colors = ["#648d74", "#397f70", "#8e80b3", "#bb8361", "#b39459", "#7296ba", "#a57765", "#7b958d", "#81889a", "#9c987f"];
const total = researchAtlas.mods.length;
const directions = researchAtlas.categories.map((category, index) => {
  const mods = researchAtlas.mods.filter(mod => mod.classification === category.id);
  const ours = mods.filter(mod => mod.team === "ours").length;
  const other = mods.filter(mod => mod.team === "other").length;
  const comparisons = countResearchComparisons(mods.map(mod => mod.id));
  return { ...category, count: mods.length, ours, other, unknown: mods.length - ours - other, color: donutColor(index, colors[index]), share: 100 * mods.length / total, comparisons };
});

export function ResearchDirections({ selected, onSelect, showComparisons, count }: { count: number; selected: string | null; onSelect: (id: string) => void; showComparisons: boolean }) {
  const interaction = useDonutPreview<string>(selected ?? "");
  const active = interaction.preview ?? selected;
  const focus = directions.find(item => item.id === interaction.preview);
  let offset = 0;
  const slices = directions.filter(item => item.count > 0).map(item => {
    const slice = { ...item, key: item.id, offset, length: item.share };
    offset += item.share;
    return slice;
  });
  return <section className="gm-stage-section" aria-labelledby="research-directions">
    <h2 id="research-directions">按研究方向查看</h2>
    <p className="gm-muted">按主要研究问题归入九个方向，基础平台与工程支撑单列。每项只计一次。</p>
    <div className="gm-stage-distribution">
      <figure className="gm-stage-figure">
        <figcaption>全部组件的主分类</figcaption>
        <div className="gm-stage-ring" {...interaction.ring(slices, 180, 66, 22)}>
          <svg viewBox="0 0 180 180" aria-hidden="true">
            {slices.map(item => (
              <path key={item.id} {...interaction.slice(item.id, item.offset, item.share)}
                d={donutArc(90, 90, 66, item.offset, item.share)} fill="none" stroke={item.color}
                strokeWidth={active === item.id ? 26 : 22} opacity={active && active !== item.id ? 0.3 : 1} />
            ))}
          </svg>
          <div className="gm-stage-ring-label" role="status">
            {focus ? <>
              <b className="donut-name">{focus.name}</b>
              <strong>{focus.share.toFixed(1)}%</strong>
              <span>{focus.count} / {total} 项组件</span>
            </> : <><strong>{total}</strong><span>项组件</span></>}
          </div>
        </div>
      </figure>
      <div className="gm-stages" role="group" aria-label="按研究方向筛选 MOD">
        {directions.map(item => <div key={item.id} className="direction-choice"><button type="button" {...interaction.legend(item.id)} aria-pressed={item.id === selected} onClick={() => onSelect(item.id === selected ? "" : item.id)}>
          <i className="gm-stage-swatch" aria-hidden="true" style={{ background: item.color }} />
          <span className="gm-stage-name">{item.name}<small>{item.count} 项 · 张书豪组 {item.ours} · 其他老师组 {item.other}{item.unknown > 0 && ` · 归属未确认 ${item.unknown}`}</small>
            {showComparisons && <small>{comparisonTypes.filter(kind => item.comparisons[kind] > 0)
              .map(kind => comparisonLabels[kind] + " " + item.comparisons[kind] + " 项").join(" · ")}</small>}</span>
          <strong>{item.share.toFixed(1)}%</strong>
        </button>
          {item.id === selected && <button type="button" className="direction-results" onClick={() => {
            const target = document.getElementById("mod-results");
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: "start" });
          }}>查看 {count} 项 ↓</button>}
        </div>)}
      </div>
    </div>
    <p className="gm-stage-note gm-muted">占比按全部 {total} 项计算。{import.meta.env.VITE_WORKBENCH_MODE === "enabled" && "悬停或轻触圆环查看占比。"}点选方向筛选目录，再点一次取消。</p>
  </section>;
}
