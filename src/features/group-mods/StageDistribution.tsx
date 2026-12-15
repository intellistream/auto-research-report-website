import { useDonutPreview } from "../../useDonutPreview";
import { stageDistribution } from "./selectors";
import type { Bundle } from "./types";
import { donutArc, donutColor } from "../../donut";

// Key colors by stage identity so they stay consistent across snapshot ordering.
const colors:Record<string,string>={
 startup:"#648d74",scheduling:"#397f70",prefill:"#8e80b3",pd_transfer:"#bb8361",
 decode:"#b39459",speculative:"#7296ba",output_return:"#a57765",resource_reclaim:"#7b958d",

};
function stageColor(id: string) {
  const index = Object.keys(colors).indexOf(id);
  return donutColor(index, colors[id]);
}
const percent=(value:number)=>value===0?"0%":value.toFixed(1)+"%";

export function StageDistribution({bundle,selectedStage,onSelect}:{
 bundle:Bundle;selectedStage:string|null;onSelect:(id:string)=>void;
}) {
 const {total,stages,mappedCount,unmappedCount,legacyProjectionCount}=stageDistribution(bundle);
 const interaction = useDonutPreview<string>(selectedStage ?? "");
 const active = interaction.preview ?? selectedStage;
 const selected=stages.find(stage=>stage.id===active);
 let offset=0;
 const slices=stages.filter(stage=>stage.count>0).map(stage=>{
  const slice={...stage,offset,key:stage.id,length:stage.share};offset+=stage.share;return slice;
 });
 const toggleStage = (id: string) => onSelect(selectedStage === id ? "" : id);
 return <section className="gm-stage-section" aria-labelledby="gm-stage-heading">
  <h2 id="gm-stage-heading">按推理环节查看</h2>
  <p className="gm-muted">采用与首页相同的八个推理环节。同一 MOD 可以涉及多个环节，各环节数量存在交叉；占比按当前快照全部有效环节关联次数计算。</p>
  <div className="gm-stage-distribution">
   <figure className="gm-stage-figure">
    <figcaption>环节关联分布</figcaption>
    <div className="gm-stage-ring" {...interaction.ring(slices,180,66,22)}>
     <svg viewBox="0 0 180 180" role="img" focusable="false" aria-label={"共 "+total+" 次 MOD 与环节关联。"+slices.map(stage=>stage.name+"："+stage.count+" 个 MOD，占 "+percent(stage.share)).join("；")}>
      <circle cx="90" cy="90" r="66" fill="none" stroke="var(--border-subtle)" strokeWidth="22"/>
      {slices.map(stage=><path key={stage.id} {...interaction.slice(stage.id,stage.offset,stage.share)} d={donutArc(90,90,66,stage.offset,stage.share)} fill="none"
       className="gm-stage-slice" data-stage={stage.id}
       stroke={stageColor(stage.id)} strokeWidth={active===stage.id?26:22}
       opacity={active && active!==stage.id ? .3 : 1}>
       <title>{stage.name+"："+stage.count+" 个 MOD（"+percent(stage.share)+"）"}</title>
      </path>)}
     </svg>
     <div className="gm-stage-ring-label" role="status">{interaction.preview && selected && <b className="donut-name">{selected.name}</b>}<strong>{selected?percent(selected.share):total}</strong><span>{selected?selected.count+" 个 MOD / "+total+" 次关联":"环节关联"}</span></div>
    </div>
    <p className="gm-muted">覆盖 {mappedCount} / {bundle.payload.mods.length} 个 MOD</p>
    {!!unmappedCount&&<p className="gm-muted">{unmappedCount} 个 MOD 的八环节位置尚未明确，保留在目录。</p>}
    {!total&&<p className="gm-muted">当前版本暂无环节关联</p>}
   </figure>
   <div className="gm-stages" role="group" aria-label="按推理环节筛选 MOD">
    {stages.map(stage=><button type="button" key={stage.id} {...interaction.legend(stage.id)} aria-pressed={selectedStage===stage.id} onClick={() => toggleStage(stage.id)}>
     <i className="gm-stage-swatch" aria-hidden="true" style={{background:stageColor(stage.id)}}/>
     <span className="gm-stage-name">{stage.name}<small>{stage.count} 个 MOD</small></span>
     <strong>{percent(stage.share)}</strong>
    </button>)}
   </div>
  </div>
  {legacyProjectionCount>0&&<p className="gm-muted">历史快照正文未改写；本页按来源版本匹配的八环节映射展示，原始分类与逐项依据见“来源与口径”。</p>}
  <p className="gm-stage-note gm-muted">{total?"占比 = 该环节的 MOD 数量 ÷ "+total+" 次有效环节关联。点击右侧阶段按钮筛选，再次点击取消。":"当前版本暂无可计算占比的环节关联。"}</p>
 </section>;
}
