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
  return {rows,peak};
}

export function localProfile(out,id,counts){
  const panel=document.createElement("section");
  panel.className="private-profile";
  panel.innerHTML='<h3>查看构造后的负载</h3><p>选取服务器生成的 profile.json。仅读取本地摘要，不上传、不加入负载库。</p>'+
    '<input aria-label="读取本地负载摘要" type="file" accept=".json"><div role="status"></div>';
  out.append(panel);
  const box=panel.querySelector("div"),input=panel.querySelector("input");
  let version=0;
  input.onchange=async()=>{
    const seq=++version,file=input.files[0];
    box.replaceChildren();
    const previous=out.querySelector(".ex-mod");
    if(previous?.dataset.fromProfile){
      if(previous.value===previous.dataset.fromProfile&&[...previous.options].some(x=>x.value==="baseline")){
        previous.value="baseline";
        previous.dispatchEvent(new Event("change",{bubbles:true}));
      }
      delete previous.dataset.fromProfile;
    }
    if(!file)return;
    try{
      check(file.size<=1048576);
      const data=JSON.parse(await file.text());if(seq!==version)return;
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
      if(refs.length){
        const section=document.createElement("div");
        section.innerHTML="<h3>同来源的参考负载</h3><p>按输入 P50 与 P95 查找，两项均在两倍以内。只比较长度，不沿用实测收益。</p>";
        for(const ref of refs){
          const line=document.createElement("p");
          line.innerHTML='<a href="'+esc(ref.href)+'">'+esc(ref.source)+' · '+esc(ref.file)+' ↗</a>　P50 / P95（token）　当前 '+ref.target.p50+' / '+ref.target.p95+'，参考 '+ref.stats.p50+' / '+ref.stats.p95;
          section.append(line);
        }
        box.insertBefore(section,box.lastElementChild);
      }
      const rec=[];
      if(long)rec.push(["pyramidkv-ascend-migration",long+" 条输入超过 4096 token。核对 KV 预算、实际压缩次数和回答质量。"]);
      if(long&&long<n&&peak.requests>1)rec.push(["prefill-admission","长短输入并存。检查到达是否重叠，比较短请求首字延迟和整体吞吐。"]);
      if(!rec.length)box.insertAdjacentHTML("beforeend","<p>已知条件不足以推荐具体实现，可直接跑基线。前缀共享还需核验真实词元和请求顺序。</p>");
      for(const [key,why] of rec){
        const m=window.studioSnapshot.mod_routes.rows.find(x=>x.id===key&&x.role==="optimization"&&x.evidence.visibility!=="unverified");
        if(!m)continue;
        const related=refs.filter(r=>r.ids.includes(key)).map(r=>r.source);
        const url=m.evidence.repository||m.references.find(x=>x.startsWith("https://github.com/"));
        const p=document.createElement("p");p.innerHTML="<b>"+esc(m.name)+"</b> · "+esc(why)+(related.length?" 同一候选也见于 "+esc(related.join("、"))+" 参考组。":"")+(url?' <a target="_blank" rel="noopener" href="'+esc(url)+'">仓库 ↗</a>':"");
        const select=out.querySelector(".ex-mod");
        if(select&&[...select.options].some(x=>x.value===key)){
          const button=document.createElement("button");button.type="button";button.textContent="选入实验";
          button.onclick=()=>{select.dataset.fromProfile=key;select.value=key;select.dispatchEvent(new Event("change",{bubbles:true}));select.focus();};
          p.append(" ",button);
        }
        box.append(p);
      }
    }catch(e){if(seq===version)box.textContent=e instanceof SyntaxError?"文件不是有效的 JSON。":e.message;}
  };
}

// Approximate text length mix. Never infer semantics, order or cache sharing.
export function suggestMix(rows,pools){
  if(!rows.length||rows.length>5000||rows.some(r=>!r.input_tokens||r.input_tokens>32640||r.image_count||r.prefix_group||r.status&&r.status!=="completed"))return null;
  const values={},options={},parts=[];
  for(const [lo,hi] of bins){
    const targets=rows.filter(r=>r.input_tokens>=lo&&r.input_tokens<=hi);
    if(!targets.length)continue;
    const mean=targets.reduce((a,r)=>a+r.input_tokens,0)/targets.length;
    const candidates=[];
    for(const [k,p] of Object.entries(pools)){
      if(Object.hasOwn(values,k))continue;
      const hist=p.hist.filter(([x])=>x>=lo&&x<=hi);
      const available=hist.reduce((a,[,n])=>a+n,0);
      if(available<targets.length)continue;
      const avg=hist.reduce((a,[x,n])=>a+x*n,0)/available;
      candidates.push({k,d:Math.abs(mean-avg)});
    }
    if(!candidates.length)return null;
    const {k}=candidates.sort((a,b)=>a.d-b.d)[0];
    values[k]=targets.length;options[k]={min_input_tokens:lo,max_input_tokens:hi};
    parts.push(k+" × "+targets.length+"（"+lo+"–"+hi+" token）");
  }
  const spec={mode:"pool_recipe",pool:Object.keys(values).join("+"),count:rows.length,filters:{},seed:42,
    timing:"uniform",rate_rps:1,max_new_tokens:128,mix:{unit:"count",values,options}};
  return {spec,parts};
}

// Show a concrete, registered reference per source. A nearby length histogram
// does not transfer cache hits, runtime evidence or the result of the ranking.
export function referencesForLengths(rows,studio=window.Studio){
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
  for(const entry of studio.instanceFinder.entries){
    if(entry.sources?.length!==1||!targets.has(entry.sources[0]))continue;
    const source=entry.sources[0],target=targets.get(source);
    const id=studio.workloads.configId(entry);
    if(!id)continue;
    const tested=new Set(studio.experiment.filesFor(id).map(x=>x[0]));
    for(const group of studio.workloadPlots.rowsFor(entry)){
      if(!tested.has(group.file))continue;
      const stats=studio.workloadPlots.sample(group,"输入长度|token");
      if(!stats?.p50||!stats.p95||stats.n!==group.n)continue;
      const distance=Math.max(...["p50","p95"].map(k=>Math.abs(Math.log2(target[k]/stats[k]))));
      if(distance>1||distance>=(best.get(source)?.distance??Infinity))continue;
      const ids=routes.mechanisms.matches[id].filter(x=>x.files.some(f=>f.file===group.file&&f.rows===group.n&&f.sha256===group.sha)).map(x=>x.id);
      best.set(source,{distance,source,stats,target,ids,href:studio.workloads.anchor(entry),file:group.file});
    }
  }
  return [...best.values()];
}
