import examples from "./examples.json";
import {esc,download} from "./shared.js";
import {links,goLocal} from "./bridge.js";
import {numberField,verifyCommands} from "./materials.js";
import {transferHistory} from "./growth.js";
function check(v,message="请按示例核对字段、匿名编号、起止时间和关联条件。"){
  if(!v)throw Error(message);
}
const key=v=>typeof v==="string"&&/^[\w.-]{1,80}$/.test(v);
const number=x=>Number.isSafeInteger(x)&&x>=0&&x<=1e12;
const fields=(v,keys)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.split(" ").includes(k));
const union=rows=>{
  let last=0,total=0;
  for(const [a,b] of rows.slice().sort((x,y)=>x[0]-y[0])){total+=Math.max(0,b-Math.max(a,last));last=Math.max(last,b);}
  return total;
};
const table=(titles,rows)=>'<div class="ex-table"><table><tr>'+titles.map(k=>'<th>'+esc(k)+'</th>').join("")+'</tr>'+
  rows.slice(0,100).map(r=>'<tr>'+r.map(x=>'<td>'+esc(x??"未知")+'</td>').join("")+'</tr>').join("")+'</table></div>'+(rows.length>100?"只显示前 100 行，导出包含全部汇总。":"");
export function sessions(d){
  check(fields(d,"schema clock execution tokenizer sessions")&&d.schema==="studio-session-observations/1"&&d.clock==="single_ms"&&key(d.tokenizer)&&key(d.execution)&&Array.isArray(d.sessions)&&d.sessions.length>0&&d.sessions.length<=2000);
  const ids=new Set();
  return d.sessions.map((s,i)=>{
    check(fields(s,"id open_ms close_ms complete events")&&key(s.id)&&!ids.has(s.id)&&typeof s.complete==="boolean"&&Array.isArray(s.events)&&s.events.length<=10000);
    ids.add(s.id);
    const lo=s.open_ms,hi=s.close_ms;
    check((number(lo)||lo===null&&!s.complete)&&(number(hi)||hi===null&&!s.complete)&&(lo===null||hi===null||lo<=hi));
    const times=[],rounds=new Map(),seen=new Map();
    let calls=0,tools=0;
    for(const e of s.events){
      const endpoint=e.kind==="endpoint",a=e.start_ms,b=e.end_ms;
      check(fields(e,"id round kind start_ms end_ms"+(endpoint?" input_tokens output_tokens stop output_waveform":""))&&
        ["endpoint","tool","cache"].includes(e.kind)&&key(e.id)&&number(e.round)&&number(a)&&number(b)&&b>=a&&(lo===null||lo<=a)&&(hi===null||b<=hi));
      if(endpoint)check(["input_tokens","output_tokens"].every(k=>number(e[k])||e[k]===null)&&["eos","limit","cancelled","error","unknown"].includes(e.stop));
      if("output_waveform" in e){
        const w=e.output_waveform;
        check(fields(w,"valid_frames rate_hz complete")&&number(w.valid_frames)&&number(w.rate_hz)&&w.rate_hz>0&&typeof w.complete==="boolean");
      }
      if(seen.has(e.id)){check(seen.get(e.id)===JSON.stringify(e),"同一事件编号的内容不一致。");continue;}
      seen.set(e.id,JSON.stringify(e));
      times.push([a,b]);if(endpoint)calls++;if(e.kind==="tool")tools++;
      const r=rounds.get(e.round)||[a,b];rounds.set(e.round,[Math.min(r[0],a),Math.max(r[1],b)]);
    }
    const gaps=[];
    if(s.complete)for(const [k,r] of rounds){
      const prev=rounds.get(k-1);
      if(prev&&r[0]>=prev[1])gaps.push(r[0]-prev[1]);
    }
    return [i+1,s.complete?"完整":"截尾",calls,tools,s.complete&&times.length?union(times):null,gaps.length?Math.round(gaps.reduce((a,b)=>a+b,0)/gaps.length):null];
  });
}
export function agent(d,percent){
  check(fields(d,"clock complete calls")&&d.clock==="single_ms"&&d.complete===true&&Array.isArray(d.calls)&&d.calls.length>0&&d.calls.length<=2000,"请使用同一时钟和完整任务窗口，提供 1 到 2,000 次调用。");
  check(Number.isInteger(percent)&&percent>=0&&percent<=500);
  const tasks=new Map();
  for(const r of d.calls){
    check(fields(r,"task_id call_id parent_id predecessors kind start_ms end_ms")&&key(r.task_id)&&key(r.call_id)&&["model","tool"].includes(r.kind)&&
      (r.parent_id===null||key(r.parent_id))&&Array.isArray(r.predecessors)&&r.predecessors.length<=64&&r.predecessors.every(key)&&
      new Set(r.predecessors).size===r.predecessors.length&&number(r.start_ms)&&number(r.end_ms)&&r.start_ms<=r.end_ms);
    const rows=tasks.get(r.task_id)||new Map();
    check(!rows.has(r.call_id),"同一任务的调用编号重复。");rows.set(r.call_id,r);tasks.set(r.task_id,rows);
  }
  return [...tasks.values()].map((rows,i)=>{
    const list=[...rows.values()],sim=new Map(),todo=new Set(list);
    const gate=(r,map)=>Math.max(r.parent_id?map.get(r.parent_id).start_ms:0,...r.predecessors.map(k=>map.get(k).end_ms));
    while(todo.size){
      const n=todo.size;
      for(const r of todo){
        if((r.parent_id&&!sim.has(r.parent_id))||!r.predecessors.every(k=>sim.has(k)))continue;
        const wait=r.start_ms-gate(r,rows);
        check(wait>=0,"开始时间早于父调用开始或前驱结束。");
        const start_ms=gate(r,sim)+wait, duration=r.end_ms-r.start_ms;
        sim.set(r.call_id,{start_ms,end_ms:start_ms+(r.kind==="tool"?Math.round(duration*percent/100):duration)});
        todo.delete(r);
      }
      check(n>todo.size,"有缺失的父调用、前驱或循环依赖。");
    }
    const span=xs=>Math.max(...xs.map(r=>r.end_ms))-Math.min(...xs.map(r=>r.start_ms));
    const tools=list.filter(r=>r.kind==="tool").map(r=>[r.start_ms,r.end_ms]);
    return [i+1,rows.size,tools.reduce((s,[a,b])=>s+b-a,0),union(tools),span(list),span([...sim.values()])];
  });
}
function source(d){
  const name=v=>typeof v==="string"&&/^[\w./-]{1,128}$/.test(v)&&!/^(email|user|prompt|content|text|body|request_id|answer)$/i.test(v);
  check(fields(d,"views rules revision")&&key(d.revision)&&[d.views,d.rules].every(v=>Array.isArray(v)&&v.length&&v.length<=100));
  const output=[];
  let total=0;
  for(const view of d.views){
    check(fields(view,"id units rows")&&name(view.id)&&Array.isArray(view.rows)&&view.rows.length>0&&Object.keys(view.units).every(name)&&Object.values(view.units).every(name));
    total+=view.rows.length;check(total*d.rules.length<=1e6,"范围太大，请拆分后核对。");
    for(const r of view.rows)check(name(r.id)&&Object.keys(r).every(k=>k==="id"||Object.hasOwn(view.units,k)&&(r[k]===null||number(r[k]))));
    for(const rule of d.rules){
      check(fields(rule,"id minimum all")&&name(rule.id)&&number(rule.minimum)&&rule.minimum>0);
      const tests=Object.entries(rule.all);
      check(tests.length>0&&tests.every(([k,v])=>name(k)&&fields(v,"unit min max")&&name(v.unit)&&("min" in v||"max" in v)&&
        (v.min==null||number(v.min))&&(v.max==null||number(v.max))&&!(v.min>v.max)));
      if(tests.some(([k,v])=>view.units[k]!==v.unit)){output.push([view.id,rule.id,view.rows.length,null,null,"单位或字段不匹配"]);continue;}
      const missing=view.rows.filter(r=>tests.some(([k])=>r[k]==null)).length;
      const n=view.rows.filter(r=>tests.every(([k,v])=>r[k]!=null&&r[k]>=(v.min??0)&&r[k]<=(v.max??Infinity))).length;
      output.push([view.id,rule.id,view.rows.length,n,missing,n>=rule.minimum?"达到数量":"数量不足"]);
    }
  }
  return output;
}
export function inspect(root,kind){
  const [title,hint,headers]={
    sessions:["会话与轮次","每个事件使用同一毫秒时钟。活跃时长合并重叠事件，截尾会话不估算完整时长。",["会话","窗口","模型调用","工具调用","活跃 ms","相邻轮次平均间隔 ms"]],
    agent:["Agent 调用链","区分工具耗时之和与去重后的占用时间。按前驱关系保留其他等待，只调整工具耗时。最后一列是试算。",["任务","调用数","工具累计 ms","工具去重 ms","实录跨度 ms","假设跨度 ms"]],
    local:["接入自己的数据集","用匿名数值视图和同单位的联合条件核对可用行数。未知项单列，原始数据不会加入公共目录。",["视图","条件","总数","同一行满足","字段缺失","数量判断"]]
  }[kind];
  root.innerHTML='<section class="portal-form"><h1>'+title+'</h1><p>'+hint+'</p>'+
    links(kind==="local"?[["library","公共数据集"],["recipe/own","从自有文本构造"]]:[["report","请求流量"],[kind==="agent"?"report/sessions":"report/agent",kind==="agent"?"会话分析":"Agent 分析"]])+
    '<div class="site-line"><button id="case-example">填入示例</button><button class="minor" id="case-template">保存格式示例</button></div>'+
    '<label>选择已获准的脱敏 JSON 文件（最多 1 MiB）<input type="file" accept=".json"></label><form class="builder">'+
    '<label>核对或粘贴数据<textarea required name="text" rows="6" maxlength="1048576"></textarea></label>'+
    (kind==="agent"?numberField("percent","工具耗时调整为原来的百分之几",50,0,500):"")+
    '<button>分析数据</button></form><div class="portal-output" aria-live="polite"></div>'+
    goLocal(kind==="local"?"local":"report/"+kind,kind==="local"?"核对后登记私有版本":"打开完整明细与复核")+'</section>';
  const form=root.querySelector("form"),input=form.elements.text,out=root.querySelector(".portal-output"),file=root.querySelector('[type="file"]');
  let rev=0;
  const clear=()=>{rev++;out.replaceChildren();};
  root.querySelector("#case-example").onclick=()=>{clear();file.value="";input.value=JSON.stringify(examples[kind],null,2);};
  root.querySelector("#case-template").onclick=()=>download(kind+".json",JSON.stringify(examples[kind],null,2));
  file.onchange=async()=>{
    clear();input.value="";const id=rev,f=file.files[0];if(!f)return;
    try{if(f.size>1048576)throw Error();const text=await f.text();if(id===rev)input.value=text;}
    catch{if(id===rev)out.textContent="文件读取失败，请核对大小。";}
  };
  form.oninput=clear;
  form.onsubmit=e=>{
    e.preventDefault();clear();
    try{
      const d=JSON.parse(input.value),rows=kind==="sessions"?sessions(d):kind==="agent"?agent(d,+form.elements.percent.value):source(d);
      out.innerHTML=table(headers,rows)+'<button class="minor">导出汇总</button>';
      out.querySelector("button").onclick=()=>download(kind+"-summary.json",JSON.stringify({headers,rows}));
    }catch(err){out.textContent=err instanceof SyntaxError?"请核对 JSON 结构。":err.message;}
  };
}

export function reproduce(out,data,events,example){
  const lab=document.createElement("details");
  lab.className="traffic-controls";lab.open=true;
  lab.innerHTML='<summary>按原时刻匹配材料与检查偏差</summary>'+
    '<div class="site-grid">'+numberField("width","窗口长度（毫秒）",1000,1,86400000)+numberField("factor","输入长度乘数",2,1,128,"any")+
    numberField("budget","输出上限（token）",128,1,32767)+
    '<label>复现材料<select name="pool"><option value="MIXED_TEXT">多源公开文本</option><option>GSM8K</option><option>MULTINEWS</option><option value="DOCVQA_GSM8K">图文和文本</option></select></label></div>'+
    '<div class="pressure"></div><button class="minor series">把窗口输入量带到回测</button>'+
    '<h3>保留实际到达时刻，按输入量选配公开材料</h3><p>使用完整窗口，最多 256 条独立请求。检查真实材料的长度偏差和高峰偏移。工具依赖、前缀共享或重试链请用对应专用实验。</p>'+
    '<div class="site-grid">'+numberField("start","覆盖起点（含，毫秒）",0,0,1e12)+numberField("end","覆盖终点（不含，毫秒）",data.reduce((a,b)=>Math.max(a,b.arrival_ms+1),1),1,1e12)+'</div>'+
    '<label class="flag"><input type="checkbox" name="consent">已核实完整覆盖、授权和独立请求，允许在本机选取公开材料。未采集图片数的行仅试配文本。</label>'+
    '<button id="fidelity">生成按原时刻选配的命令</button><div class="selection"></div>';
  out.append(lab);
  const $=s=>lab.querySelector(s),value=k=>+lab.querySelector('[name="'+k+'"]').value;
  let history=[];
  function update(){
    $(".selection").replaceChildren();$(".series").disabled=true;history=[];
    const w=value("width"),f=value("factor"),lo=value("start"),hi=value("end"),span=Math.ceil((hi-lo)/w);
    if(![...lab.querySelectorAll("input")].every(v=>v.checkValidity())||lo>=hi||span>10000||data.some(r=>r.arrival_ms<lo||r.arrival_ms>=hi)){
      $(".pressure").textContent="窗口须覆盖全部到达时刻并在 10,000 个时间窗以内。请检查参数。";return;
    }
    const bins=Array.from({length:span},()=>({n:0,sum:0,missing:false}));
    for(const r of data){const b=bins[Math.floor((r.arrival_ms-lo)/w)];b.n++;if(r.input_tokens==null)b.missing=true;else b.sum+=r.input_tokens;}
    const present=bins.filter(b=>b.n&&!b.missing);
    if(!present.length||present.some(b=>!Number.isSafeInteger(b.sum)||b.sum*f>Number.MAX_SAFE_INTEGER)){
      $(".pressure").textContent="输入量缺失或过大，无法试算。";return;
    }
    const peak=Math.max(...present.map(b=>b.sum));
    history=bins.map((b,i)=>(b.n||lab.querySelector('[name="consent"]').checked)&&!b.missing&&lo+(i+1)*w<=hi?b.sum:null);
    $(".pressure").textContent="有完整输入计数的 "+present.length+" 个非空窗口，最高输入 "+peak+" token。固定时刻，假设长度变成 "+f+" 倍，峰值约 "+Math.round(peak*f)+" token。完整覆盖已确认时空窗计零。未确认的空窗、残窗和缺失计数保留为未知。";
    $(".series").disabled=!history.some(Number.isFinite);
  }
  lab.oninput=update;update();
  $(".series").onclick=()=>transferHistory(history,value("width"));
  $("#fidelity").onclick=()=>{
    const dest=$(".selection");dest.replaceChildren();
    try{
      check(!events,"网关文件可能含重试或未结束事件。请使用单独的匿名请求日志。");
      check(history.length&&$('[name="consent"]').checked,"请先核实覆盖、时刻、处理权限与参数。");
      check(data.length<=256&&data.every(r=>r.input_tokens>0&&(!r.status||r.status==="completed")),"请另选最多 256 条输入长度已知且完整的成功请求。");
      const seen=new Set();
      const rows=data.map((r,i)=>{
        if(r.prefix_group){check(!seen.has(r.prefix_group),"保留已知共享组，请选择前缀重访模板。");seen.add(r.prefix_group);}
        return {request_id:"r"+i,arrival_ms:r.arrival_ms,input_tokens:r.input_tokens,output_tokens:r.output_tokens,image_count:r.image_count};
      });
      const spec={mode:"trace_material",reference:{source:null,text:JSON.stringify(rows),scope:[value("start"),value("end")],slice_ms:null,authorized:true,same_renderer:false},
        pool:$("select").value,material_authorized:true,accept_visual_unknown:true,window_ms:value("width"),budget:value("budget")};
      dest.textContent=(example?"合成示例 · ":"")+rows.length+" 个时刻，保留原始间隔。采用新的匿名序号。";
      verifyCommands(dest,spec,true);
    }catch(e){dest.textContent=e.message;}
  };
}
