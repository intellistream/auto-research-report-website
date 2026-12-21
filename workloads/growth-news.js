import {esc} from "./shared.js";

// These are leads for experiments, not observations of production demand.
const rules=[
  ["media",/多模态|图文|图像|视觉编码|视觉输入|小图请求|视频帧|视频理解|语音输入|语音交互|音频输入|multimodal|\bVLM\b/iu,
    "固定问题和请求数，改变图片数、分辨率或媒体时长，比较首响和输入处理时间。"],
  ["agent",/智能体|\bagents?\b|工具调用|多步任务|多步工作流|工具等待|工具返回|多轮工具|函数调用|tool[- ]calling/iu,
    "固定任务，改变调用轮数或分支数，分别记录模型耗时和工具等待。"],
  ["memory",/共享前缀|前缀复用|前缀缓存|可复用.{0,6}前缀|命中前缀|缓存共享|多轮对话|跨会话|持久记忆|重复上下文|文档缓存|prefix cach/iu,
    "保持输入总量相同，改变前缀重复率和两次访问的间隔，核对命中与首响。"],
  ["output",/长输出|长回答|长回复|长生成|生成上限|解码长度|长推理|推理链|推理预算|长思维链|输出上限|生成长度|输出长度|长文本生成|长解码|生成预算|reasoning token|long[- ]output/iu,
    "使用同一批输入，调整生成上限，比较实际输出长度、截断率和答案质量。"],
  ["context",/长输入|长上下文|超长请求|长文档|长提示|长序列|超长文本|长短请求|上下文窗口|long[- ]context|long[- ]prompt/iu,
    "固定请求数，改变长输入的比例，再固定输入总量复测，区分长度和总量的影响。"],
  ["arrival",/突发|到达率|到达间隔|潮汐|请求高峰|流量高峰|交互式请求|实时对话|流式交互|请求洪峰|同步到达|并发请求|高并发|请求并发|\bburst(?:y|s)?\b/iu,
    "保持输入和总请求数相同，对比均匀到达与集中到达时的排队和首响。"]
];

const dayPattern=/^\d{4}-\d{2}-\d{2}$/;
const hashPattern=/^[a-f0-9]{64}$/;
const validDay=value=>dayPattern.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const limit=7;
const every=5*60*1000;

export function editions(catalog){
  if(catalog?.schemaVersion!==1||!catalog.days||Array.isArray(catalog.days)||typeof catalog.days!=="object")throw Error("catalog");
  const days=Object.keys(catalog.days).filter(validDay).sort().reverse().slice(0,limit);
  if(!days.length)throw Error("empty");
  return days.map(day=>{
    const item=catalog.days[day],version=item?.current;
    const path=day+"/"+version+"/report.json";
    if(typeof version!=="string"||!hashPattern.test(version)||!Array.isArray(item.versions)||
      !item.versions.some(v=>v?.sha256===version&&v.path===path))return {day};
    return {day,version,path};
  });
}

const questions=[
  ["media",/小图|瓦片|小批图片/,"选取同一批图片，逐步增加分辨率和瓦片数，观察小图的优势从哪里开始消失。"],
  ["media",/多张|多图/,"固定图片总数，对照一问多图与多问单图的首响时间。"],
  ["context",/显存|容量/,"用同一批长输入逐步增加并发，记录首响、峰值显存和失败率。"],
  ["agent",/工具/,"保持任务不变，改变工具返回时间，检查下一轮等待是否随之变化。"],
  ["memory",/前缀/,"将相同前缀的请求集中发送和交替发送，比较首响时间与缓存命中。"],
  ["arrival",/并发/,"保持请求内容不变，逐步提高并发，观察从加速变为排队的临界点。"]
];
function reference(id){
  if(typeof id!=="string")return null;
  const pr=/^github:vllm-project\/(vllm|vllm-ascend)#([1-9]\d{0,9})$/i.exec(id);
  if(pr)return {source:(pr[1].toLowerCase()==="vllm"?"vLLM":"vLLM Ascend")+" #"+pr[2],url:"https://github.com/vllm-project/"+pr[1]+"/pull/"+pr[2]};
  const paper=/^paper:(\d{4}\.\d{4,5})(v\d+)?$/.exec(id);
  return paper?{source:"arXiv "+paper[1],url:"https://arxiv.org/abs/"+id.slice(6)}:null;
}

export function extractReport(report,{day,version}){
  if(report?.schemaVersion!==1||report.day!==day||report.sha256!==version||!Array.isArray(report.sections))throw Error("version");
  if(report.publicationStatus!=="reviewed")return null;
  const entries=[];
  for(const section of report.sections){
    if(!Array.isArray(section?.blocks))throw Error("section");
    for(const row of section.blocks){
      if(row?.kind!=="entry"||row.needsReview||row.provisionalLocation||row.titlePending||
         row.sourceReview?.status==="unverified"||typeof row.title!=="string"||!row.title.trim()||
         typeof row.number!=="string"||!/^[A-Z]\d{1,5}$/.test(row.number))continue;
      const ref=reference(row.workId);
      if(!ref)continue;
      const title=row.title.trim().slice(0,200);
      const problem=Array.isArray(row.paragraphs?.[0])?
        row.paragraphs[0].map(p=>typeof p?.text==="string"?p.text:"").join("").slice(0,180):"";
      const matches=rules.filter(([,pattern])=>pattern.test(title));
      const found=matches.length?matches:rules.filter(([,pattern])=>pattern.test(problem));
      if(!found.length)continue;
      entries.push({day,version,number:row.number,title,...ref,topics:found.map(([topic])=>topic)});
    }
  }
  return entries;
}

// One catalog read pins all report paths. Do not mix old and revised editions of the same day.
export async function readNews(get,cache=new Map()){
  const versions=editions(await get("catalog.json"));
  const next=new Map(),rows=[],seen=new Set(),failed=[],published=[];
  const pages=await Promise.all(versions.map(async edition=>{
    if(!edition.path)return undefined;
    try{
      const entries=cache.get(edition.path)??extractReport(await get(edition.path),edition);
      if(entries)next.set(edition.path,entries);
      return entries;
    }catch{return undefined;}
  }));
  pages.forEach((entries,i)=>{
    if(entries===undefined)failed.push(versions[i].day);
    if(!entries)return;
    published.push(versions[i].day);
    for(const row of entries){
      const key=row.url.toLowerCase().replace(/(\/abs\/\d{4}\.\d{4,5})v\d+$/,"$1");
      if(!seen.has(key)){seen.add(key);rows.push(row);}
    }
  });
  if(failed.length===versions.length)throw Error("missing");
  return {rows,failed,published,cache:next};
}

function dailyLink(row){
  const root=location.protocol==="file:"?"https://workbench.sage.org.ai/":import.meta.env.BASE_URL;
  return root+"#/reports/"+row.day+"?version="+row.version+"&section="+row.number;
}

async function fetchReport(path){
  const response=await fetch(import.meta.env.BASE_URL+"word-reports/"+path,{
    cache:"no-cache",credentials:"same-origin",redirect:"error",signal:AbortSignal.timeout(10000)
  });
  if(!response.ok)throw Error("report");
  return response.json();
}

export function mountNews(host){
  const labels=new Map(window.studioSnapshot.evolution.frontier.topics.map(t=>[t.id,t.title]));
  const headline=host.querySelector(".x-title");
  const box=document.createElement("section");
  box.className="work-news";
  box.setAttribute("aria-label","近期研究动态");
  const offline=location.protocol==="file:";
  box.innerHTML='<header><h2>近期动态</h2><button type="button" class="minor news-refresh">刷新</button></header>'+
    '<p role="status" class="news-time"></p><nav aria-label="按演进主题筛选" class="news-topics"></nav>'+
    '<div class="news-list"></div><button type="button" class="minor news-more" hidden>查看更多</button>';
  headline.after(box);
  const $=s=>box.querySelector(s),status=$(".news-time"),refresh=$(".news-refresh"),more=$(".news-more");
  const intro=headline.querySelector("p");
  if(intro)intro.textContent="从近期论文和工程更新中找实验问题，再用历史负载验证。动态条数不代表业务增长。";
  const history=document.createElement("div");
  history.className="growth-actions";
  history.innerHTML='<h2>历史数据与实验</h2><a href="#growth/self">用自己的业务数据回测 →</a>';
  box.after(history);
  let view=null,topic="",count=3,checked=0,attempted=0,timer,busy=false,failed=false;
  const pageActive=()=>!document.hidden&&!host.hidden&&location.hash.split("/")[0]==="#growth"&&location.hash!=="#growth/self";
  function draw(){
    if(!view)return;
    const selection=view.rows.filter(item=>!topic||item.topics.includes(topic));
    const nav=$(".news-topics");
    if(!nav.children.length){
      for(const [key,label] of [["","全部"],...labels]){
        const button=document.createElement("button");button.type="button";button.dataset.topic=key;button.textContent=label;
        button.onclick=()=>{topic=key;count=3;draw();};
        nav.append(button);
      }
    }
    for(const b of nav.children)b.setAttribute("aria-pressed",String(b.dataset.topic===topic));
    const list=$(".news-list");
    list.innerHTML=selection.slice(0,count).map(row=>{
      const tag=topic||row.topics[0];
      const question=questions.find(([key,pattern])=>key===tag&&pattern.test(row.title))?.[2]??rules.find(([key])=>key===tag)[2];
      return '<article><div><time>'+esc(row.day)+'</time> · '+esc(labels.get(tag))+' · <a href="'+esc(row.url)+'" target="_blank" rel="noopener noreferrer">'+esc(row.source)+' ↗</a></div>'+
        '<h3><a target="_blank" rel="noopener noreferrer" href="'+esc(dailyLink(row))+'">'+esc(row.title)+' ↗</a></h3>'+
        '<p><b>建议验证</b>　'+esc(question)+'</p><a class="news-action" href="#growth/topic/'+tag+'">查看'+esc(labels.get(tag))+'实验 →</a></article>';
    }).join("");
    if(!selection.length){
      list.textContent=view.published.length?"最近读到的日报中没有匹配的已审核条目。":"暂无可展示的已审核日报。";
      if(topic)list.insertAdjacentHTML("beforeend",' <a href="#growth/topic/'+topic+'">查看'+esc(labels.get(topic))+'历史和实验 →</a>');
    }
    more.hidden=selection.length<=count;
    more.textContent="查看更多（还有 "+Math.max(0,selection.length-count)+" 条）";
  }
  function updateStatus(){
    const last=view?.published[0];
    const parts=[offline?"离线预览 · 研报站日报":failed?"暂时无法更新，显示上次结果":"研报站日报"];
    if(last){
      parts.push("最近 "+view.published.length+" 期，最新一期 "+last);
      const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
      const gap=(Date.parse(today)-Date.parse(last))/86400000;
      if(gap>2)parts.push("已 "+gap+" 天没有读到更新的日报");
    }
    if(view?.failed.length)parts.push(view.failed.length+" 期读取失败");
    if(!offline&&checked)parts.push("上次读取 "+new Date(checked).toLocaleString("zh-CN",{hour12:false})+"，本页每 5 分钟检查");
    status.textContent=parts.join(" · ");
  }
  function schedule(){
    clearTimeout(timer);
    if(!offline&&pageActive())timer=setTimeout(sync,Math.max(1000,every-(Date.now()-attempted)));
  }
  async function sync(force=false){
    if(busy||offline||!pageActive())return;
    if(!force&&attempted&&Date.now()-attempted<every){schedule();return;}
    busy=true;refresh.disabled=true;attempted=Date.now();
    if(!view)status.textContent="正在读取研报站最近 7 期日报…";
    try{
      const result=await readNews(fetchReport,view?.cache);
      const changed=!view||JSON.stringify([view.rows,view.published])!==JSON.stringify([result.rows,result.published]);
      view=result;checked=Date.now();failed=false;
      if(changed)draw();
      updateStatus();
    }catch{
      failed=true;
      if(view)updateStatus();
      else status.textContent="暂时无法读取日报。可以重试，或直接查看下方的历史数据与实验。";
    }finally{refresh.disabled=false;busy=false;schedule();}
  }
  more.onclick=()=>{count+=5;draw();};
  refresh.onclick=()=>sync(true);
  if(offline){
    refresh.hidden=true;
    const snapshot=document.getElementById("preview-news");
    if(!snapshot){box.hidden=true;return;}
    try{
      view=JSON.parse(snapshot.textContent);draw();updateStatus();
    }catch{box.hidden=true;}
    return;
  }
  const resume=()=>{clearTimeout(timer);if(pageActive())sync();};
  window.addEventListener("hashchange",resume);
  document.addEventListener("visibilitychange",resume);
  window.addEventListener("pageshow",resume);
  window.addEventListener("pagehide",()=>clearTimeout(timer));
  new MutationObserver(resume).observe(host,{attributes:true,attributeFilter:["hidden"]});
  queueMicrotask(resume);
}
