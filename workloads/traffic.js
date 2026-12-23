import {workspace} from "./workspace-context.js";
import {suggestMix,alignment,textReplayBlocker} from "./local-profile.js";
import {collect} from "./collection.js";
import {decodeSelection,analyzeSelected,median} from "./observations.js";
export {median} from "./observations.js";
import {download,esc} from "./shared.js";


import {useSpec,forgetTrace} from "./recipe.js";

const maxBytes=8*1024*1024;
const states=["completed","failed","timeout","rejected","cancelled"];
const whole=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e12;
const checked=(ok,message)=>{if(!ok)throw Error(message);};
const fields=(row,allowed)=>row&&typeof row==="object"&&!Array.isArray(row)&&Object.keys(row).every(k=>allowed.includes(k));
const code=s=>typeof s==="string"&&/^[a-f0-9]{32}$/.test(s);
const columns=["request_id","arrival_ms","input_tokens","output_tokens","image_count","status","prefix_group","prefix_evidence"];
function gateway({capture,events,...other}){
  checked(!Object.keys(other).length&&fields(capture,["schema","start_ms","end_ms","clock_domain","resolution_ms","sampling","expected_attempts","goal","limit_ms","authorized"])&&
    capture.schema==="gateway-cohort/1"&&capture.authorized===true&&capture.clock_domain==="gateway"&&capture.start_ms===0&&whole(capture.end_ms)&&
    Array.isArray(events)&&events.length<=18000,"请使用采集器生成的单进程网关 JSON。");
  const attempts=new Map();let epoch;
  events.forEach((e,i)=>{
    checked(fields(e,["event","timestamp_ms","clock_domain","request_id","attempt","process_id","process_epoch","sequence","event_id","input_tokens","image_count","output_tokens"])&&
      code(e.request_id)&&code(e.process_epoch)&&code(e.event_id)&&e.process_id==="gw"&&e.clock_domain==="gateway"&&e.sequence===i&&whole(e.attempt)&&
      whole(e.timestamp_ms)&&e.timestamp_ms<capture.end_ms&&(!i||e.timestamp_ms>=events[i-1].timestamp_ms)&&
      (!i||epoch===e.process_epoch),"网关事件顺序、时钟或匿名标记不正确。");
    epoch=e.process_epoch;
    const key=e.request_id+"/"+e.attempt, r=attempts.get(key);
    if(e.event==="arrival"){
      checked(!r,"同一次尝试出现重复到达。");
      attempts.set(key,{arrival_ms:e.timestamp_ms,input_tokens:e.input_tokens,image_count:e.image_count,status:"pending"});
    }else{
      checked(r?.status==="pending","事件缺少到达记录，或结束后又出现新事件。");
      if(e.event==="first_output"||e.event==="admitted"){
        checked(!(e.event in r),"同一次尝试有重复事件。");
        r[e.event]=e.timestamp_ms-r.arrival_ms;
      }else{
        checked(states.includes(e.event),"未知的结束状态。");r.status=e.event;r.output_tokens=e.output_tokens;
      }
    }
  });
  return [...attempts.values()];
}
export function readTrace(raw){
  const text=raw.trim();checked(text,"文件为空。");
  const rows=text.split(/\r?\n/);
  let data;
  if(columns.includes(rows[0].split(",")[0].trim())){
    const keys=rows.shift().split(",");
    checked(keys.every(k=>columns.includes(k))&&new Set(keys).size===keys.length,"请使用示例的 CSV 表头，不能有额外列或重复列。");
    data=rows.map(line=>{
      const parts=line.split(",");
      checked(parts.length===keys.length,"CSV 每行列数应一致。");
      return Object.fromEntries(keys.map((key,i)=>[key,parts[i]]).filter(([,v])=>v!=="").map(([k,v])=>[k,["arrival_ms","input_tokens","output_tokens","image_count"].includes(k)&&/^\d+$/.test(v)?Number(v):v]));
    });
  }else{
    try{data=JSON.parse(text);}catch{
      data=rows.map((line,i)=>{try{return JSON.parse(line);}catch{throw Error("第 "+(i+1)+" 行无法解析为 JSON。");}});
    }
  }
  if(Object.hasOwn(data||{},"version"))return decodeSelection(data);
  if(Object.hasOwn(data||{},"layer")){
    checked(fields(data,["layer","rows"])&&Number.isInteger(data.layer)&&data.layer>=0&&data.layer<4&&Array.isArray(data.rows)&&data.rows.length&&data.rows.length<=128,"请使用采集器生成的完整文件。");
    const bounds=[604800000,1e9,1e9,4,100000,128,86400000,86400000,86400000,1000,128,100000,86400000,1e9,1e6,86400000];
    const allowed=[[4,5],[6,7,8,9],[10,11,12],[13,14,15]][data.layer];
    return {events:false,layer:data.layer,data:data.rows.map(r=>{
      checked(Array.isArray(r)&&r.length===16&&r.every((v,i)=>v===null&&i!==0&&i!==3||whole(v)&&v<=bounds[i]&&(i<4||allowed.includes(i)))&&
        (r[3]!==0||r[1]!=null)&&r[5]!==0&&r[10]!==0&&r[14]!==0&&(data.layer!==2||r[10]!=null&&r[11]!=null)&&
        (r[13]==null||r[1]!=null&&r[13]<=r[1])&&r.slice(6,9).filter(x=>x!=null).every((x,i,a)=>!i||x>=a[i-1]),"采集指标或计时顺序不一致。");
      return {arrival_ms:r[0],input_tokens:r[1],output_tokens:r[2],status:states[r[3]],image_count:r[4]??undefined,prefix_group:r[5]?"g"+r[5]:undefined,
        admitted:r[6],first_output:r[7],duration:r[8],retry:r[9],session:r[10],turn:r[11],tool:r[12],cached:r[13],batch:r[14],queue:r[15]};
    })};
  }
  const events=!!data?.capture;
  if(events)data=gateway(data);
  if(!Array.isArray(data))data=[data];
  checked(data.length>0&&data.length<=100000,"请选择包含 1 到 100,000 条记录的窗口。");
  const ids=new Set();
  data.forEach((r,i)=>{
    const msg="第 "+(i+1)+" 条记录";
    checked((events||fields(r,columns))&&(r.arrival_ms===undefined||whole(r.arrival_ms)),msg+"只允许指定的列，时间须为非负整数。不要提交请求正文、IP、账号或密钥。");
    checked((r.status===undefined||states.includes(r.status)||events&&r.status==="pending")&&
      (r.input_tokens!==undefined||r.output_tokens!==undefined||r.arrival_ms!==undefined||r.status||r.image_count!=null||r.prefix_group!=null||events)&&
      ["input_tokens","output_tokens","image_count"].every(k=>r[k]===undefined||whole(r[k])),msg+"请核实状态和 token 数。至少提供一项指标。");
    if("request_id" in r){
      checked(code(r.request_id)&&!ids.has(r.request_id),msg+"应使用采集器生成的不重复随机编号，或去掉该列。");ids.add(r.request_id);
    }
    if("prefix_group" in r)checked(typeof r.prefix_group==="string"&&/^g[1-9]\d{0,8}$/.test(r.prefix_group),msg+"请使用采集器生成的匿名共享组。");
    if("prefix_evidence" in r)checked(fields(r.prefix_evidence,["domain","replica","prefix_tokens","unit_tokens","ready_ms","until_ms","hit_tokens"])&&Object.values(r.prefix_evidence).every(whole),msg+"请核实前缀证据。");
  });
  return {data,events};
}
const num=n=>n.toLocaleString("zh-CN",{maximumFractionDigits:2});
const samples={
  requests:[80,6900,1800,70,85,6500,2100,95,75,2000,8800,112].map((input_tokens,i)=>({
    arrival_ms:[0,100,120,400,500,1300,1390,1420,2600,3200,6000,6020][i],input_tokens,output_tokens:[21,74,95,50,41,110,75,24,35,83,106,43][i],status:"completed"}))
};
let previous=null;
export function traffic(root){
  root.innerHTML='<section class="portal-form"><h1>分析流量</h1><div class="collect"></div>'+
    '<div class="site-line"><label>已有文件？选择脱敏 JSON、JSONL 或 CSV（最多 8 MiB）<input id="trace" type="file" accept=".json,.jsonl,.ndjson,.csv,.txt"></label>'+
    '<button id="demo" class="minor">用 12 条示例看结果</button></div>'+
    '<details><summary>已有请求日志？查看格式或粘贴</summary><p>支持 arrival_ms（相对毫秒）、input_tokens、output_tokens、status、image_count、匿名 prefix_group。可只给长度。需要更多列时，在上面选择「使用已有日志」生成脱敏代码。</p>'+
    '<button id="csv" class="minor">下载 CSV 示例</button><textarea rows="4" aria-label="匿名请求" maxlength="200000"></textarea><button id="paste">分析粘贴内容</button></details>'+
    '<div class="portal-output" aria-live="polite"></div></section>';
  const $=s=>root.querySelector(s),file=$("#trace"),paste=$("textarea"),out=$(".portal-output");
  let revision=0;
  const stop=collect($(".collect"),text=>{clear();show(text);});
  function clear(){stop();revision++;previous=null;forgetTrace();out.replaceChildren();paste.value="";file.value="";}
  async function show(text,example=false){
    const version=revision;
    try{
      const trace=readTrace(text),{data,events,layer}=trace;
      const series=new Map(),get=key=>data.map(row=>row[key]).filter(Number.isFinite);
      for(const row of data){
        if(!Number.isFinite(row.arrival_ms))continue;
        const sec=Math.floor(row.arrival_ms/1000);
        const b=series.get(sec)||{sec,n:0,tokens:0};
        b.n++;b.tokens+=row.input_tokens??0;
        checked(Number.isSafeInteger(b.tokens),"输入量过大，请分段分析。");
        series.set(sec,b);
      }
      const peak=key=>[...series.values()].sort((a,b)=>b[key]-a[key]||a.sec-b.sec)[0];
      const r=peak("n"),t=peak("tokens"),known=get("input_tokens"),complete=known.length===data.length;
      const timed=get("arrival_ms").length;
      const cards=[];
      function metric(k,v){cards.push('<div><span>'+esc(k)+'</span><strong>'+esc(v)+'</strong></div>');}
      function middle(k,field,unit){
        const values=get(field);
        if(values.length)metric(k+"中位数"+(values.length===data.length?"":"（"+values.length+" 条）"),num(median(values))+" "+unit);
      }
      metric("请求记录",num(data.length)+" 条");if(r)metric("每秒记录数最高",num(r.n)+" 条");
      middle("输入长度","input_tokens","token");middle("输出长度","output_tokens","token");
      const ended=data.filter(x=>x.status&&x.status!=="pending"),failed=ended.filter(x=>x.status!=="completed").length;
      if(get("image_count").length)metric("带图请求",data.filter(x=>x.image_count>0).length+" / "+get("image_count").length+" 条已统计");
      const groups=data.filter(x=>x.prefix_group).map(x=>x.prefix_group);
      if(groups.length)metric("共享前缀分组",new Set(groups).size+" 组");
      middle("等待接入","admitted","ms");middle("首字延迟","first_output","ms");middle("处理时间","duration","ms");
      if(get("retry").length)metric("重试请求",data.filter(x=>x.retry>0).length+" 条");
      if(layer===2){metric("会话数",new Set(get("session")).size+" 个");metric("会话总轮数",new Set(data.map(x=>x.session+"-"+x.turn)).size+" 轮");}
      middle("工具耗时","tool","ms");middle("首个有效内容耗时","first_ms","ms");middle("总耗时","end_ms","ms");
      const when=b=>b.sec+" 到 "+(b.sec+1)+" 秒";
      let text1=r?when(r)+"内记录了 "+r.n+" 条请求。":"没有到达时间，仅统计已提供的指标。";
      if(timed&&timed<data.length)text1+="有 "+(data.length-timed)+" 条缺少到达时间，不能判断完整节奏。";
      else if(timed&&complete)text1+=r.tokens===t.tokens?"这段时间输入量也最大，共 "+num(t.tokens)+" token。":
        "输入量最大的是 "+when(t)+"，共 "+num(t.tokens)+" token。两次高峰要分开看。";
      else if(timed)text1+="有 "+(data.length-known.length)+" 条没记录输入长度，无法确定输入量高峰。";
      if(ended.length)text1+=" 已结束 "+ended.length+" 条，成功 "+(ended.length-failed)+" 条。";
      if(example)text1+="这批示例混合了短问题和长文档。只模拟每秒请求数会漏掉长文档带来的输入压力。";
      out.innerHTML='<div class="site-line outcome-heading"><h2>'+(example?'示例分析':'分析结果')+'</h2><button id="clear-trace" class="minor">清除本次流量</button></div><p>'+text1+'</p>'+
        '<div class="site-grid">'+cards.join("")+'</div>'+analyzeSelected(trace)+
        (failed||ended.length&&ended.length<data.length?'<p>'+failed+' 条未成功，'+(data.length-ended.length)+' 条未记录终态或尚未结束。</p>':'');
      $("#clear-trace").onclick=clear;
      const blocker=events||layer===2||layer===1?"存在调用关系或网关事件":textReplayBlocker(data);
      let pools=workspace.studioSnapshot.length_pair.sources;
      previous={text,example,pasted:paste.value===text};
      const hosted=!example&&!blocker&&complete&&location.origin==="https://workbench.sage.org.ai";
      if(hosted){
        // Fetch only site capabilities. No trace or chosen field goes into this request.
        try {
          const res=await fetch("/api/workloads/v1/sources",{cache:"no-store",credentials:"same-origin",redirect:"error",signal:AbortSignal.timeout(6000)});
          if(!res.ok)throw Error();
          const {sources}=await res.json();
          pools=Object.fromEntries(Object.entries(pools).filter(([id])=>sources.includes(id)));
        }catch{
          if(version!==revision||!out.isConnected)return;
          out.insertAdjacentHTML("beforeend","<p>分析已完成。暂时无法读取站点可用的材料，请登录后重试。</p>");
          return;
        }
        if(version!==revision||!out.isConnected)return;
      }
      const mix=!blocker&&complete&&suggestMix(data,pools);
      if(mix){
        const card=document.createElement("section");card.className="private-profile";
        const timeline=timed===data.length?alignment(data,mix.selected):null;
        card.innerHTML='<h3>用哪些公开数据可以重现这样的输入？</h3>'+
          '<div class="abc-pools">'+mix.selected.map(({key,n,lo,hi,cost},i)=>
            '<div><b>'+esc(key)+'</b><strong>'+n+' 条 · '+num(100*n/data.length)+'%</strong><span>筛选范围 '+num(lo)+'–'+num(hi)+' token</span>'+(cost>1?'<small>可选材料长度偏差较大</small>':'')+'</div>').join("")+'</div>'+
          '<p>按长度分组，从公开数据中选相近的请求。只复现输入长度'+(timeline?'和到达节奏':'分布')+'，不恢复原文或回答。</p><div class="site-line"></div>';
        const button=document.createElement("button");button.className="change-pools";
        button.textContent=timeline?"按原来的节奏构造负载":"用这个配比构造负载";
        button.onclick=()=>useSpec(mix.spec,timeline?"已保留请求间隔。":"已按长度选材，请设置发送速度。",timeline?{timeline,example}:null);
        card.querySelector(".site-line").append(button);
        if(timeline&&!example){
          const save=document.createElement("button");save.className="minor";save.textContent="保存服务器构造用的时间与长度";
          save.onclick=()=>download("trace.json",JSON.stringify(data.map(({arrival_ms,input_tokens})=>({arrival_ms,input_tokens}))));
          card.querySelector(".site-line").append(save);
        }
        out.append(card);
      }else if(hosted){
        out.insertAdjacentHTML("beforeend","<p>已开放的数据中没有足够的匹配样本，无法按本批长度和数量构造。原始请求未上传。</p>");
      }else if(blocker){
        const p=document.createElement("p");
        p.textContent=blocker+"，不能按独立文本复现。仍可查看本批统计，请按原任务类型设计对照。";
        out.append(p);
      }
      if(!complete){
        const hint=document.createElement("p");
        hint.textContent="若要匹配公开负载，请补齐输入长度。";
        out.append(hint);
      }else if(timed!==data.length&&mix){
        const hint=document.createElement("p");
        hint.textContent="要按业务原来的节奏构造，请为每条请求补充同一时钟下的到达时间。";
        out.append(hint);
      }
      out.scrollIntoView({block:"start",behavior:"instant"});
    }catch(e){out.textContent=e.message;out.scrollIntoView({block:"center"});}
  }
  $("#csv").onclick=()=>download("traffic.csv","arrival_ms,input_tokens,output_tokens,status\n0,100,24,completed\n200,200,46,completed\n","text/csv");
  $("#demo").onclick=()=>{clear();show(JSON.stringify(samples.requests),true);};
  paste.oninput=()=>{previous=null;stop();forgetTrace();revision++;file.value="";out.replaceChildren();};
  $("#paste").onclick=()=>{stop();previous=null;forgetTrace();revision++;file.value="";show(paste.value);};
  file.onchange=async()=>{
    const f=file.files[0];if(!f)return;
    clear();const id=revision;
    if(f.size>maxBytes){out.textContent="文件超过 8 MiB，请先截取有效窗口。";return;}
    try{const text=await f.text();if(id===revision&&root.contains(out))show(text);}
    catch{if(id===revision)out.textContent="文件读取失败，请重新选择。";}
  };
  if(previous){
    if(previous.pasted){paste.value=previous.text;paste.closest("details").open=true;}
    show(previous.text,previous.example);
  }
}
