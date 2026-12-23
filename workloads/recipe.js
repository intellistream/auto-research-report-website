import {checkSchedule} from "./arrival.js";
import {workspace} from "./workspace-context.js";
import {prepare,explain} from "./launch.js";
import {localProfile,validateProfile} from "./local-profile.js";
import {siteClient} from "./client.js";
import {esc, copyButton, configId} from "./shared.js";
const base = ["GSM8K","LOCOMO","LONGALPACA","LONGBENCH","NATURALQUESTIONS","XLSUM","HUMANEVAL","MBPP","BIGCODEBENCH","DS1000","REPOBENCH","XSUM","MULTINEWS","LONGWRITER","QASPER"];
const visual = ["CHARTQA","DOCVQA"];
const withReference = ["LONGALPACA","XLSUM","HUMANEVAL","MBPP","BIGCODEBENCH","DS1000","REPOBENCH","XSUM"];
const times = {uniform:"匀速",poisson:"泊松到达",burst:"突发"};
const presets = [
  "GSM8K 20条，输入 20 到 512 token，每秒2条，泊松到达，输出最多128 token",
  "GSM8K 60%，LongBench 40%，共20条，每秒4条，突发，输出上限256",
  "DocVQA 和 ChartQA 各 4 条，匀速，每秒1条，输出最多64 token",
  "LoCoMo 8条，共享前缀32 token，共享4对，每秒2条"
];
const options = () => [...new Set([...base,...visual,...Object.keys(workspace.studioSnapshot.length_pair.sources),...Object.keys(workspace.studioSnapshot.length_pair.views)])];
const initial = pool => ({mode:"pool_recipe",pool,filters:{},count:4,max_new_tokens:128,seed:42,timing:"uniform",rate_rps:1});
const grid = (name,title,value="",min=0,max=32768,attrs="") =>
  '<label>'+title+'<input type="number" name="'+name+'" min="'+min+'" max="'+max+'" value="'+esc(value)+'" '+attrs+'></label>';
const inputFields = (source=false) => grid("min_input_tokens","输入下限（token）")+grid("max_input_tokens","输入上限（token）","",1)+
  grid("max_new_tokens","每条输出上限（token）","",1,32767,source?"":"required")+
  grid("rate_rps","计划速率（请求/秒）","",0.001,100000,'step="any" '+(source?"":"required"))+
  '<label>到达方式<select name="timing">'+(source?'<option value="">跟随整批</option>':'')+
  Object.entries(times).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join("")+'</select></label>';

// Parse explicit constraints once for both the form and AI responses.
function constraints(text){
  const fields={}, filters={};
  let outputCeiling=false;
  const put=(o,k,v)=>{if(o[k]!=null&&o[k]!==v)throw Error("同一项出现不同的要求，请保留一种。");o[k]=v;};
  const take=(re,fn)=>{text=text.replace(re,(...a)=>{fn(...a);return " ";});};
  take(/(\d+(?:\.\d+)?)\s*(?:RPS|(?:个?请求|条|次)\s*\/\s*秒)|(?:每秒|速率|RPS)\s*(?:为|=|:)?\s*(\d+(?:\.\d+)?)\s*(?:条|次|个|请求|RPS)?/g,(_,suffix,prefix)=>put(fields,"rate_rps",Number(suffix??prefix)));
  take(/(?:输入|上下文)(?:长度)?\s*(\d+)\s*(?:到|至|[-~–])\s*(\d+)/g,(_,x,y)=>{put(filters,"min_input_tokens",+x);put(filters,"max_input_tokens",+y);});
  take(/输入(?:长度)?\s*(至少|不低于|下限|>=|不超过|最多|上限|<=)\s*(\d+)/g,(_,op,n)=>put(filters,(/至少|不低于|下限|>=/.test(op)?"min":"max")+"_input_tokens",+n));
  take(/(?:每条|每次|单条)?\s*(?:最大)?输出(?:长度)?\s*(上限|最多|不超过|限制|<=|≤)?\s*(?:设为|为|=|:)?\s*(\d+)/g,(_,op,n)=>{
    const ceiling=["最多","不超过","<=","≤"].includes(op);
    outputCeiling=fields.max_new_tokens==null?ceiling:outputCeiling&&ceiling;
    put(fields,"max_new_tokens",+n);
  });
  take(/(?:随机)?种子\s*(\d+)/g,(_,n)=>put(fields,"seed",+n));
  take(/(匀速|均匀|泊松|突发)(?:到达|发送)?/g,(_,t)=>put(fields,"timing",({"泊松":"poisson","突发":"burst"})[t]||"uniform"));
  return {rest:text,fields,filters,put,outputCeiling};
}

// Both paths extract the same source names, totals and quotas. Only the
// direct parser requires the rest of the request to be fully understood.
function requestedConstraints(text,keys){
  const values={}, seen=[];
  const {rest:remaining,fields,filters,put,outputCeiling}=constraints(text);
  text=remaining;
  const take=(re,fn)=>{text=text.replace(re,(...a)=>{fn(...a);return " ";});};
  const specific={};
  let unit;
  take(/共享前缀\s*(\d+)/g,(_,n)=>{put(specific,"width",+n);});
  take(/共享\s*(\d+)\s*对/g,(_,n)=>{put(specific,"pairs",+n);});
  take(/各\s*(\d+)\s*(?:条|个|次)/g,(_,n)=>{put(specific,"each",+n);});
  let ratio;
  take(/(?:按(?:照)?|比例(?:为)?|配比(?:为)?)\s*(\d+(?:\s*:\s*\d+)+)(?![\d.:])/g,(_,raw)=>{
    if(ratio)throw Error("只填写一组配比。");
    ratio=raw.split(":").map(Number);
  });
  const ids=[...keys].sort((a,b)=>b.length-a.length);
  const names=new Map(ids.map(k=>[k.toUpperCase(),k]));
  const pattern=ids.map(k=>k.toUpperCase().replace(/[^\w~]/g,"\\$&")).join("|");
  take(new RegExp("(?<![A-Z0-9_])("+pattern+")(?![A-Z_~])(?:\\s*(?:占)?\\s*(\\d+)\\s*(%|条|次|个))?","g"),(_,id,n,u)=>{
    const name=names.get(id);
    if(seen.includes(name))throw Error("同一来源请只填写一次。");
    seen.push(name);
    if(n){if(unit&&unit!==(u==="%"?"percent":"count"))throw Error("比例和条数请选择一种。");unit=u==="%"?"percent":"count";values[name]=+n;}
  });
  take(/(?:一共|总共|共|总计|总数|数量|改成)?\s*(\d+)\s*(?:条|个|次)/g,(_,n)=>put(fields,"count",+n));
  if(ratio){
    const sum=ratio.reduce((a,b)=>a+b,0);
    if(unit||specific.each!=null||seen.length!==ratio.length||ratio.some(n=>!Number.isSafeInteger(n)||n<=0||n>1000000))
      throw Error("请按来源顺序填写一组正整数配比，勿同时指定各组条数。");
    if(ratio.some(n=>n*100%sum!==0))throw Error("配比不能换算为整数百分比，请直接写每个来源的条数。");
    unit="percent";
    seen.forEach((name,i)=>{values[name]=ratio[i]*100/sum;});
  }
  return {text,fields,filters,put,outputCeiling,values,seen,unit,...specific};
}

export function parseIntent(raw, keys, current=initial("GSM8K")){
  let text=raw.normalize("NFKC").trim().toUpperCase();
  if(!text)throw Error("先写一句要求，或选下方的例子。");
  if(/(?:精确|恰好|固定)?输出(?:长度)?\s*(?:为|恰好|等于|固定为?)?\s*\d/.test(text)&&!text.includes("最大输出"))
    throw Error("实际输出长度由模型决定。若要限制生成量，请写“输出最多 512 token”。");
  const request=requestedConstraints(text,keys);
  const {fields,filters,put,values,seen,unit,width,pairs,each}=request;
  text=request.text;
  const rest=text.replace(/TOKENS?|一批|帮我|构造|生成|创建|我要|使用|用|数据集|混合|请求|请|到达|发送|负载|改成|改为|和|与|加上|的|[ \n，、,;。.:]/g,"");
  if(rest||(!seen.length&&!Object.keys(fields).length&&!Object.keys(filters).length&&pairs==null&&width==null))
    throw Error("未能完整识别"+(rest?"“"+rest.slice(0,56)+"”":"这句话")+"。原条件未改变。请按例句修改或手动设置。");
  if(seen.length===1&&unit==="percent"&&values[seen[0]]!==100)throw Error("单一来源应占 100%。");
  const same=!seen.length||seen.join("+")===current.pool;
  if(!same&&current.selection)throw Error("请先解除数据页范围，再换来源。");
  const spec=same?structuredClone(current):initial(seen.join("+"));
  const keysUsed=spec.pool.split("+");
  if(each!==undefined){
    if(unit)throw Error("请只用各组条数或各组相同数量。");
    put(fields,"count",each*keysUsed.length);
  }
  if(unit){
    if(Object.keys(values).length!==seen.length)throw Error("每个来源都要写比例或条数。");
    if(unit==="count")put(fields,"count",Object.values(values).reduce((a,b)=>a+b,0));
  }
  Object.assign(spec,fields);Object.assign(spec.filters,filters);
  if(keysUsed.length>1||unit||width!=null||pairs!=null||each!=null){
    if(!spec.mix||unit||each!=null)spec.mix={...spec.mix,unit:unit||"equal",values:unit?values:Object.fromEntries(keysUsed.map(k=>[k,1]))};
    if(width!=null||pairs!=null){
      if(width==null||pairs==null||![16,32,64,128,3840].includes(width))throw Error("请同时写共享前缀长度（16、32、64、128 或 3840 token）和共享对数。");
      spec.mix.sharing={tokens:width,pairs,extra:32};
    }
  }
  return spec;
}

export function allocate(spec){
  const ids=spec.pool.split("+"), mix=spec.mix||{unit:"equal",values:{[spec.pool]:1}};
  const v=ids.map(id=>mix.values[id]);
  if(new Set(ids).size!==ids.length)throw Error("同一个数据范围只选一次。");
  const sum=v.reduce((a,b)=>a+b,0);
  if(v.some(n=>!Number.isInteger(n)||n<=0)||sum!==({count:spec.count,percent:100,equal:ids.length})[mix.unit])
    throw Error("各来源配额要大于零。百分比合计 100%，按条数分配时合计应等于总请求数。");
  const counts=v.map(n=>Math.floor(n*spec.count/sum));
  const order=v.map((_,i)=>i).sort((a,b)=>(v[b]*spec.count%sum)-(v[a]*spec.count%sum));
  const left=spec.count-counts.reduce((a,b)=>a+b,0);
  for(const i of order.slice(0,left))counts[i]++;
  if(counts.includes(0))throw Error("有来源分不到一条请求，请增加总数或调整比例。");
  if(mix.sharing?.pairs>spec.count*(spec.count-1)/2)throw Error("共享对数超过所有可能的请求对。");
  return ids.map((id,i)=>[id,counts[i]]);
}
let next, draft, traceDraft;
export function forgetTrace(){
  traceDraft=null;
  if(next?.trace)next=null;
}
export function useSpec(spec,note="已带入所选要求。请核对并调整。",trace=null){
  spec=structuredClone(spec);delete spec.authorized;
  traceDraft=null;next={spec,note,trace};workspace.Studio.router.go("recipe");
}
export function dataset(body,id){
  const existing=[...body.querySelectorAll("a")].find(link=>link.hash==="#instances/source/"+id);
  if(existing)existing.textContent="查看现成负载";
  const keys=options().filter(k=>k.split("~")[0]===id);
  if(!keys.length)return;
  const bar=document.createElement("div");bar.className="site-build";
  if(keys.length>1){
    const select=document.createElement("select");select.setAttribute("aria-label","用于构造的数据范围");
    for(const k of keys)select.add(new Option(k.replace("~"," · "),k));
    bar.append(select);
  }
  const key=()=>bar.querySelector("select")?.value||keys[0];
  const button=document.createElement("button");button.textContent="用这个数据集构造负载";
  button.onclick=()=>useSpec(initial(key()),"已选择 "+key()+" 的固定构造范围。请按需设置长度和比例。");bar.append(button);
  if(draft&&!draft.selection&&!("min_reference_tokens" in draft.filters)&&!("max_reference_tokens" in draft.filters)){
    const more=document.createElement("button");more.textContent="加入当前混合负载";
    more.onclick=()=>{
      const ids=[...new Set([...draft.pool.split("+"),key()])];
      const spec=structuredClone(draft);
      spec.pool=ids.join("+");spec.count=Math.max(ids.length,spec.count);
      spec.mix={...spec.mix,unit:"equal",values:Object.fromEntries(ids.map(k=>[k,1]))};
      useSpec(spec,"已加入 "+key()+"，按来源均分，请核对或调整比例。");
    };
    bar.append(more);
  }
  (body.querySelector(".at-head")||body.firstElementChild)?.after(bar);
}

export function mountResult(out,spec,config,trace=null,profile=null){
  workspace.Studio.experiment.mount(out,{custom:true,config,recipe:trace&&!profile?null:spec,manifest:profile?.manifest_sha256});
  localProfile(out,config,allocate(spec),trace?.example&&!profile,profile);
  const info=out.querySelector(".private-profile");
  if(trace?.example&&info.querySelector("table"))out.prepend(info);
  else out.querySelector(".experiment-steps").before(info);
  out.querySelector(".experiment-steps").open=true;
}

export function build(root,selected,quick){
  const keys=options(), id=keys.find(k=>k.toUpperCase()===selected?.toUpperCase());
  const start=quick?{spec:quick,note:"已带入快捷构造的参数。"}:next||{trace:id?null:traceDraft,spec:id?initial(id):draft||initial("GSM8K")};next=null;
  const trace=start.trace;
  traceDraft=trace||null;
  root.innerHTML='<section class="portal-form"><h1>构造负载</h1>'+
    '<div class="site-line compose-choice"><button id="edit" aria-pressed="true">自己选数据集</button><button id="natural" class="minor" aria-pressed="false">用自然语言推荐</button></div>'+
    '<section id="ask" hidden><label>想测试什么？<textarea id="request" maxlength="1000" rows="2" placeholder="例如，用长文档问答测试高峰时的首字延迟，共 20 条，每秒 4 条"></textarea></label>'+
    '<div class="site-line"><button id="parse">推荐负载</button><span>明确的参数直接解析。需要 AI 选材时，只在确认后发送这句话。</span></div>'+
    '<div class="site-line examples">'+["长度与到达","多源混合","图文问答","共享前缀"].map((k,i)=>'<button class="minor" data-example="'+i+'">'+k+'</button>').join("")+'</div>'+
    '<button id="ai-send" type="button" hidden>将需求发给站点 AI 推荐</button></section><p id="intent" role="status"></p>'+
    '<form class="builder"><h2 id="r-pool-scope">数据集与配比</h2><div id="scope-rule"></div><div id="parts"></div><div class="site-line"><button class="minor" type="button" id="more">＋ 添加数据集</button>'+
    '<label id="ratio">分配方式<select name="unit"><option value="equal">均分</option><option value="percent">按百分比</option><option value="count">按条数</option></select></label></div>'+
    '<h2>请求与发送计划</h2><div class="site-grid main-params">'+grid("count","请求总数","",1,5000,"required")+inputFields()+grid("seed","随机种子","",0,2147483647,"required")+'</div>'+
    '<details id="r-visual" hidden><summary>图文处理参数</summary><div class="site-grid">'+grid("min_visual","视觉 token 下限",0,0,16384,"required")+grid("max_visual","视觉 token 上限",16384,0,16384,"required")+
    '<label>每批请求数<select name="batch_size">'+[1,2,4,8,16].map(n=>'<option>'+n+'</option>').join("")+'</select></label></div><label class="flag"><input type="checkbox" name="unique">每张原图仅选一次</label></details>'+
    '<details class="refs"><summary>按参考答案长度筛选</summary><div class="site-grid">'+grid("min_reference_tokens","参考长度下限","",0,1e12)+grid("max_reference_tokens","参考长度上限","",0,1e12)+'</div></details>'+
    '<details class="share"><summary>控制共享前缀</summary><p>例如填 4 对，要求恰有 4 对请求的前 32 个 token 相同。留空不设此约束。是否满足要由服务器核验。</p>'+
    '<div class="site-grid"><label>共享长度（token）<select name="width">'+[16,32,64,128,3840].map(n=>'<option>'+n+'</option>').join("")+'</select></label>'+
    grid("pairs","共享对数","",0,12497500)+grid("extra","每源额外候选数",32,0,5000,"required")+'</div></details>'+
    '<div class="summary" aria-live="polite"></div><button type="submit">确认条件，交给网站构造</button></form>'+
    '<div class="portal-output" aria-live="polite"></div>'+
    '</section>';
  const $=s=>root.querySelector(s), form=$("form"), out=$(".portal-output"), parts=$("#parts"), unit=$("[name=unit]");
  const rows=()=>[...parts.children];
  const values=node=>Object.fromEntries([...node.querySelectorAll("input,select")].filter(e=>e.value!=="").map(e=>[e.name,e.type==="number"?+e.value:e.value]));
  const fill=(node,data)=>node.querySelectorAll("input,select").forEach(e=>{e.value=data[e.name]??"";});
  function add(key,value=1,opt={}){
    const row=document.createElement("div");row.className="site-source";
    row.innerHTML='<div class="site-line"><label>数据集<select name="pool"></select></label><label class="weight">配额<input type="number" name="quota" min="1" max="5000"></label><button type="button" class="minor">移除</button></div>'+
      '<details><summary>单独设置这一组的长度与发送时间</summary><div class="site-grid">'+inputFields(true)+grid("offset_ms","开始时间（毫秒）","",0,604800000)+'</div></details>';
    const pool=row.querySelector("select");
    for(const k of keys)pool.add(new Option(k.replace("~"," · "),k));
    fill(row,{...opt,pool:key,quota:value});row.querySelector("details").open=Object.keys(opt).length>0;
    row.querySelector("button").onclick=()=>{row.remove();update();};
    parts.append(row);
  }
  let binding=null;
  function set(spec){
    binding=spec.selection||null;
    const panel=$("#scope-rule"),image=$("#r-visual");
    image.hidden=!(binding&&visual.includes(spec.pool));image.open=!image.hidden;
    const v=spec.visual||{min_visual:0,max_visual:16384,distinct_images:true,batch_size:4};
    fill(image,v);image.querySelector("input[type=checkbox]").checked=v.distinct_images;
    for(const el of image.querySelectorAll("input,select"))el.disabled=image.hidden;
    panel.replaceChildren();
    $("#more").hidden=!!binding;
    if(binding){
      if(!keys.includes(spec.pool))keys.push(spec.pool);
      const conditions=binding.conditions.map(c=>c.field+" "+(c.mode==="missing"?"缺失":c.mode==="is"?String(c.value):(c.low??"不限")+" 至 "+(c.high??"不限")+"（不含上限）"));
      panel.innerHTML='<p>沿用 '+esc(spec.pool)+' 数据页范围 · '+esc(binding.view)+' · '+esc(conditions.join("、")||"完整视图")+
        '。来源和版本已固定，实际可选数由服务器复核。</p><button type="button" class="minor">解除范围，重新选择来源</button>';
      panel.querySelector("button").onclick=()=>{if(!options().includes(spec.pool))keys.splice(keys.indexOf(spec.pool),1);set(initial(options().includes(spec.pool)?spec.pool:"GSM8K"));};
    }
    const ids=spec.pool.split("+");
    if(!ids.every(k=>keys.includes(k)))throw Error("当前范围没有通用构造入口。请从负载库选择专用配置。");
    fill($(".main-params"),{...spec,...spec.filters});fill($(".refs"),spec.filters);
    $(".refs").open="min_reference_tokens" in spec.filters||"max_reference_tokens" in spec.filters;
    unit.value=spec.mix?.unit||"equal";parts.replaceChildren();
    for(const k of ids)add(k,spec.mix?.values[k],spec.mix?.options?.[k]);
    if(binding){parts.querySelector("select").disabled=true;parts.querySelector("details").hidden=true;}
    $(".share").hidden=!!binding;
    const share=spec.mix?.sharing;
    fill($(".share"),{width:share?.tokens??32,pairs:share?.pairs,extra:share?.extra??32});
    $(".share").open=!!share;update();
  }
  function read(){
    const data=rows().map(values), keys=data.map(x=>x.pool);
    const {count,seed,timing,rate_rps,max_new_tokens,...filters}=values($(".main-params"));
    const spec={mode:"pool_recipe",pool:keys.join("+"),count,seed,timing,rate_rps,max_new_tokens,filters};
    const {width,pairs,extra}=values($(".share"));
    const mix={unit:unit.value,values:{}}, opts={};
    for(const {pool,quota,...opt} of data){
      mix.values[pool]=unit.value==="equal"?1:quota;
      if(Object.keys(opt).length)opts[pool]=opt;
    }
    if(Object.keys(opts).length)mix.options=opts;
    if(pairs!=null)mix.sharing={tokens:+width,pairs,extra};
    if(binding){
      spec.selection=structuredClone(binding);
      if(spec.pool!==binding.source)throw Error("请先解除数据页范围。");
      if(!$("#r-visual").hidden){
        const {min_visual,max_visual,batch_size}=values($("#r-visual"));
        if(min_visual>max_visual)throw Error("请核对视觉长度范围。");
        spec.visual={min_visual,max_visual,batch_size:+batch_size,distinct_images:$("#r-visual input[type=checkbox]").checked};
      }
    }else if(keys.length>1||mix.sharing||mix.options||!base.includes(spec.pool))spec.mix=mix;
    const refs=values($(".refs"));
    if(Object.keys(refs).length){
      if(spec.mix||!withReference.includes(spec.pool))throw Error("参考长度仅适用于支持该字段的单源文本。请先清空参考长度条件。");
      if(refs.min_reference_tokens>refs.max_reference_tokens)throw Error("参考长度上下限相反。");
      Object.assign(filters,refs);
    }
    return spec;
  }

  let version=0, blocked=false, lastPreview="", lastValid=null;
  function update(){
    version++;out.replaceChildren();draft=null;
    const single=rows().length===1;
    $("#ratio").hidden=single;
    if(single&&!trace)unit.value="equal";
    for(const row of rows()){
      row.querySelector("button").hidden=single;
      const weight=row.querySelector(".weight");
      weight.hidden=unit.value==="equal";weight.querySelector("input").disabled=!!trace||weight.hidden;
      weight.firstChild.textContent=unit.value==="percent"?"占比（%）":"请求条数";
    }
    const summary=$(".summary"), send=$('[type="submit"]');send.disabled=true;
    try{
      if(blocked)throw Error("请点击上方「推荐负载」，或选择「自己选数据集」。");
      if(!form.checkValidity())throw Error("请按字段范围补齐数字。");
      const spec=read(), {sources,views}=workspace.studioSnapshot.length_pair;
      $(".refs").hidden=!Object.keys(values($(".refs"))).length&&(spec.mix||!withReference.includes(spec.pool));
      const counts=allocate(spec);
      checkSchedule(spec,counts,trace?.timeline);
      const lines=counts.map(([key,n])=>{
        const opt={...spec.filters,max_new_tokens:spec.max_new_tokens,...spec.mix?.options?.[key]};
        const lo=Math.max(1,opt.min_input_tokens??1), hi=Math.min(opt.max_input_tokens??32768,32768-opt.max_new_tokens);
        if(lo>hi)throw Error(key+" 的长度范围冲突。请降低输入下限或输出上限，合计不超过 32,768 token。");
        if(visual.includes(key)&&n>128)throw Error("每个图文来源最多取 128 条。");
        const hist=spec.selection?null:(sources[key]||views[key])?.hist;
        const available=hist?.reduce((a,[x,m])=>a+(x>=lo&&x<=hi?m:0),0);
        if(!base.includes(key)&&available<n)throw Error(key+" 索引中只有 "+available+" 条符合长度要求。请降低数量或放宽范围。");
        return '<div><strong>'+esc(key)+' · '+n+' 条</strong>　输入 '+lo+'–'+hi+' token，输出上限 '+opt.max_new_tokens+
          (trace?"，按原时刻":'，'+times[opt.timing||spec.timing]+'，每秒 '+(opt.rate_rps||spec.rate_rps)+' 条')+(opt.offset_ms?"，从 "+opt.offset_ms+" 毫秒开始":"")+
          (available==null?"":"。索引中 "+available+" 条落在长度范围内")+
          '<progress max="'+spec.count+'" value="'+n+'"></progress></div>';
      });
      summary.innerHTML='<strong>预计分配 '+spec.count+' 条请求</strong>'+lines.join("")+
        '<small>这里显示计划。网站构造时会核对原件、分词器和去重后的可用数量，缺少材料时停止。'+
        (counts.some(([k])=>visual.includes(k))?"图文使用固定视觉处理器，执行端需另行确认多模态支持。":"")+'</small>';
      lastPreview=summary.innerHTML;lastValid=structuredClone(spec);draft=spec;send.disabled=false;
    }catch(e){
      summary.innerHTML='<p role="alert"><strong>当前条件还不能生成命令。</strong> '+esc(e.message)+'</p>'+
        (lastPreview?'<p>下面是上一次有效分配，新条件尚未生效。</p>'+lastPreview+'<button type="button" class="minor">恢复这次分配</button>':'');
      if(lastValid)summary.querySelector("button").onclick=()=>{
        blocked=false;$("#request").value="";$("#intent").textContent="已恢复上一次有效分配。";set(lastValid);
      };
    }
  }
  function apply(example=false){
    blocked=true;update();
    try{
      const spec=parseIntent($("#request").value,keys,example?initial("GSM8K"):read());
      if(!Number.isInteger(spec.count)||spec.count<1||spec.count>5000)throw Error("请求总数应为 1 到 5,000 条。原条件未改变。");
      allocate(spec);
      blocked=false;set(spec);
      $("#intent").textContent=draft?"已填入下方表单，请核对来源、数量和长度。":"请检查下方标出的冲突。";
    }catch(e){$("#intent").textContent=e.message;}
  }
  const ai=$("#ai-send"),message=$("#intent"),ask=$("#ask");
  function switchMode(natural){
    ask.hidden=!natural;
    for(const [b,active] of [[$("#edit"),!natural],[$("#natural"),natural]]){
      b.classList.toggle("minor",!active);b.setAttribute("aria-pressed",String(active));
    }
    ai.hidden=true;
    blocked=natural&&!!$("#request").value.trim();
    message.textContent="";
    update();
    if(natural)$("#request").focus();
  }
  $("#natural").onclick=()=>switchMode(true);
  $("#parse").onclick=()=>{
    ai.hidden=true;
    const raw=$("#request").value.trim();
    apply();
    if(blocked&&raw&&!binding&&message.textContent.startsWith("未能完整识别")){
      if(location.origin!=="https://workbench.sage.org.ai"){
        message.textContent+=" 自由描述需要登录研报站使用 AI，预览可试上面的例子。";return;
      }
      ai.hidden=false;
      message.textContent="需要 AI 帮忙选择数据集。只发送上方需求，请不要包含业务原文、账号或密钥。";
    }
  };
  ai.onclick=async()=>{
    const raw=$("#request").value.trim(),ticket=version;
    ai.disabled=true;message.textContent="正在选择数据集和配比…";
    try{
      const post=await siteClient();
      if(ticket!==version||!ask.isConnected)return;
      const result=await post("suggest",{request:raw});
      if(ticket!==version||!ask.isConnected)return;
      if(!result.recipe)throw Error("暂时没有合适组合，请调整条件。");
      const spec=validateSuggestion(raw,result.recipe,keys);
      blocked=false;set(spec);ai.hidden=true;
      message.textContent=draft?"AI 建议 · "+result.reason+" 请核对下方来源和参数，确认后才生成命令。":"建议存在冲突，请检查下面的分配。";
    }catch(e){
      if(ticket===version)message.textContent=(e.name==="Error"?e.message:"推荐未完成，请直接设置条件。")+" 没有生成命令。";
    }finally{ai.disabled=false;}
  };
  $("#request").oninput=()=>{ai.hidden=true;blocked=!!$("#request").value.trim();$("#intent").textContent=blocked?"点击「推荐负载」更新下方分配。":"";update();};
  $("#edit").onclick=()=>switchMode(false);
  root.querySelectorAll("[data-example]").forEach(b=>b.onclick=()=>{ai.hidden=true;$("#request").value=presets[+b.dataset.example];apply(true);});
  $("#more").onclick=()=>{
    const key=keys.find(k=>!rows().some(row=>row.querySelector("select").value===k));
    if(key){add(key);update();}
  };
  form.oninput=()=>{if(!blocked)$("#intent").textContent="";update();};
  form.insertAdjacentHTML("beforeend",'<p>提交后，网站只按所选参数读取已开放的材料，不会启动模型或加入负载库。</p>');
  if(trace&&!trace.example){
    form.insertAdjacentHTML("beforeend",'<label><input class="share-slots" type="checkbox"> 允许本次构造使用脱敏后的到达时间、来源编号和输入长度。不包含原始日志。</label>');
  }
  form.onsubmit=async e=>{
    e.preventDefault();update();if(!draft)return;
    const spec=structuredClone(draft), revision=version;
    if(trace){
      spec.mix??=structuredClone(start.spec.mix);
      spec.mix.unit="count";spec.mix.values=start.spec.mix.values;
      spec.mix.timeline=trace.timeline;
    }
    try {
      const config=await configId(spec);
      if(version!==revision||!root.contains(out))return;
      const send=form.querySelector('[type="submit"]');
      if(trace&&!trace.example&&!form.querySelector(".share-slots").checked){
        out.textContent="未发送时序。请先确认使用脱敏字段，或改为手动搭配公开数据。";return;
      }
      if(trace?.example&&location.origin!=="https://workbench.sage.org.ai"){
        // The built-in demonstration remains usable on static previews.
        mountResult(out,spec,config,trace);return;
      }
      const pending=document.createElement("p");
      pending.textContent="网站正在构造请求并核对分布…";
      out.replaceChildren(pending);
      send.disabled=true;
      try{
        const row=await prepare({config,recipe:spec,preview:true},pending);
        if(!row||version!==revision||!pending.isConnected)return;
        validateProfile(row.profile,config,allocate(spec));
        out.replaceChildren();
        mountResult(out,spec,config,trace,row.profile);
      }finally{if(version===revision)send.disabled=false;}
      out.scrollIntoView({block:"start"});
    }catch(err){if(version===revision)out.textContent=explain(err);}
  };
  $("#intent").textContent=start.note||"";
  set(start.spec);
  if(trace){
    const note=document.createElement("section");
    note.className="private-profile";
    note.innerHTML="<h3>保留原来的节奏 · "+trace.timeline.length+" 条独立文本</h3>"+
      "<p>保留原始间隔和每个时刻对应的长度档。起点归零，持续 "+trace.timeline.at(-1)[0]+" ms。按长度就近配对，实际偏差在构造后计算。</p>"+
      '<button type="button" class="minor">改用自己的配比和时间</button>';
    form.before(note);
    for(const node of [...root.querySelectorAll(".portal-form > *")]){
      if(node===form||node===note)break;
      if(node.tagName!=="H1")node.hidden=true;
    }
    form.classList.add("trace-bound");
    if(trace.example&&trace.timeline.length===12)form.querySelector('[type="submit"]').textContent="查看构造结果与实验命令";
    for(const el of form.querySelectorAll("input:not(.share-slots),select,button[type=button]"))el.disabled=true;
    for(const el of form.querySelectorAll(".main-params, .share, #more, #parts details, #parts button, #ratio"))el.hidden=true;
    for(const title of form.querySelectorAll("h2:not(#r-pool-scope)"))title.hidden=true;
    note.querySelector("button").onclick=()=>{forgetTrace();build(root);};
  }
}

// A proposal is never executed. Parse it with the same grammar as the form.
export function validateSuggestion(raw,suggested,keys){
  const spec=parseIntent(suggested,keys);
  const explicit=requestedConstraints(raw.normalize("NFKC").toUpperCase(),keys);
  const selected=spec.pool.split("+");
  const reject=()=>{throw Error("建议与原要求不一致，请明确数据集、数量、长度或速率后重试。");};
  if(selected.length>3||spec.count>5000||spec.count<1)reject();
  for(const [key,n] of Object.entries(explicit.fields)){
    if(key==="max_new_tokens"&&explicit.outputCeiling){
      if(!Number.isInteger(spec[key])||spec[key]<1||spec[key]>n)reject();
    }else if(spec[key]!==n)reject();
  }
  for(const [key,n] of Object.entries(explicit.filters))if(spec.filters[key]!==n)reject();
  const allocations=new Map(allocate(spec));
  if(spec.filters.max_input_tokens===0)reject();
  checkSchedule(spec,allocations);
  if(/(?:图文|图像|图片|视觉)/.test(raw)&&!selected.some(k=>visual.includes(k)))reject();
  const {seen,values,each,unit,width,pairs}=explicit;
  if(width!=null&&spec.mix?.sharing?.tokens!==width)reject();
  if(pairs!=null&&spec.mix?.sharing?.pairs!==pairs)reject();
  if(each!=null){
    if(seen.length&&seen.length!==selected.length)reject();
    for(const count of allocations.values())if(count!==each)reject();
  }
  for(const key of seen){
    if(!allocations.has(key))reject();
    if(!Object.hasOwn(values,key))continue;
    const expected=values[key];
    if(unit==="percent"){
      if(spec.mix?.unit==="percent"?spec.mix.values[key]!==expected:allocations.get(key)*100!==spec.count*expected)reject();
    }else if(allocations.get(key)!==expected)reject();
  }
  return spec;
}
