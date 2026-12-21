import {suggestMix,alignment} from "./local-profile.js";
import recorder from "./assets/capture_trace.py?raw";
import {download,localGuide,esc} from "./shared.js";
import {links} from "./bridge.js";
import {reproduce} from "./analysis.js";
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
  if(/^(?:arrival_ms|request_id|input_tokens|status|output_tokens|image_count),/.test(rows[0])){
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
  const events=!!data?.capture;
  if(events)data=gateway(data);
  if(!Array.isArray(data))data=[data];
  checked(data.length>0&&data.length<=100000,"请选择包含 1 到 100,000 条记录的窗口。");
  const ids=new Set();
  data.forEach((r,i)=>{
    const msg="第 "+(i+1)+" 条记录";
    checked((events||fields(r,columns))&&whole(r.arrival_ms),msg+"含非白名单字段或缺少非负整数 arrival_ms。不要提交请求正文、IP、账号或密钥。");
    checked((r.status===undefined||states.includes(r.status)||events&&r.status==="pending")&&
      (r.input_tokens!==undefined||r.status&&r.status!=="completed"||events)&&
      ["input_tokens","output_tokens","image_count"].every(k=>r[k]===undefined||whole(r[k])),msg+"请核实状态和 token 数。完成的普通请求应填 input_tokens。");
    if("request_id" in r){
      checked(code(r.request_id)&&!ids.has(r.request_id),msg+"应使用采集器生成的不重复随机编号，或去掉该列。");ids.add(r.request_id);
    }
    if("prefix_group" in r)checked(typeof r.prefix_group==="string"&&/^g[1-9]\d{0,8}$/.test(r.prefix_group),msg+"请使用采集器生成的匿名共享组。");
    if("prefix_evidence" in r)checked(fields(r.prefix_evidence,["domain","replica","prefix_tokens","unit_tokens","ready_ms","until_ms","hit_tokens"])&&Object.values(r.prefix_evidence).every(whole),msg+"请核实前缀证据。");
  });
  return {data,events};
}
const q=(v,k)=>v.length?v.slice().sort((a,b)=>a-b)[Math.ceil(v.length*k)-1]:null;
const num=n=>n==null?"未知":n.toLocaleString("zh-CN");
// Keep validated anonymous input only in this tab's memory.
let previous=null;
export function traffic(root,mode){
  root.innerHTML='<section class="portal-form"><h1>分析流量</h1><p>从实际请求中找出忙在哪里。比较请求最密的一秒和输入量最大的一秒，再决定要复测的负载。</p>'+
    links([["report/sessions","多轮会话"],["report/agent","Agent 调用链"],["growth/self","业务预测"]])+
    '<div class="site-line"><button id="demo">先看示例结果</button><a href="#recipe">直接构造负载 →</a><button id="clear-trace" class="minor">清除本次流量</button></div>'+
    '<h2>1　采集哪些数据</h2><p>已有匿名日志可直接导入。每条记录给出从同一起点算起的到达时间 <code>arrival_ms</code> 和输入长度 <code>input_tokens</code>。时间单位为毫秒，长度单位为 token。</p>'+
    '<div class="site-line"><button id="collector">下载 Python 采集器</button><button class="minor" id="csv">下载 CSV 模板</button></div>'+
    '<details id="setup"><summary>没有现成日志？查看接入代码和操作步骤</summary>'+
    '<p>将 capture_trace.py 放到调用模型的 Python 程序旁。Python 3.9 以上，无需安装依赖。先运行以下命令，再把生成的 demo.jsonl 导入第 2 步试用。它只产生示例数据。</p>'+
    '<pre>python capture_trace.py --demo demo.jsonl</pre>'+
    '<p>在获准采集的环境中，每个进程、每份模型配置各建一个新文件。将现有调用放在 with 块里，按接口返回的实际用量填写。下面的 call_model 由你的代码提供。</p>'+
    '<pre>from capture_trace import Trace\nlog = Trace("traffic.jsonl")\ntry:\n    for request in requests:\n        with log.request() as row:\n            response = call_model(request)\n            row["input_tokens"] = response.usage.prompt_tokens\n            row["output_tokens"] = response.usage.completion_tokens\nfinally:\n    log.close()</pre>'+
    '<p>流式请求需在块内读完并取实际用量。采集器会记录异常状态。可选字段包括 output_tokens（实际输出）、image_count（图片数）、status（终态）、prefix_group（匿名共享组）。未知值请省略。</p>'+
    '<p>想量首字延迟时，用同一脚本中的 GatewayTrace，在网关入口和首块真正发出时分别打点。仅有请求总时长推不出首字延迟。</p>'+
    '<pre>from capture_trace import GatewayTrace\ngw = GatewayTrace()\nkey = gw.begin(input_tokens=512)  # 换成实际数值\n# 发出第一个输出块时\ngw.mark(key, "first_output")\n# 完成时，失败则改为 failed 或 timeout\ngw.mark(key, "completed", output_tokens=36)\n# 等待收尾并确认有权保存后\ngw.save("gateway.json", authorized=True, limit_ms=1000)</pre></details>'+
    '<h2>2　导入脱敏文件</h2><p>在业务环境检查并去掉正文、账号、地址和密钥。按允许的方式把脱敏文件带到当前电脑，选择文件即可分析。所有数据只在当前标签页处理，不上传，分析结果仅留在内存，刷新或清除后丢弃。不能带出内网的文件请留在本地工作台。</p>'+
    '<code>{"arrival_ms":1200,"input_tokens":512,"output_tokens":36}</code>'+
    '<label>选择 JSONL、JSON 或 CSV 文件（最多 8 MiB）<input id="trace" type="file" accept=".jsonl,.ndjson,.json,.txt,.csv"></label>'+
    '<details><summary>或粘贴匿名请求</summary><textarea rows="4" maxlength="200000" aria-label="匿名请求"></textarea><button id="paste">分析粘贴内容</button></details>'+
    '<div class="portal-output" aria-live="polite"></div>'+localGuide(mode==="analysis"?"analysis":"report","在内网做会话、Agent 时序和保真对照")+'</section>';
  const $=s=>root.querySelector(s),file=$("#trace"),out=$(".portal-output");
  $("#csv").onclick=()=>download("traffic.csv","arrival_ms,input_tokens,output_tokens,status\n0,512,36,completed\n1200,128,,timeout\n","text/csv");
  $("#collector").onclick=()=>download("capture_trace.py",recorder,"text/plain");
  let revision=0;
  function show(text,example=false){
    try{
      const {data,events}=readTrace(text),bins=new Map(),known=[],outputs=[],waits=[],groups=new Map();
      let failed=0,images=0;
      for(const r of data){
        const sec=Math.floor(r.arrival_ms/1000),bin=bins.get(sec)||{sec,n:0,tokens:0,count:0};
        bin.n++;
        if(r.input_tokens!=null){known.push(r.input_tokens);bin.tokens+=r.input_tokens;bin.count++;}
        checked(Number.isSafeInteger(bin.tokens),"累计输入量过大，请缩小窗口。");
        if(r.output_tokens!=null)outputs.push(r.output_tokens);
        if(r.first_output!=null)waits.push(r.first_output);
        if(r.image_count>0)images++;
        if(r.status&&r.status!=="completed")failed++;
        if(r.prefix_group)groups.set(r.prefix_group,(groups.get(r.prefix_group)||0)+1);
        bins.set(sec,bin);
      }
      const peak=k=>[...bins.values()].sort((a,b)=>b[k]-a[k]||a.sec-b.sec)[0],r=peak("n"),t=peak("tokens");
      const same=[...bins.values()].some(x=>x.n===r.n&&x.tokens===t.tokens);
      const complete=known.length===data.length;
      const chart=[...bins.values()].sort((a,b)=>b.n-a.n||a.sec-b.sec).slice(0,5);
      if(!chart.includes(t))chart.push(t);
      out.innerHTML='<h2>3　'+(example?'示例 · ':'')+num(data.length)+' 次请求尝试，'+num(bins.size)+' 个有请求的秒窗</h2>'+
        '<div class="site-grid">'+[["请求最多",r.sec+" 秒 · "+r.n+" 条"],["已知输入量最大",known.length?t.sec+" 秒 · "+num(t.tokens)+" token":"未知"],
          ["输入长度 P50 / P95（最近秩）",num(q(known,.5))+" / "+num(q(known,.95))+" token"],["输出长度 P50 / P95（最近秩）",num(q(outputs,.5))+" / "+num(q(outputs,.95))+" token"]].map(([title,value])=>'<div>'+title+'<strong>'+value+'</strong></div>').join("")+'</div>'+
        '<p>输入有记录 '+known.length+' 条，输出有记录 '+outputs.length+' 条，标记失败或未结束 '+failed+' 条，明确有图 '+images+' 条。'+
        (groups.size?[...groups.values()].filter(x=>x>1).length+' 个共享组出现多次。仍需缓存命中计数。':'')+
        (events?'按尝试计数，含重试。'+waits.length+' 条记录到首块，首字 P95 为 '+num(q(waits,.95))+' ms。':'')+'</p>'+
        '<p>'+(complete?(same?"两个峰值有重合。先固定输入分布，改变发送速率，检查排队和首字延迟。":"两个峰值出现在不同窗口。建议分别复现密集请求与大输入量，在同一个服务上比较排队和首字延迟。"):"有请求缺少输入长度，无法判断两个峰值是否重合。请补采缺失的输入量。")+' 并列时展示最早窗口。</p>'+
        '<div class="bars"><strong>最密集的五个时间窗及输入峰值窗</strong>'+chart.sort((a,b)=>a.sec-b.sec).map(x=>'<div>'+x.sec+' 秒 <progress value="'+x.n+'" max="'+r.n+'"></progress> '+x.n+' 条 <progress value="'+x.tokens+'" max="'+(t.tokens||1)+'"></progress> '+(x.count?num(x.tokens):"未知")+' token</div>').join("")+'</div>'+
        '<p>只想测试最忙的一秒？可用 GSM8K 匀速施压，仅保留请求数。</p>'+
        '<div class="site-line"><button id="rebuild">按请求峰值构造负载</button><a href="#instances">选择实验负载 →</a> <a href="#catalog">查看优化方向 →</a></div>';
      const extra=document.createElement("details");
      extra.innerHTML="<summary>只测请求峰值</summary>";
      const row=out.querySelector("#rebuild").parentElement;
      extra.append(row.previousElementSibling,row);
      const mix=!events&&suggestMix(data,window.studioSnapshot.length_pair.sources);
      if(mix){
        const card=document.createElement("section");card.className="private-profile";
        const timeline=alignment(data,mix.selected);
        card.innerHTML="<h3>用公开材料组合相似负载</h3>"+
          '<div class="abc-pools">'+mix.selected.map(({key,n,lo,hi,available,cost},i)=>
            '<div><b>'+"ABC"[i]+" · "+esc(key)+'</b><strong>'+n+' 条 · '+(100*n/data.length).toFixed(1)+'%</strong><span>'+lo+'–'+hi+' token</span><small>范围内可选 '+available+' 条'+(cost>1?" · 长度偏差较大":"")+'</small></div>').join("")+'</div>'+
          '<p>在有长度索引的文本池中，联合比较各档的五个输入分位数。来源可以替换，业务语义、输出与共享关系还需另验。</p>'+
          '<div class="site-line"><button class="change-pools">调整配比与发送方式</button></div>';
        card.querySelector(".change-pools").onclick=()=>useSpec(mix.spec,"已按长度选材，当前使用合成时序。请调整发送计划。");
        if(timeline){
          const direct=document.createElement("button");
          direct.textContent="保留相对时刻并构造";
          direct.onclick=()=>useSpec(mix.spec,"时序已绑定。要改变配比或时间，请先解除绑定。",{timeline,example});
          card.querySelector(".site-line").prepend(direct);
        }else card.insertAdjacentHTML("beforeend","<p>保留原时刻请选取一周以内、最多 256 条独立文本请求。</p>");
        out.append(card);
      }
      reproduce(out,data,events,example);
      out.append(extra);
      forgetTrace();previous={text,example,pasted:paste.value===text};
      const rebuild=$("#rebuild");
      if(r.n>5000){rebuild.disabled=true;rebuild.textContent="超过 5,000 条，请选择更小的实验规模";}
      rebuild.onclick=()=>useSpec({mode:"pool_recipe",pool:"GSM8K",count:r.n,rate_rps:r.n,filters:{},seed:42,max_new_tokens:128,timing:"uniform"},
        (example?"示例流量":"匿名流量")+"的峰值为每秒 "+r.n+" 条。以 GSM8K 作为可替换的示例来源，按匀速近似。请另行核对分布。");
      out.scrollIntoView({block:"start",behavior:"instant"});
    }catch(e){out.textContent="请检查文件。"+e.message;}
  }
  const paste=$("textarea");
  paste.oninput=()=>{previous=null;forgetTrace();revision++;file.value="";out.replaceChildren();};
  const abc=document.createElement("button");
  abc.textContent="试用三组混合流量";abc.className="minor";$("#demo").after(abc);
  abc.onclick=()=>{
    revision++;file.value="";paste.value="";
    show(JSON.stringify([80,6900,1800,70,85,6500,2100,95,75,2000,8800,112].map((input_tokens,i)=>
      ({arrival_ms:[0,100,120,400,500,1300,1390,1420,2600,3200,6000,6020][i],input_tokens}))),true);
  };
  $("#demo").onclick=()=>{
    revision++;file.value="";paste.value="";
    show(JSON.stringify([64,128,64,4096].map((input_tokens,i)=>({arrival_ms:[0,100,300,1200][i],input_tokens}))),true);
  };
  $("#paste").onclick=()=>{previous=null;forgetTrace();revision++;file.value="";show(paste.value);};
  file.onchange=async()=>{
    previous=null;forgetTrace();const id=++revision,f=file.files[0];out.replaceChildren();paste.value="";
    if(!f)return;
    if(f.size>maxBytes){out.textContent="文件超过 8 MiB，请先截取有效窗口。";return;}
    try{const text=await f.text();if(id===revision&&root.contains(out))show(text);}
    catch{if(id===revision)out.textContent="文件读取失败，请重新选择。";}
  };
  $("#clear-trace").onclick=()=>{revision++;previous=null;forgetTrace();paste.value="";file.value="";out.replaceChildren();};
  if(previous){
    if(previous.pasted){paste.value=previous.text;paste.closest("details").open=true;}
    show(previous.text,previous.example);
  }
}
