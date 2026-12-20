import {esc} from "./shared.js";

const KEY="workload.experiment.timeline.2:";
const OFFICE="https://workbench.sage.org.ai";
const live=()=>location.origin===OFFICE;
const hex=(v,n=64)=>typeof v==="string"&&v.length===n&&/^[0-9a-f]+$/.test(v);
const eligible=key=>hex(key,32);
const ensure=(v,s="记录字段或计数不一致，请选用原始文件。")=>{if(!v)throw Error(s);};
const metric=n=>Number.isFinite(n)?n.toLocaleString("zh-CN",{maximumFractionDigits:2}):"未知";
const epoch=n=>new Date(n).toLocaleString("zh-CN",{hour12:false});
const code=x=>String(x||"").slice(0,8);
const MAX=8388608;
const kinds={single:"单次运行",optimization:"MOD 开关对照",implementation:"实现对照",load:"负载对照",interaction:"交互实验"};
const active=new Map();
const channel=()=>window.Studio?.research?.db?.()||window.studioSnapshot;

export function checkRecord(r){
  ensure(r&&Object.getPrototypeOf(r)===Object.prototype);
  const fields="version study run config plan inputs environment conditions result arm mod group planned success correct ttft_ms tpot_ms tail_ms output_tokens elapsed_ns".split(" ");
  ensure(Object.keys(r).length===fields.length&&fields.every(k=>Object.hasOwn(r,k))&&r.version===1);
  ensure(eligible(r.study)&&eligible(r.run)&&["config","plan","inputs","environment","conditions","result"].every(k=>hex(r[k])));
  ensure(typeof r.mod==="string"&&/^[a-z0-9-]{1,128}$/.test(r.mod)&&["off","on"].includes(r.arm)&&!(r.mod==="baseline"&&r.arm==="on"));
  ensure(r.group===null||typeof r.group==="string"&&/^[a-zA-Z0-9_.-]{1,128}$/.test(r.group));
  const count=(v,max)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
  ensure(count(r.planned,5000)&&r.planned&&count(r.success,r.planned)&&(r.correct===null||count(r.correct,r.success)));
  ensure(count(r.output_tokens,1e12)&&count(r.elapsed_ns,Number.MAX_SAFE_INTEGER)&&(!r.output_tokens||r.elapsed_ns>0));
  const times=[r.ttft_ms,r.tail_ms,r.tpot_ms];
  ensure(times.every(v=>v===null||Number.isFinite(v)&&v>=0&&v<=1e12));
  ensure(r.success?r.ttft_ms!==null&&r.tail_ms!==null:!r.output_tokens&&times.every(n=>n===null));
  return r;
}

function compact(report,plan){
  const ok=report.rows.filter(r=>r[8]==="ok"), sent=report.rows.filter(r=>r[2]!=null);
  const pct=(numbers,p)=>{
    if(!numbers.length)return null;
    const v=numbers.sort((x,y)=>x-y)[Math.ceil(p*numbers.length)-1];
    return Number((v/1e6).toFixed(4));
  };
  return checkRecord({
    version:1,study:report.study||plan?.study||report.run,run:report.run,config:report.config,plan:report.plan,
    inputs:report.inputs,environment:report.environment,conditions:report.conditions,result:report.result_sha256,
    arm:report.arm,mod:report.mod,group:report.group,planned:report.rows.length,success:ok.length,
    correct:report.score?(report.score.outcomes.correct??0):null,
    ttft_ms:pct(ok.map(r=>r[3]-r[2]),.5),tail_ms:pct(ok.map(r=>r[5]-r[2]),.95),
    tpot_ms:pct(ok.filter(r=>r[6]>1&&r[4]!=null).map(r=>(r[4]-r[3])/(r[6]-1)),.5),
    output_tokens:ok.reduce((n,r)=>n+r[6],0),
    elapsed_ns:sent.length?Math.max(...sent.map(r=>r[5]))-Math.min(...sent.map(r=>r[2])):0
  });
}
export async function readReceived(file){
  ensure(file.size>0&&file.size<=MAX,"请选用 8 MiB 以内的原始记录。");
  const doc=JSON.parse(await file.text());
  if(typeof doc?.payload==="string"){
    const r=await window.Studio.experiment.readReport(file);
    ensure(r.inputs&&r.environment,"早期报告仅支持下方的详细比较，缺少环境信息，无法回传。");
    return compact(r);
  }
  ensure(typeof doc?.receipt==="string"&&doc.receipt.length<=4096&&hex(doc.digest));
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(doc.receipt));
  ensure(Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,"0")).join("")===doc.digest,"记录摘要不一致，已拒绝。");
  return checkRecord(JSON.parse(doc.receipt));
}

function store(id,entry){
  active.set(id,entry);
  try{localStorage.setItem(KEY+id,JSON.stringify(entry));return true;}catch{return false;}
}
function entries(){
  const data=new Map();
  try{
    for(let i=0;i<localStorage.length;i++){
      const k=localStorage.key(i);
      if(!k?.startsWith(KEY))continue;
      try{
        const d=JSON.parse(localStorage.getItem(k));
        if(d?.record)checkRecord(d.record);
        if(d?.plan&&!eligible(d.plan.study))continue;
        if(d?.record||d?.plan)data.set(k.slice(KEY.length),d);
      }catch{continue;}
    }
  }catch{}
  return new Map([...data,...active]);
}

export function remember(intent){
  if(!eligible(intent?.study)||!intent.steps?.length)return false;
  const plan={study:intent.study,config:intent.config,kind:intent.kind,steps:intent.steps.map(x=>({
    label:x.label,mod:x.mod,group:x.group,arm:x.arm
  }))};
  if(intent.recipe?.pool)plan.pool=intent.recipe.pool;
  if(/^#instances\/detail\/[a-zA-Z0-9_.%/-]+$/.test(intent.route))plan.route=intent.route;
  const id="p-"+plan.study,old=entries().get(id);
  return store(id,{when:old?.when||Date.now(),plan});
}
// The terminal and browser may round a half-way point differently.
function equivalent(a,b){
  return Object.keys(a).every(k=>a[k]===b[k]||
    k.endsWith("_ms")&&a[k]!==null&&b[k]!==null&&Math.abs(a[k]-b[k])<=0.000100001);
}
function keep(r){
  const list=entries(),plan=list.get("p-"+r.study)?.plan;
  if(plan)ensure((!plan.config||plan.config===r.config)&&plan.steps.some(x=>x.group===r.group&&x.arm===r.arm&&x.mod===r.mod),
    "该报告与生成命令时的负载组或 MOD 不符。");
  const id="r-"+r.run,old=list.get(id);
  if(old){
    ensure(equivalent(r,old.record),"同一次运行已有不同结果，保留原记录。");
    r=old.record;
  }
  return store(id,{when:old?.when||Date.now(),record:r});
}
export function observed(reports,plan,card){
  const feedback=card.closest(".notebook")?.querySelector(".record-message");
  let saved=true;
  try{
    for(const report of reports){
      if(!report.inputs||!report.environment)continue;
      saved=keep(compact(report,plan))&&saved;
    }
    if(feedback)feedback.textContent=saved?"已核对并在本机记录可识别的报告。":"浏览器存储不可用，摘要仅在本次页面内保留。";
    document.dispatchEvent(new Event("studio:refresh-receipts"));
  }catch(e){if(feedback)feedback.textContent=e.message;}
}

const request=async(path,body,session,method=body?"POST":"GET")=>{
  const headers={};
  if(body){
    ensure(session?.csrf_token,"请先登录研报站。");
    headers["Content-Type"]="application/json";
    headers["X-CSRF-Token"]=session.csrf_token;
  }
  const res=await fetch(path,{method,headers,body:body?JSON.stringify(body):undefined,credentials:"same-origin",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000)});
  if(!res.ok)throw Error(({401:"请先登录研报站，再刷新记录。",403:"该账号无权操作或登录状态已变化，请重新登录。",404:"站点还未提供记录服务。",409:"该运行已登记，内容冲突或接收链接已被使用。",422:"记录格式或统计不符。",429:"已达到本次接收上限。"})[res.status]||"暂时无法核实回传状态，请刷新列表。");
  return res.json();
};
const service="/api/workloads/v1/";
const msg=e=>e instanceof TypeError||e instanceof DOMException?"连接未确认。请刷新记录，勿重复执行实验。":e.message;
let lookup;
function index(){
  if(!lookup){
    lookup=new Map();
    for(const r of window.Studio.instanceFinder.entries){
      const id=window.Studio.workloads.configId(r);
      if(!lookup.has(id))lookup.set(id,r);
    }
  }
  return lookup;
}
function nameOf(mod){
  return mod==="baseline"?"基线":channel().mod_routes.rows.find(m=>m.id===mod)?.name||mod;
}
function info(rec){
  const value=rec.record||rec.plan;
  const config=value.config, item=index().get(config);
  const label=rec.plan?.pool||item?.sources?.join(" + ")||"自定义负载";
  const purpose=channel().mod_routes.config_uses[config]?.[0];
  const method=item?window.Studio.workloadMethod(item):"";
  return {name:[label,method||purpose].filter(Boolean).join(" · "),href:item?window.Studio.workloads.anchor(item):""};
}
function rowContent(row){
  const r=row.record;
  if(!r)return row.plan.steps.map(s=>'<p>'+esc(s.label)+'</p>').join("");
  return '<div class="record-stats">'+[
    ["成功 / 计划", r.success+" / "+r.planned],
    ["首字中位数",r.ttft_ms==null?"未知":metric(r.ttft_ms)+" ms"],
    ["输出吞吐",r.elapsed_ns?metric(r.output_tokens*1e9/r.elapsed_ns)+" token/s":"未知"],
    ["正确率",r.correct==null?"未评分":metric(100*r.correct/r.planned)+"%"]
  ].map(([k,v])=>'<div><small>'+k+'</small><b>'+v+'</b></div>').join("")+'</div>'+
    '<p>端到端 P95 '+metric(r.tail_ms)+' ms　逐 token 中位数 '+metric(r.tpot_ms)+' ms</p>'+
    '<p>摘要未核实机制触发，不进入实测排名。'+(r.success<r.planned?"有未成功请求，延迟仅统计成功请求。":"")+'</p>';
}

let detach;
export function timeline(parent,challenge=null){
  detach?.();
  const root=document.createElement("section");root.className="records-list";parent.append(root);
  root.innerHTML='<div class="transfer" hidden></div>'+
    '<div class="bar"><div class="site-line"><label class="import-label">导入实验结果<input type="file" multiple accept=".json" aria-label="导入报告或记录"></label>'+
    '<button class="minor refresh">刷新</button><button class="minor reviewers" hidden>查看组员回传</button></div>'+
    '<label class="search-records"><span>搜索记录</span><input type="search" placeholder="负载、MOD 或实验编号"></label></div>'+
    '<p class="source-info"></p><p class="record-message" role="status"></p><div class="entries"></div><button class="minor more" hidden>显示更多</button>';
  const $=s=>root.querySelector(s),out=$(".entries"),message=$(".record-message"),input=$("input[type=file]");
  let remote=[],session=null,review=false,cursor=null,limit=30,rev=0;
  const update=()=>{if(root.isConnected)paint();else detach?.();};
  document.addEventListener("studio:refresh-receipts",update);
  const sync=e=>{
    if(e.key===null)active.clear();
    else if(e.key.startsWith(KEY))active.delete(e.key.slice(KEY.length));
    else return;
    update();
  };
  window.addEventListener("storage",sync);
  detach=()=>{document.removeEventListener("studio:refresh-receipts",update);window.removeEventListener("storage",sync);};
  function paint(){
    const rows=new Map(review?[]:entries());
    for(const x of remote){
      const r=checkRecord(x.receipt),id=review?"team-"+x.sequence:"r-"+r.run;
      const old=rows.get(id);
      rows.set(id,{record:r,when:x.saved_ms,cloud:true,mine:x.mine,local:!!old,conflict:!!old&&!equivalent(old.record,r)});
    }
    const plans=new Map(),returned=new Map();
    for(const item of rows.values()){
      if(item.plan)plans.set(item.plan.study,item.plan);
      if(item.record){
        const k=item.record.study;
        if(!returned.has(k))returned.set(k,new Set());
        const r=item.record;
        returned.get(k).add(JSON.stringify([r.group,r.arm,r.mod]));
      }
    }
    out.replaceChildren();
    const keyword=$("input[type=search]").value.trim().toLowerCase();
    let count=0;
    for(const [id,item] of [...rows].sort((a,b)=>b[1].when-a[1].when)){
      const r=item.record,plan=r?plans.get(r.study):item.plan;
      if(!r&&returned.has(plan.study))continue;
      const meta=info({...item,plan}),study=r?.study||plan.study;
      const mod=r?nameOf(r.mod)+(r.mod==="baseline"?"":r.arm==="on"?" · 开启":" · 关闭"):
        [...new Set(plan.steps.map(x=>nameOf(x.mod)))].join(" / ");
      if(keyword&&![meta.name,mod,study,r?.run,r?.config,plan?.config,r?.group,r?.mod].some(x=>x?.toLowerCase().includes(keyword)))continue;
      if(++count>limit)continue;
      const state=!r?"已生成命令":item.conflict?"摘要不一致":item.cloud?"已回传":"仅本机";
      const progress=plan?(returned.get(study)?.size||0)+" / "+plan.steps.length+" 组":"";
      const date=epoch(item.when);
      const card=document.createElement("details");card.className="run-card";
      card.innerHTML='<summary><span class="run-status">'+state+'</span><span><b>'+esc(meta.name)+'</b><span class="run-sub">'+esc(mod)+
        (r?'　'+r.success+' / '+r.planned+' 成功':'　'+esc(kinds[plan.kind]||"实验计划"))+'</span></span><span class="run-side">'+esc(date)+'<span class="run-sub">'+(progress?esc(progress)+' · ':"")+esc(code(study))+'</span></span></summary>'+
        '<div class="record-info">'+rowContent(item)+'<p>实验编号 <code>'+esc(study)+'</code></p>'+
        (r?'<p>运行编号 <code>'+esc(r.run)+'</code>　'+esc(r.group||"自定义组")+'</p>':'')+
        '<div class="site-line">'+(meta.href?'<a href="'+esc(meta.href)+'">查看对应负载 →</a>':"")+
        (!item.cloud&&r&&live()?'<button class="publish">回传这条记录</button>':"")+
        (item.cloud&&item.mine?'<button class="minor withdraw-remote">撤回站内记录</button>':"")+
        (!item.cloud?'<button class="minor remove">移除本地记录</button>':"")+'</div></div>';
      const publish=card.querySelector(".publish");
      if(publish)publish.onclick=async()=>{
        if(!confirm("回传本条摘要给研报站本人及指定审核人？只发送配置和运行摘要、组别、MOD 与统计，不包含提示词、回答和逐请求明细。"))return;
        publish.disabled=true;
        try{
          const login=await request("/api/session");
          ensure(login.member?.user_id&&login.member?.user_id===session?.member?.user_id,"账号已变更，请先刷新记录。");
          await request(service+"records",r,login);message.textContent="已收到站内保存确认。";await refresh();
        }catch(e){message.textContent=msg(e);publish.disabled=false;}
      };
      const withdraw=card.querySelector(".withdraw-remote");
      if(withdraw)withdraw.onclick=async()=>{
        if(!confirm("从研报站撤回这份摘要？本机原件将保留。"))return;
        withdraw.disabled=true;
        try{await request(service+"records/"+r.run,{},session,"DELETE");message.textContent="已撤回。";await refresh();}
        catch(e){message.textContent=msg(e);withdraw.disabled=false;}
      };
      const remove=card.querySelector(".remove");
      if(remove)remove.onclick=()=>{
        if(!confirm("只从这个浏览器移除此条记录？服务器原件和回传结果不受影响。"))return;
        try{localStorage.removeItem(KEY+id);active.delete(id);paint();}catch{message.textContent="本机存储不可用。";}
      };
      out.append(card);
    }
    if(!count)out.textContent=keyword?"未找到匹配记录。":review?"暂时没有回传记录。":"暂无记录。在负载详情或构造页查看、复制实验命令时会自动记下方案。已有结果可直接导入。";
    $(".more").hidden=count<=limit&&!cursor;
  }
  async function refresh(more=false){
    if(!live()){
      $(".source-info").textContent="当前为本机记录。导入文件只保存在此浏览器。登录研报主站后可选择回传。";paint();return;
    }
    const ticket=++rev;
    if(!more){remote=[];cursor=null;limit=30;paint();}
    try{
      const user=await request("/api/session");
      if(ticket!==rev||!root.isConnected)return;
      if(user.member?.user_id!==session?.member?.user_id){remote=[];cursor=null;}
      session=user;
      const url=service+"records?review="+review+(cursor?"&before="+cursor:"");
      const page=await request(url);
      if(ticket!==rev||!root.isConnected)return;
      ensure(Array.isArray(page.items)&&page.items.every(x=>checkRecord(x.receipt)));
      remote.push(...page.items);cursor=page.before;
      $(".reviewers").hidden=!page.reviewer;
      $(".source-info").textContent=review?"指定审核人视图 · 仅显示成员主动回传的摘要。":"本机与本人回传的记录 · 只有主动确认的摘要可供指定审核人查看。";
    }catch(e){
      if(ticket!==rev)return;
      remote=[];session=null;cursor=null;review=false;$(".reviewers").hidden=true;
      $(".source-info").textContent=msg(e)+" 目前只显示本机记录。";
    }
    paint();
  }
  $(".refresh").onclick=()=>refresh();
  $(".more").onclick=()=>{limit+=50;if(cursor)refresh(true);else paint();};
  $(".reviewers").onclick=()=>{
    review=!review;$(".reviewers").textContent=review?"返回我的记录":"查看组员回传";refresh();
  };
  $("input[type=search]").oninput=paint;
  input.onchange=async()=>{
    const files=[...input.files];input.value="";if(!files.length)return;
    input.disabled=true;message.textContent="正在核对…";
    try{
      ensure(files.length<=12&&files.reduce((a,b)=>a+b.size,0)<=32*1024*1024,"每次最多选择 12 份，合计不超过 32 MiB。");
      const list=await Promise.all(files.map(readReceived));let saved=true;
      for(const r of list)saved=keep(r)&&saved;
      message.textContent=saved?"已在本机登记。相同运行自动去重，未上传。":"浏览器存储不可用，记录仅在当前页面保留。";
    }catch(e){message.textContent=e instanceof SyntaxError?"无法读取文件，请选择 studio-record.json 或 studio-report.json。":msg(e);}
    finally{input.disabled=false;paint();}
  };
  if(hex(challenge)){
    const pane=$(".transfer");pane.hidden=false;
    history.replaceState(null,"","#runs");
    pane.innerHTML='<b>接收服务器刚刚生成的实验摘要？</b><p>只接受你自己刚运行的命令。保存后仅本人和指定审核人可见，不进入实测榜。关闭页面或拒绝不会重新运行实验。</p>'+
      '<div class="site-line"><button class="take">确认回传</button><button class="minor decline">不回传</button></div><p role="status"></p>';
    const status=pane.querySelector("[role=status]");
    $(".decline").onclick=()=>{pane.hidden=true;message.textContent="未回传，记录仍在实验服务器。";};
    $(".take").onclick=async()=>{
      const accept=$(".take"),decline=$(".decline");
      accept.disabled=decline.disabled=true;
      try{
        ensure(live(),"请在研报主站登录后重新打开终端链接。");
        const login=await request("/api/session");ensure(login.member?.user_id,"请先登录研报站。");
        for(let i=0;i<65&&pane.isConnected;i++){
          const result=await request(service+"accept",{challenge},login);
          if(result.state==="saved"){pane.hidden=true;message.textContent="研报站已保存本次记录。";await refresh();return;}
          status.textContent="正在等待终端发送摘要，请保留本页。";
          await new Promise(resolve=>setTimeout(resolve,1800));
        }
        status.textContent="接收已超时。请刷新核对或从服务器导入记录，勿重复推理。";
      }catch(e){status.textContent=msg(e);accept.disabled=decline.disabled=false;}
    };
  }
  refresh();
}
