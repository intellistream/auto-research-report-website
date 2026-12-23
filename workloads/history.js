import {workspace} from "./workspace-context.js";
import {esc} from "./shared.js";

const OFFICE="https://workbench.sage.org.ai";
const live=()=>location.origin===OFFICE;
const hex=(v,n=64)=>typeof v==="string"&&v.length===n&&/^[0-9a-f]+$/.test(v);
const eligible=key=>hex(key,32);
const ensure=(v,s="记录字段或计数不一致，请选用原始文件。")=>{if(!v)throw Error(s);};
const metric=n=>Number.isFinite(n)?n.toLocaleString("zh-CN",{maximumFractionDigits:2}):"未知";
const epoch=n=>new Date(n).toLocaleString("zh-CN",{hour12:false});
const code=x=>String(x||"").slice(0,8);
const MAX=8388608;
const channel=()=>workspace?.Studio?.research?.db?.()||workspace?.studioSnapshot;

export function checkRecord(r){
  ensure(r&&Object.getPrototypeOf(r)===Object.prototype);
  const fields="version study run config plan inputs environment conditions result arm mod group planned success correct ttft_ms tpot_ms tail_ms output_tokens elapsed_ns".split(" ");
  if(r.version===3)fields.push("diagnostic","at_limit","input_tokens");
  if(r.version>=2)fields.push("submitted","finished");
  if(Object.hasOwn(r,"goal")){
    ensure(r.version>=2&&typeof r.goal==="string"&&/^(success|correct|ttft|throughput|tail):[1-9][0-9]{0,8}$/.test(r.goal),"实验目标格式无效。");
    if(/^(success|correct):/.test(r.goal))ensure(+r.goal.split(":")[1]<=100,"百分比不能超过 100。");
    fields.push("goal");
  }
  ensure(Object.keys(r).length===fields.length&&fields.every(k=>Object.hasOwn(r,k))&&[1,2,3].includes(r.version));
  ensure(eligible(r.study)&&eligible(r.run)&&["config","plan","inputs","environment","conditions","result"].every(k=>hex(r[k])));
  ensure(typeof r.mod==="string"&&/^[a-z0-9-]{1,128}$/.test(r.mod)&&["off","on"].includes(r.arm)&&!(r.mod==="baseline"&&r.arm==="on"));
  ensure(r.group===null||typeof r.group==="string"&&/^[a-zA-Z0-9_.-]{1,128}$/.test(r.group));
  const count=(v,max)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
  ensure(count(r.planned,5000)&&r.planned&&count(r.success,r.planned)&&(r.correct===null||count(r.correct,r.success)));
  ensure(count(r.output_tokens,1e12)&&count(r.elapsed_ns,Number.MAX_SAFE_INTEGER)&&r.elapsed_ns>0);
  if(r.version===3){
    ensure(r.diagnostic==="prefill-1"&&count(r.at_limit,r.success)&&count(r.input_tokens,1048576*r.success)&&r.input_tokens>=r.success);
    ensure(r.correct===null&&r.tpot_ms===null&&r.output_tokens===r.success&&(!r.goal||/^(ttft|tail|success):/.test(r.goal)));
  }
  ensure(r.version>=2?r.submitted===r.planned&&r.finished===r.planned:r.success===r.planned,
    r.version===1?"旧摘要无法区分未发送和请求失败，请改用完整报告。":"有请求尚未发送或结束，请在本机核对详细报告。");
  ensure(r.output_tokens>=r.success);
  const times=[r.ttft_ms,r.tail_ms,r.tpot_ms];
  ensure(times.every(v=>v===null||Number.isFinite(v)&&v>=0&&v<=1e12));
  ensure(r.success?r.ttft_ms!==null&&r.tail_ms!==null:!r.output_tokens&&times.every(n=>n===null));
  // Receipts round to four decimal milliseconds. Every duration fits the run.
  ensure(times.every(v=>v===null||v*1e6<=r.elapsed_ns+51));
  if(r.success)ensure(r.ttft_ms<=r.tail_ms,"首字 P50 不能超过端到端 P95。");
  if(r.output_tokens===r.success)ensure(r.tpot_ms===null,"每次仅生成一个 token，不能计算逐 token 延迟。");
  return {...r,version:Math.max(2,r.version),submitted:r.planned,finished:r.planned};
}

function compact(report){
  const diagnostic=Object.hasOwn(report,"diagnostic");
  if(diagnostic)ensure(report.diagnostic==="prefill-1"&&report.score===null);
  const stats=workspace.Studio.experiment.stats(report.rows,report.diagnostic);
  const sent=report.rows.filter(r=>r[2]!=null);
  const ms=value=>value==null?null:Number(value.toFixed(4));
  return checkRecord({
    ...(Object.hasOwn(report,"goal")?{goal:report.goal}:{}),
    ...(diagnostic?{version:3,diagnostic:"prefill-1",at_limit:report.rows.filter(r=>r[8]==="truncated").length,input_tokens:report.rows.filter(r=>r[8]==="ok"||r[8]==="truncated").reduce((n,r)=>n+r[0],0)}:{version:2}),
    submitted:sent.length,finished:sent.filter(r=>r[5]!=null).length,study:report.study||report.run,run:report.run,config:report.config,plan:report.plan,
    inputs:report.inputs,environment:report.environment,conditions:report.conditions,result:report.result_sha256,
    arm:report.arm,mod:report.mod,group:report.group,planned:report.rows.length,success:stats.ok,
    correct:report.score?(report.score.outcomes.correct??0):null,
    ttft_ms:ms(stats.ttft),tail_ms:ms(stats.tail),tpot_ms:ms(stats.tpot),
    output_tokens:report.rows.filter(r=>r[8]==="ok"||(diagnostic&&r[8]==="truncated")).reduce((n,r)=>n+r[6],0),
    elapsed_ns:sent.length?Math.max(...sent.map(r=>r[5]))-Math.min(...sent.map(r=>r[2])):0
  });
}
export async function readReceived(file){
  ensure(file.size>0&&file.size<=MAX,"请选用 8 MiB 以内的原始记录。");
  const doc=JSON.parse(await file.text());
  if(typeof doc?.payload==="string"){
    const r=await workspace.Studio.experiment.readReport(file);
    ensure(r.inputs&&r.environment,"早期报告仅支持详细比较，缺少环境信息，无法回传。");
    return compact(r);
  }
  ensure(typeof doc?.receipt==="string"&&doc.receipt.length<=4096&&hex(doc.digest));
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(doc.receipt));
  ensure(Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,"0")).join("")===doc.digest,"记录摘要不一致，已拒绝。");
  return checkRecord(JSON.parse(doc.receipt));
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
    for(const r of workspace.Studio.instanceFinder.entries){
      const id=workspace.Studio.workloads.configId(r);
      if(!lookup.has(id))lookup.set(id,r);
    }
  }
  return lookup;
}
function nameOf(mod){
  return mod==="baseline"?"不启用 MOD":channel().mod_routes.rows.find(m=>m.id===mod)?.name||mod;
}
function info(r){
  const item=index().get(r.config);
  const label=item?.sources?.join(" + ")||(!r.group?"自定义负载":"负载配置");
  const method=item?workspace.Studio.workloadMethod(item):code(r.config);
  return {name:[label,method].filter(Boolean).join(" · "),href:item?workspace.Studio.workloads.anchor(item):""};
}
export function assessment(r){
  if(!r.goal)return ["未设预期","这次实验没有记录目标。"];
  const [key,value]=r.goal.split(":"), limit=Number(value);
  const [name,actual,unit,lower]={
    success:[r.version===3?"首字观测率":"请求成功率",100*r.success/r.planned,"%"],
    correct:["任务正确率",r.correct===null?null:100*r.correct/r.planned,"%"],
    ttft:["首字延迟 P50",r.ttft_ms," ms",true],
    tail:["端到端 P95",r.tail_ms," ms",true],
    throughput:["输出吞吐",r.output_tokens*1e9/r.elapsed_ns," token/s"]
  }[key];
  const goal=name+(lower?" ≤ ":" ≥ ")+limit+unit;
  if(actual===null)return ["无法判断",goal+"，没有"+(key==="correct"?"评分":"有效测量")+"。"];
  if((lower||key==="throughput")&&r.success!==r.planned)
    return ["无法判断",goal+"，部分请求失败，不能据此判断性能达标。"];
  const ok=lower?actual<=limit:actual>=limit;
  const display=Number(actual.toFixed(2))===limit&&actual!==limit?(actual>limit?"略高于 ":"略低于 "):"";
  return [ok?"达到预期":"未达到预期",goal+"，实际 "+display+metric(actual)+unit];
}
function groupName(value){
  if(!value)return "自定义组";
  const name=value.split(".")[0];
  return ({baseline:"基线组",contrast:"对照组",concentrated:"集中访问组",interleaved:"交替访问组",candidate:"候选组",constructed:"构造组",evaluation:"共用输入组"})[name]||value;
}
function rowContent(r){
  return (r.version===3?'<p><strong>单 token 首字诊断</strong> · 仅统计收到首个 token 的请求，含达到上限的请求。未评估回答质量。</p>':'')+'<div class="record-stats">'+[
    [r.version===3?"首字观测 / 计划":"成功 / 计划", r.success+" / "+r.planned],
    ["首字 P50",r.ttft_ms==null?"未知":metric(r.ttft_ms)+" ms"],
    r.version===3?["有效输入",metric(r.input_tokens)+" token"]:["输出吞吐",r.elapsed_ns?metric(r.output_tokens*1e9/r.elapsed_ns)+" token/s":"未知"],
    r.version===3?["达到输出上限",r.at_limit+" 条"]:["正确率",r.correct==null?"未评分":metric(100*r.correct/r.planned)+"%"]
  ].map(([k,v])=>'<div><small>'+k+'</small><b>'+v+'</b></div>').join("")+'</div>'+
    (r.version===3&&r.success<r.planned?'<p>未获得有效首字 '+(r.planned-r.success)+' 条。延迟仅统计有效观测。</p>':r.success<r.planned?'<p>未成功 '+(r.planned-r.success)+' 条。'+(r.success?'延迟仅统计成功请求。':'')+'</p>':'');
}

// This list only renders the authenticated server response. A file is never a list row.
export function timeline(parent,challenge=null,submit=false,finishTransfer){
  const root=document.createElement("section");
  root.className="records-list";parent.append(root);
  root.innerHTML='<div class="transfer" hidden></div>'+
    '<div class="bar" hidden><div class="site-line"><label class="import-label">从文件回传<input type="file" multiple accept=".json" aria-label="选择要回传的结果文件"></label>'+
    '<button class="minor refresh">刷新</button><button class="minor reviewers" hidden>查看组员回传</button></div>'+
    '<label class="search-records"><span>搜索记录</span><input type="search" placeholder="搜索负载、MOD 或实验编号"></label></div>'+
    '<p class="source-info"></p><p class="record-message" role="status"></p><div class="entries"></div><button class="minor more" hidden>显示更多</button>';
  const $=s=>root.querySelector(s),out=$(".entries"),message=$(".record-message"),input=$("input[type=file]");
  if(!live()){
    $(".bar").remove();
    $(".source-info").textContent="预览页无法读取站内记录。登录研报网站后，可查看已运行结束并确认回传的实验。";
    return;
  }
  let remote=[],session=null,review=false,cursor=null,rev=0;
  const search=$("input[type=search]");
  $(".import-label").hidden=true;$(".bar").hidden=false;
  function paint(){
    out.replaceChildren();
    const keyword=search.value.trim().toLowerCase();
    for(const item of remote){
      const r=item.receipt,meta=info(r);
      const mod=nameOf(r.mod)+(r.mod==="baseline"?"":r.arm==="on"?" · 开启":" · 关闭");
      if(keyword&&![meta.name,mod,r.study,r.run,r.config,r.group,r.mod].some(x=>x?.toLowerCase().includes(keyword)))continue;
      const [verdict,description]=assessment(r);
      const card=document.createElement("article");card.className="run-card";
      card.dataset.status=verdict;
      card.innerHTML='<div class="run-top"><span class="run-status">'+verdict+'</span><span><b>'+esc(meta.name)+'</b><span class="run-sub">'+esc(mod)+' · '+esc(groupName(r.group))+
        '</span></span><span class="run-side">'+esc(epoch(item.saved_ms))+'<span class="run-sub">运行 '+esc(code(r.run))+'</span></span></div>'+
        '<div class="record-info"><p><strong>'+esc(description)+'</strong></p>'+rowContent(r)+
        '<div class="site-line">'+(meta.href?'<a href="'+esc(meta.href)+'">查看对应负载 →</a>':"")+
        (item.mine?'<button class="minor withdraw-remote">撤回站内记录</button>':"")+'</div></div>';
      const withdraw=card.querySelector(".withdraw-remote");
      if(withdraw)withdraw.onclick=async()=>{
        if(!confirm("撤回这份摘要？服务器上的原始文件会保留。"))return;
        withdraw.disabled=true;
        try{
          const result=await request(service+"records/"+r.run,{},session,"DELETE");
          ensure(result.state==="withdrawn","撤回状态未确认，请刷新。");
          message.textContent="已撤回。";await refresh();
        }catch(e){message.textContent=msg(e);withdraw.disabled=false;}
      };
      out.append(card);
    }
    if(!out.childElementCount)out.textContent=keyword?"当前列表没有匹配的记录。":review?"还没有组员回传实验。":"还没有实验记录。实验结束后，在服务器提示时选择回传，确认后就会显示在这里。";
    $(".more").hidden=!cursor;
  }
  async function refresh(more=false){
    const ticket=++rev;
    $(".refresh").disabled=$(".more").disabled=true;
    if(!more){
      remote=[];cursor=null;session=null;out.replaceChildren();
      $(".import-label").hidden=$(".more").hidden=$(".reviewers").hidden=true;
      $(".source-info").textContent="正在读取已回传的实验…";
    }
    try{
      const user=await request("/api/session");
      if(ticket!==rev||!root.isConnected)return;
      ensure(user.member?.user_id,"登录研报主站后可查看和回传实验。");
      if(more&&user.member.user_id!==session?.member?.user_id)return refresh();
      const page=await request(service+"records?review="+review+(cursor?"&before="+cursor:""));
      if(ticket!==rev||!root.isConnected)return;
      ensure(Array.isArray(page.items));
      const items=page.items.map(item=>({...item,receipt:checkRecord(item.receipt)}));
      session=user;remote.push(...items);cursor=page.before;
      $(".import-label").hidden=!submit||review;
      $(".reviewers").hidden=!page.reviewer;
      $(".reviewers").textContent=review?"返回我的记录":"查看组员回传";
      $(".source-info").textContent=review?"组员已回传的实验 · 仅限指定审核人":"我回传的实验 · 仅本人和指定审核人可见";
      paint();
    }catch(e){
      if(ticket!==rev)return;
      remote=[];session=null;cursor=null;review=false;out.replaceChildren();
      $(".import-label").hidden=$(".reviewers").hidden=$(".more").hidden=true;
      $(".source-info").textContent=msg(e);
    }finally{if(ticket===rev)$(".refresh").disabled=$(".more").disabled=false;}
  }
  function showMine(){review=false;search.value="";return refresh();}
  $(".refresh").onclick=()=>refresh();
  $(".more").onclick=()=>refresh(true);
  $(".reviewers").onclick=()=>{review=!review;search.value="";refresh();};
  search.oninput=()=>{if(session)paint();};
  input.onchange=async()=>{
    const files=[...input.files];input.value="";if(!files.length||input.disabled)return;
    const owner=session?.member?.user_id;
    input.disabled=true;message.textContent="正在本机核对文件…";
    let posting=false;
    try{
      ensure(owner&&!review,"请登录后在我的记录中回传。");
      ensure(files.length<=12&&files.reduce((a,b)=>a+b.size,0)<=32*1024*1024,"每次最多选择 12 份，合计不超过 32 MiB。");
      const list=await Promise.all(files.map(readReceived));
      const byRun=new Map();
      for(const r of list){
        const prior=byRun.get(r.run);
        ensure(!prior||(prior.goal===r.goal&&Object.keys(r).every(k=>r[k]===prior[k])),"同一次运行有冲突的结果，未回传。");
        byRun.set(r.run,r);
      }
      if(!root.isConnected)return;
      const labels=[...byRun.values()].map(r=>[info(r).name,nameOf(r.mod),code(r.run)].join(" · "));
      if(!confirm("确认回传 "+byRun.size+" 份实验摘要？仅本人和指定审核人可见。不含请求原文、回答和逐条明细。\n\n"+labels.join("\n"))){
        message.textContent="已取消，文件没有上传。";return;
      }
      const login=await request("/api/session");
      ensure(owner===login.member?.user_id&&owner===session?.member?.user_id,"账号已变化，请刷新。");
      let added=0;
      for(const row of byRun.values()){
        if(!root.isConnected)return;
        posting=true;
        const reply=await request(service+"records",row,login);
        ensure(reply.state==="saved","回传状态未确认，请刷新。");
        if(!reply.duplicate)added++;
      }
      message.textContent=added?"已回传 "+added+" 份，重复记录只保留一次。":"所选实验已经回传，无需重复提交。";
    }catch(e){
      message.textContent=(e instanceof SyntaxError?"无法读取文件，请选择 studio-record.json 或 studio-report.json。":msg(e))+
        (posting?" 请核对下方已回传的结果。":"");
    }finally{
      input.disabled=false;
      if(posting&&root.isConnected)await showMine();
    }
  };

  if(hex(challenge)&&live()){
    const pane=$(".transfer");pane.hidden=false;
    pane.innerHTML='<b>接收服务器刚刚生成的实验摘要？</b><p>只接受你自己刚运行的命令。保存后仅本人和指定审核人可见，不进入实测榜。关闭页面或拒绝不会重新运行实验。</p>'+
      '<div class="site-line"><button class="take">确认回传</button><button class="minor decline">不回传</button></div><p role="status"></p>';
    const status=pane.querySelector("[role=status]");
    function finish(note){
      // A delayed response must not replace a page visited in the meantime.
      if(!pane.isConnected||pane.hidden)return;
      pane.hidden=true;
      message.textContent=note;
      finishTransfer?.();
    }
    $(".decline").onclick=()=>finish("未回传，记录仍在实验服务器。");
    $(".take").onclick=async()=>{
      const accept=$(".take"),decline=$(".decline");
      accept.disabled=decline.disabled=true;
      try{
        ensure(live(),"请在研报主站登录后重新打开终端链接。");
        const login=await request("/api/session");ensure(login.member?.user_id,"请先登录研报站。");
        for(let i=0;i<65&&pane.isConnected;i++){
          const result=await request(service+"accept",{challenge},login);
          if(result.state==="saved"){
            if(!pane.isConnected)return;
            finish("已确认回传。");
            await showMine();
            return;
          }
          status.textContent="正在等待终端发送摘要，请保留本页。";
          await new Promise(resolve=>setTimeout(resolve,1800));
        }
        status.textContent="接收已超时。请刷新核对或从服务器导入记录，勿重复推理。";
      }catch(e){status.textContent=msg(e);accept.disabled=decline.disabled=false;}
    };
  }
  if(live())refresh();
}
