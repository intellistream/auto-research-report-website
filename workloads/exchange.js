import {esc,copyButton} from "./shared.js";
import {goLocal} from "./bridge.js";

const hex=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const guard=ok=>{if(!ok)throw Error("版本、字段或对应的实验组不匹配。请重新从工作台导出。");};
const label=v=>typeof v==="string"&&v.length<=256;
const metrics={ttft:"首字延迟",tpot:"逐 token 延迟",tail:"尾延迟",throughput:"吞吐",memory:"显存",cost:"成本"};
async function read(file,pin){
  if(!file||file.size>8388608)throw Error("请选择 8 MiB 以内的 JSON 文件。");
  const bytes=await file.arrayBuffer();
  if(pin!=null){
    if(!hex(pin))throw Error("请输入导出命令打印的 64 位摘要。");
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    if([...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,"0")).join("")!==pin)
      throw Error("文件与导出摘要不一致。");
  }
  try{return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}
  catch{throw Error("文件无法解析，请选择原始导出。");}
}
export function board(parent,config,groups,plot){
  const pane=document.createElement("details");pane.className="verified-board";
  const targetOptions=Object.entries(metrics).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join("");
  pane.innerHTML='<summary>同条件实测排名与排除原因</summary>'+
    '<p>选择目标，使用有权读取的审核回执。单次反馈、未触发、缺少同条件基线或材料不符的结果不进入排名。</p>'+
    '<label>比较指标<select>'+targetOptions+'</select></label><p class="scope"></p>'+
    '<details><summary>怎样导出已核对的结果？</summary>'+
    '<p>在已配置审核数据及独立摘要的工作台执行。按默认实验条件核对。自定义环境在完整工作台选择。未配置审核库时只返回缺少证据的说明。</p>'+
    '<pre></pre><button>复制核对命令</button></details>'+
    '<label>命令打印的 SHA-256<input type="text" maxlength="64" autocomplete="off"></label>'+
    '<label>读取本机 ranking.json<input type="file" accept=".json"></label>'+
    '<div role="status"></div>'+goLocal("","在本机查看审核明细")+'<a href="#runs">保存或反馈实验 →</a>';
  const $=s=>pane.querySelector(s),file=$('input[type=file]'),pin=$('input[type=text]'),out=$('[role=status]'),target=$('select');
  let revision=0;
  function refresh(){
    revision++;file.value="";pin.value="";
    const selected=groups[plot?.selectedIndex??0];
    $(".scope").textContent="当前组　"+(selected?.file||"请核对默认组");
    const cmd="python -I -m llm_serving_workloads.studio.site_exchange --output ranking.json ranking "+config+" --target "+target.value;
    $("pre").textContent=cmd;const button=$("button");button.textContent="复制核对命令";copyButton(button,$("pre"));
    out.textContent="尚未载入本组经审核的可比结果。";
  }
  const current=()=>groups[plot?.selectedIndex??0];
  target.onchange=refresh;
  plot?.addEventListener("change",refresh);
  parent.querySelector(".ex-file")?.addEventListener("change",refresh);
  pin.oninput=()=>{revision++;file.value="";out.textContent="请重新选择对应文件。";};
  file.onchange=async()=>{
    const id=++revision;
    out.textContent="正在核对…";
    try{
      const d=await read(file.files[0],pin.value.trim());
      if(id!==revision)return;
      guard(d.schema==="studio-reviewed-comparison/1"&&d.config===config&&d.target===target.value&&hex(d.manifest)&&
        [d.top,d.comparisons,d.excluded].every(Array.isArray)&&d.top.length<=3&&label(d.reason));
      if(d.contract==null){
        guard(!d.top.length&&!d.comparisons.length&&!d.excluded.length);
        out.textContent=d.reason;return;
      }
      guard(hex(d.reviewed)&&hex(d.contract)&&current()?.file===d.group);
      const ids=new Set(), top=d.comparisons.filter(x=>{
        guard(label(x.component)&&label(x.variant)&&Number.isFinite(x.improvement_pct)&&Number.isInteger(x.pair_count)&&x.pair_count>=2&&
          Number.isInteger(x.triggered)&&x.triggered>0&&Array.isArray(x.observed_range_pct)&&x.observed_range_pct.length===2&&x.observed_range_pct.every(Number.isFinite));
        if(ids.has(x.component)||x.improvement_pct<=0)return false;
        ids.add(x.component);return true;
      }).slice(0,3);
      guard(JSON.stringify(top)===JSON.stringify(d.top)&&d.comparisons.every((x,i)=>i===0||d.comparisons[i-1].improvement_pct>=x.improvement_pct));
      const show=r=>esc(r.component)+" · "+esc(r.variant)+"　"+r.improvement_pct.toFixed(2)+"%　"+r.pair_count+" 对，范围 "+r.observed_range_pct.map(n=>n.toFixed(2)+"%").join(" 到 ");
      out.innerHTML='<p>本地导入，摘要一致。文件可信性由提供方负责，未发布到公共榜单。</p><b>'+esc(d.reason)+'</b>'+
        '<ol>'+top.map(x=>'<li>'+show(x)+'</li>').join("")+'</ol><details><summary>全部结果与排除原因</summary>'+
        d.comparisons.map(x=>'<p>'+show(x)+'</p>').join("")+d.excluded.map(x=>'<p>'+esc(x.component)+' · '+esc(x.reasons.join("、"))+'</p>').join("")+'</details>';
    }catch(e){if(id===revision)out.textContent=e.message;}
  };
  parent.append(pane);refresh();
}
export function inbound(parent,fill){
  const box=document.createElement("details");box.className="local-guide";
  box.innerHTML='<summary>读取服务器历史或汇总组员反馈</summary>'+
    '<p>在原工作台环境执行下方命令，导出最近批次的模式、数量和核验状态。也可直接选择同学从本页导出的反馈。只在本页临时读取。</p>'+
    '<pre>python -I -m llm_serving_workloads.studio.site_exchange --output studio-history.json history</pre>'+
    '<button class="minor">复制导出命令</button><label>选择批次清单或组员反馈，可多选<input type="file" multiple accept=".json"></label>'+
    '<div class="incoming" aria-live="polite"></div>'+goLocal("runs","查看原批次、修正和复验");
  parent.append(box);
  copyButton(box.querySelector("button"),box.querySelector("pre"));
  const input=box.querySelector("input"),out=box.querySelector(".incoming");
  let seq=0;
  input.onchange=async()=>{
    const ticket=++seq;out.textContent="读取中…";
    try{
      const files=[...input.files],seen=new Map(),kinds=new Map();let bad=0;
      if(!files.length||files.length>20||files.reduce((n,f)=>n+f.size,0)>16777216)throw Error("每次最多 20 个文件，合计 16 MiB。");
      for(const file of files){
        const d=await read(file);
        if(ticket!==seq)return;
        if(d.schema==="studio-history-index/1"){
          guard(Array.isArray(d.runs)&&Number.isInteger(d.unreadable));bad+=d.unreadable;
          for(const r of d.runs){
            guard(/^[a-f0-9]{32}$/.test(r.build_id)&&label(r.at)&&label(r.mode)&&Number.isInteger(r.feedback_count));
            const name=r.mode+" · "+(r.count??"未知")+" 条 · "+r.build_id;
            seen.set(r.build_id,{name,detail:r.at+" · 回读"+(r.valid===true?"通过":r.valid===false?"未通过":"未核对")+" · "+r.feedback_count+" 条反馈"});
          }
        }else{
          guard(d.schema==="workload-feedback/1"&&Array.isArray(d.entries));
          for(const r of d.entries){
            guard(r.schema==="workload-note/1"&&label(r.id)&&label(r.name)&&label(r.expect)&&label(r.observed)&&label(r.followup)&&!r.withdrawn&&!r.replaced);
            if(seen.has(r.id)){guard(seen.get(r.id).fingerprint===JSON.stringify(r));continue;}
            const status=({pending:"待验证",met:"达到预期",partial:"部分达到",flat:"未见收益",worse:"退化",unknown:"证据不足"})[r.outcome];
            guard(typeof status==="string"&&["no","yes","unknown"].includes(r.trigger));
            const bucket=r.trigger==="no"?"未触发":status;
            kinds.set(bucket,1+(kinds.get(bucket)||0));
            seen.set(r.id,{name:r.name,expect:r.expect,detail:[bucket,r.observed,r.followup].join(" · "),fingerprint:JSON.stringify(r)});
          }
        }
      }
      const rows=[...seen.values()];
      out.replaceChildren();out.append("共 "+rows.length+" 条，无法读取的原批次 "+bad+" 个。"+[...kinds].map(([k,n])=>k+" "+n).join("，")+"。导入的反馈均待复核。");
      let start=0;
      const more=document.createElement("button");more.textContent="继续显示";
      more.onclick=()=>{
        more.remove();
        for(const r of rows.slice(start,start+50)){
          const item=document.createElement("article");
          item.innerHTML='<b>'+esc(r.name)+'</b><p>'+esc(r.expect)+' '+esc(r.detail)+'</p><button class="minor">据此建立复测记录</button>';
          item.querySelector("button").onclick=()=>fill(r);
          out.append(item);
        }
        start+=50;if(start<rows.length)out.append(more);
      };more.click();
    }catch(e){if(ticket===seq)out.textContent=e.message;}
  };
}
