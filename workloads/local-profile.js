import {workspace} from "./workspace-context.js";
import sampleProfile from "./abc-example.json";
import {esc} from "./shared.js";

const bins=[[1,512],[513,4096],[4097,32640]];
const check=(x)=>{if(!x)throw Error("这份摘要与当前配置或请求数量不符，请使用本次构造的 profile.json。");};
export function validateProfile(profile,id,counts){
  check(profile?.schema==="studio-local-profile/1"&&profile.runtime==="not_executed"&&profile.config_id===id);
  check(/^[a-f0-9]{64}$/.test(profile.manifest_sha256)&&profile.lengths&&Object.keys(profile.lengths).length===counts.length);
  const rows=[];
  for(const [key,n] of counts){
    const hist=profile.lengths[key];
    check(Array.isArray(hist)&&hist.length<=n);
    let last=0,total=0;
    for(const pair of hist){
      check(Array.isArray(pair)&&pair.length===2);
      const [length,count]=pair;
      check(Number.isSafeInteger(length)&&length>last&&length<32768&&Number.isSafeInteger(count)&&count>0&&count<=n);
      last=length;total+=count;
      rows.push({key,length,count});
    }
    check(total===n);
  }
  check(profile.count===counts.reduce((n,x)=>n+x[1],0));
  const peak=profile.peaks?.find(x=>x.width_ms===1000);
  check(peak&&Number.isInteger(peak.requests)&&peak.requests>0&&peak.requests<=profile.count);
  if(profile.factors!=null){
    const f=profile.factors,n=profile.count;
    const count=(x,cap)=>Number.isSafeInteger(x)&&x>=0&&x<=cap;
    const long=rows.reduce((a,r)=>a+(r.length>4096?r.count:0),0);
    const eligible=rows.reduce((a,r)=>a+(r.length>=32?r.count:0),0);
    check(count(f.mixed_pairs_1s,long*(n-long))&&count(f.cross_source_pairs_1s,f.mixed_pairs_1s));
    check(!f.mixed_pairs_1s||peak.requests>=2);
    check(count(f.eligible_first32,eligible)&&count(f.repeated_first32,Math.max(0,f.eligible_first32-1)));
    check(count(f.max_output_budget,32767)&&f.max_output_budget>0);
    if(f.fidelity!=null){
      const d=f.fidelity;
      check(d.aligned===n&&count(d.target_tokens,32768*n)&&d.target_tokens>=n);
      check(Number.isFinite(d.mean_absolute_tokens)&&d.mean_absolute_tokens>=0&&d.mean_absolute_tokens<=d.max_absolute_tokens);
      check(count(d.max_absolute_tokens,32768)&&count(d.window_absolute_tokens,Math.round(n*d.mean_absolute_tokens))&&typeof d.peak_overlap==="boolean");
    }
  }
  return {rows,peak};
}

export function localProfile(out,id,counts,demo=false,hosted=null){
  const panel=document.createElement("section");
  panel.className="private-profile";
  panel.innerHTML='<h3>查看构造后的负载</h3><p>选取服务器生成的 profile.json。仅读取本地摘要，不上传、不加入负载库。</p>'+
    '<input aria-label="读取本地负载摘要" type="file" accept=".json"><div role="status"></div>';
  out.append(panel);
  const box=panel.querySelector("div"),input=panel.querySelector("input");
  let version=0;
  input.onchange=()=>render(input.files[0]);
  if(hosted){
    panel.querySelector("h3").textContent="网站已构造并独立核验";
    panel.querySelector("p").textContent="下面是实际选出的请求。尚未运行模型，没有写入负载库。";
    input.remove();
    render(null,hosted);
    return;
  }
  if(demo&&id===sampleProfile.config_id){
    panel.querySelector("h3").textContent="三组流量的构造结果";
    panel.querySelector("p").textContent="下面是用公开数据实际选出的请求。先看时间和长度像不像，再决定是否运行模型。本例没有调用模型。";
    input.hidden=true;
    render(null,sampleProfile);
    out.prepend(panel);
  }
  async function render(file,sample=null){
    const seq=++version;
    box.replaceChildren();
    const previous=out.querySelector(".ex-mod");
    if(previous?.dataset.fromProfile){
      if(previous.value===previous.dataset.fromProfile&&[...previous.options].some(x=>x.value==="baseline")){
        previous.value="baseline";
        previous.dispatchEvent(new Event("change",{bubbles:true}));
      }
      delete previous.dataset.fromProfile;
    }
    if(!file&&!sample)return;
    try{
      check(sample||file.size<=1048576);
      const data=sample||JSON.parse(await file.text());if(seq!==version)return;
      const {rows,peak}=validateProfile(data,id,counts),n=data.count;
      const longest=Math.max(...rows.map(r=>r.length));
      const long=rows.reduce((a,r)=>a+(r.length>4096?r.count:0),0);
      const table=counts.map(([key,count])=>{
        const source=rows.filter(r=>r.key===key);
        return '<tr><th>'+esc(key)+'</th><td>'+count+'</td><td>'+source.at(-1).length+'</td><td>'+source.reduce((a,r)=>a+(r.length>4096?r.count:0),0)+'</td></tr>';
      }).join("");
      box.innerHTML='<h3>'+n+' 条请求 · 最长 '+longest+' token · 计划峰值 '+peak.requests+' 条/秒</h3>'+
        '<table><thead><tr><th>来源</th><th>条数</th><th>最长输入</th><th>超过 4096</th></tr></thead><tbody>'+table+'</tbody></table>'+
        bins.map(([lo,hi],i)=>{
          const k=rows.reduce((v,r)=>v+(r.length>=lo&&(i===2||r.length<=hi)?r.count:0),0);
          return '<label>'+(i===2?"超过 4096":lo+"–"+hi)+' token <progress max="'+n+'" value="'+k+'"></progress> '+k+' 条</label>';
        }).join("")+'<h3>值得对照的 MOD · 待实测</h3>';
      const refs=referencesForLengths(rows);
      const mods=workspace.studioSnapshot.mod_routes.rows;
      const {passed,skipped}=inherit(rows,refs,mods,data.factors);
      const f=data.factors;
      const details=document.createElement("div");
      if(f?.fidelity){
        const d=f.fidelity;
        details.innerHTML='<h3>和原始流量有多接近？</h3><div class="abc-pools">'+
          '<div><b>发送计划与原时刻一致</b><strong>'+d.aligned+' / '+n+' 条</strong></div>'+
          '<div><b>每条输入平均相差</b><strong>'+d.mean_absolute_tokens.toFixed(1)+' token</strong><small>单条最大 '+d.max_absolute_tokens+' token</small></div>'+
          '<div><b>输入量最大的一秒</b><strong>'+(d.peak_overlap?"重合":"错开")+'</strong><small>各秒输入量绝对偏差之和 '+d.window_absolute_tokens+' token</small></div></div>'+
          '<p>按首条到达归零，每秒分窗。仅比较输入计数，分词方式不同会影响可比性。输出和业务语义未复现。</p>';
      }
      if(f)details.insertAdjacentHTML("beforeend",'<p>间隔不足一秒的长短请求有 '+f.mixed_pairs_1s+' 对，其中跨来源 '+f.cross_source_pairs_1s+' 对。首 32 个 token 重复 '+f.repeated_first32+' / '+f.eligible_first32+' 条可核文本。</p>');
      const refHeading=document.createElement("h3");refHeading.textContent="各组参考负载与原有候选";details.append(refHeading);
      const note=document.createElement("p");note.textContent="先找同来源，再查跨来源的相似长度组。输入 P50 和 P95 均在两倍以内才纳入，跨来源只复用与长度直接相关的线索。";details.append(note);
      for(const [source] of counts){
        const ref=refs.find(x=>x.source===source);
        const line=document.createElement("p");
        if(!ref)line.textContent=source+" · 没有满足长度要求的参考组，不继承候选。";
        else{
          const names=ref.ids.map(id=>mods.find(m=>m.id===id)?.name).filter(Boolean);
          line.innerHTML='<a target="_blank" rel="noopener" href="'+esc(ref.href)+'">'+esc(source)+(ref.cross?" → "+esc(ref.origin)+"（跨来源）":"（同来源）")+" · "+esc(ref.file)+' ↗</a>　P50 / P95（token）　当前 '+ref.target.p50+' / '+ref.target.p95+'，参考 '+ref.stats.p50+' / '+ref.stats.p95+
            '<br>'+esc(names.join("、")||"该组暂无直接的候选依据。");
        }
        details.append(line);
      }
      box.insertBefore(details,box.lastElementChild);
      if(!passed.length)box.insertAdjacentHTML("beforeend","<p>现有证据不足以推荐具体实现，可直接运行基线。</p>");
      for(const [index,{m,why,related}] of passed.entries()){
        const key=m.id;
        if(index===3){
          const more=document.createElement("details");more.className="more-candidates";
          more.innerHTML="<summary>其余 "+(passed.length-3)+" 个待试候选</summary>";box.append(more);
        }
        const lineage=related.map(key=>{
          const ref=refs.find(r=>r.source===key);
          return ref?.cross?ref.origin+"（对应 "+key+"）":key;
        });
        const url=m.evidence.repository||m.references.find(x=>x.startsWith("https://github.com/"));
        const p=document.createElement("p");p.innerHTML="<b>"+esc(m.name)+"</b> · "+esc(why)+(related.length?" 来自 "+esc(lineage.join("、"))+" 的候选，已复核当前输入条件。":" 根据本次组合的特征提出。")+(url?' <a target="_blank" rel="noopener" href="'+esc(url)+'">仓库 ↗</a>':"");
        const select=out.querySelector(".ex-mod");
        if(select&&[...select.options].some(x=>x.value===key)){
          const button=document.createElement("button");button.type="button";button.textContent="选入实验";
          button.onclick=()=>{select.dataset.fromProfile=key;select.value=key;select.dispatchEvent(new Event("change",{bubbles:true}));select.focus();};
          p.append(" ",button);
        }
        (index<3?box:box.querySelector(".more-candidates")).append(p);
      }
      if(skipped.length){
        const declined=document.createElement("details");
        declined.innerHTML="<summary>未沿用的候选及原因（"+skipped.length+"）</summary>";
        for(const item of skipped){
          const line=document.createElement("p");
          line.textContent=item.m.name+" · "+item.related.join("、")+" · "+item.why;declined.append(line);
        }
        box.append(declined);
      }
    }catch(e){if(seq===version)box.textContent=e instanceof SyntaxError?"文件不是有效的 JSON。":e.message;}
  };
}

// Fit non-overlapping length intervals to distinct public pools. Do not pick
// a first match greedily: it can exhaust the only viable pool for a later band.
// Numeric finish/admission are the version-2 collector's enum indices.
// Missing indicators are unknown. Only positive evidence rules out text fitting.
export function textReplayBlocker(rows){
  const requests=new Set();
  for(const row of rows){
    if(row.image_count>0||row.width>0||row.height>0||row.frames>0||row.sample_hz>0||
       row.audio_ms>0||row.video_ms>0||row.media_tokens>0||row.media_group!=null)
      return "存在图片、音频或视频";
    if((row.status&&row.status!=="completed")||row.finish===3||row.finish===4||
       row.admission===1||row.admission===2||row.tool_failed===1)
      return "存在未成功、受限或未结束的调用";
    if(row.attempt>0||row.retry>0||row.logical!=null&&requests.has(row.logical))
      return "存在重试或同一请求的多次尝试";
    if(row.logical!=null)requests.add(row.logical);
    if(row.session!=null||row.parent!=null||row.branch!=null||row.task!=null||row.turn>0||
       row.tool_count>0||row.tool_ms>0||row.tool_tokens>0||row.tool_type!=null||
       row.prefix_group!=null||row.prefix_evidence||row.prefix_tokens>0)
      return "存在会话、工具、依赖或共享关系";
  }
  return "";
}

export function suggestMix(rows,pools){
  if(!rows.length||rows.length>5000||textReplayBlocker(rows)||
     rows.some(r=>!Number.isSafeInteger(r.input_tokens)||r.input_tokens<1||r.input_tokens>32640))return null;
  const groups=[];
  for(const [low,high] of bins){
    const targets=rows.map(r=>r.input_tokens).filter(x=>x>=low&&x<=high).sort((a,b)=>a-b);
    if(!targets.length)continue;
    const candidates=[];
    for(const [key,p] of Object.entries(pools)){
      const hist=p.hist.filter(([x])=>x>=low&&x<=high).sort((a,b)=>a[0]-b[0]);
      const n=targets.length;
      if(hist.reduce((v,[,m])=>v+m,0)<n)continue;
      // Smallest of these windows that covers the requested quota.
      for(const ratio of [1.1,1.25,1.5,2,Infinity]){
        const lo=Math.max(low,Math.floor(targets[0]/ratio)),hi=Math.min(high,Math.ceil(targets.at(-1)*ratio));
        const subset=hist.filter(([x])=>x>=lo&&x<=hi);
        const available=subset.reduce((v,[,m])=>v+m,0);
        if(available<n)continue;
        let cost=0;
        for(const q of [.1,.25,.5,.75,.95]){
          let rank=Math.ceil(q*available);
          const x=subset.find(([,m])=>(rank-=m)<=0)[0];
          cost+=Math.abs(Math.log2(x/targets[Math.ceil(q*n)-1]))/5;
        }
        candidates.push({key,n,lo,hi,cost,available});
        break;
      }
    }
    if(!candidates.length)return null;
    groups.push(candidates);
  }
  let best=null;
  function visit(selected,cost){
    if(best&&cost>=best.cost)return;
    if(selected.length===groups.length){best={selected,cost};return;}
    for(const c of groups[selected.length])if(!selected.some(x=>x.key===c.key))
      visit([...selected,c],cost+c.cost*c.n);
  }
  visit([],0);
  if(!best)return null;
  const values={},options={},parts=[];
  for(const {key,n,lo,hi} of best.selected){
    values[key]=n;options[key]={min_input_tokens:lo,max_input_tokens:hi};
    parts.push(key+" × "+n+"（"+lo+"–"+hi+" token）");
  }
  const spec={mode:"pool_recipe",pool:Object.keys(values).join("+"),count:rows.length,filters:{},seed:42,
    timing:"uniform",rate_rps:1,max_new_tokens:128,mix:{unit:"count",values,options}};
  return {spec,parts,selected:best.selected};
}

export function alignment(rows,selected){
  if(!rows.length||rows.length>256||rows.some(r=>!Number.isSafeInteger(r.arrival_ms)||r.arrival_ms<0))return null;
  const ordered=rows.slice().sort((a,b)=>a.arrival_ms-b.arrival_ms);
  if(ordered.at(-1).arrival_ms-ordered[0].arrival_ms>604800000)return null;
  const slots=ordered.map(r=>[r.arrival_ms-ordered[0].arrival_ms,selected.findIndex(c=>c.lo<=r.input_tokens&&c.hi>=r.input_tokens),r.input_tokens]);
  return slots.some(v=>v[1]<0)?null:slots;
}

// Show a concrete, registered reference per source. A nearby length histogram
// does not transfer cache hits, runtime evidence or the result of the ranking.
export function referencesForLengths(rows,studio=workspace.Studio){
  const available=new Map();
  for(const r of rows){
    if(!available.has(r.key))available.set(r.key,[]);
    available.get(r.key).push(r);
  }
  const targets=new Map();
  for(const [source,values] of available){
    const sorted=values.slice().sort((a,b)=>a.length-b.length);
    const total=sorted.reduce((n,x)=>n+x.count,0);
    const quantile=q=>{
      let need=Math.ceil(q*total);
      for(const x of sorted)if((need-=x.count)<=0)return x.length;
    };
    targets.set(source,{p50:quantile(.5),p95:quantile(.95)});
  }
  const best=new Map(),routes=studio.research.db().mod_routes;
  const catalog=[];
  for(const entry of studio.instanceFinder.entries){
    if(entry.sources?.length!==1)continue;
    const id=studio.workloads.configId(entry);
    if(!id)continue;
    const tested=new Set(studio.experiment.filesFor(id).map(x=>x[0]));
    for(const group of studio.workloadPlots.rowsFor(entry)){
      if(!tested.has(group.file))continue;
      const stats=studio.workloadPlots.sample(group,"输入长度|token");
      if(!stats?.p50||!stats.p95||stats.n!==group.n)continue;
      catalog.push({entry,id,stats,group,origin:entry.sources[0]});
    }
  }
  for(const [source,target] of targets){
    const n=available.get(source).reduce((v,r)=>v+r.count,0);
    for(const {entry,id,stats,group,origin} of catalog){
      const cross=origin!==source;
      const distance=Math.max(...["p50","p95"].map(k=>Math.abs(Math.log2(target[k]/stats[k]))));
      if(distance>1)continue;
      const previous=best.get(source);
      const countGap=Math.abs(stats.n-n);
      if(previous&&(cross&&!previous.cross||cross===previous.cross&&
          (previous.distance<distance||previous.distance===distance&&previous.countGap<=countGap)))continue;
      const ids=routes.mechanisms.matches[id].filter(x=>x.files.some(f=>f.file===group.file&&f.rows===group.n&&f.sha256===group.sha)).map(x=>x.id);
      best.set(source,{distance,countGap,source,origin,cross,stats,target,ids,href:studio.workloads.anchor(entry),file:group.file});
    }
  }
  return [...best.values()];
}

// Candidates are hypotheses only. A deployment flag or a source-level hit
// never suffices. Require an observable witness from the rebuilt workload.
export function inherit(rows,refs,mods,factors){
  const passed=[],skipped=[];
  const long=rows.filter(r=>r.length>4096).reduce((n,r)=>n+r.count,0);
  const byId=new Map();
  for(const ref of refs)for(const id of ref.ids){
    if(!byId.has(id))byId.set(id,new Set());
    byId.get(id).add(ref.source);
  }
  const generic=["pyramidkv-ascend-migration","prefill-admission","stateaxis-automatic-prefix-cache"];
  const signals={
    long:long&&long+" 条输入超过 4096 token。请核对分块预填充开销。",
    compression:long&&long+" 条输入超过 4096 token。需核对 KV 预算、压缩次数和质量。",
    mixed:factors?.mixed_pairs_1s&&"间隔不足一秒的长短请求有 "+factors.mixed_pairs_1s+" 对。比较排队与首字延迟。",
    prefix:factors?.repeated_first32&&factors.repeated_first32+" 条文本重复首个 32 token 块。需确认缓存域、块大小与命中计数。"
  };
  const limits={prefix:"缺少可核对的首块重用。",mixed:"缺少间隔不足一秒的长短输入对。",long:"未超过长输入分界。",compression:"没有输入超过 4096 token。"};
  for(const id of new Set([...generic,...byId.keys()])){
    const m=mods.find(x=>x.id===id);if(!m)continue;
    const related=[...(byId.get(id)||[])],rule=m.match_rule;
    const allowed=related.filter(source=>{
      const ref=refs.find(x=>x.source===source);
      if(ref?.cross&&!["compression","long"].includes(rule))return false;
      if(["compression","long"].includes(rule))return rows.some(x=>x.key===source&&x.length>4096);
      return true;
    });
    const ok=m.role==="optimization"&&m.evidence?.visibility!=="unverified"&&id!=="dla";
    const reason=Object.hasOwn(signals,rule)&&signals[rule];
    const already=passed.some(item=>item.m.match_rule===rule);
    const rejected=related.filter(x=>!allowed.includes(x));
    if(rejected.length)skipped.push({m,related:rejected,why:"跨来源不能沿用此类机制，或对应子组没有超过长度分界。"});
    if(ok&&reason&&(allowed.length||generic.includes(id)&&!already)){
      passed.push({m,why:reason,related:allowed});
    }else if(allowed.length){
      skipped.push({m,related:allowed,why:!ok?"实现版本或维护状态需另核。":limits[rule]||"当前摘要无法复核这个机制需要的专用条件。"});
    }
  }
  passed.sort((a,b)=>b.related.length-a.related.length);
  return {passed,skipped};
}
