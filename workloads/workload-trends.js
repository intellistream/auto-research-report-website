// Summarize the same selected samples the existing history panel plots.
// Dates come from the published series or the panel's own time bins.
const fmt=x=>x.toLocaleString("zh-CN",{maximumFractionDigits:2});
const percent=x=>fmt(x)+"%";
const month=x=>x.time.replace(/^(\d{4})-0?(\d+)$/,"$1 年 $2 月");
function monthlyPath(series){
  const trough=low(series.slice(0,-1)),last=series.at(-1);
  const after=series.filter(p=>p.index>trough.index);
  const peak=high(after);
  if(trough.index>series[0].index&&trough.value<series[0].value&&peak.value>trough.value&&peak.value>last.value){
    return month(trough)+" 降至 "+fmt(trough.value)+"，"+month(peak)+" 回升到 "+fmt(peak.value)+" token，随后再次回落。";
  }
  if(low(series).value===high(series).value)return "各月中位数相同。";
  if(series.length===2)return "这里只比较两个月。";
  return movement(series)+"，最高为 "+month(high(series))+" 的 "+fmt(high(series).value)+" token，最低为 "+month(low(series))+" 的 "+fmt(low(series).value)+" token。";
}
const range=(values,fn)=>values.reduce((a,b)=>fn(a.value,b.value)?a:b);
const low=values=>range(values,(a,b)=>a<=b);
const high=values=>range(values,(a,b)=>a>=b);

function endpoint(first,last,suffix){
  if(first===last)return "两端均为 "+fmt(first)+suffix;
  return "从 "+fmt(first)+(last>first?" 升至 ":" 降至 ")+fmt(last)+suffix;
}
function movement(series){
  const up=series.some((p,i)=>i&&p.value>series[i-1].value);
  const down=series.some((p,i)=>i&&p.value<series[i-1].value);
  return up&&down?"期间有升有降":up?"期间没有回落":down?"期间没有回升":"各期持平";
}
const captions={
  agent:"每个会话的模型调用次数",arrival:"每小时请求数",media:"多模态请求的 NumImages",
  context:"输入长度",output:"实际输出长度",memory:"相同前缀在 60 秒内再次出现的比例"
};
const names={p50:"中位数",p95:"95 分位",mean:"均值",minus:"去掉各期一个最大值后的均值",zeros:"空小时按零计算的均值"};

export function summarizeTrend(id,r,metric,start,end,sample){
  if(!r||!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start)return null;
  const bins=r.points??(metric==="first"?r.first:r.groups);
  if(!bins||end>=bins.length)return null;
  const slices=bins.slice(start,end+1).map((bin,i)=>{
    const index=i+start;
    return {index,...(r.points?bin:sample(bin,metric,r.eligible?.[index]))};
  });
  if(slices.some(p=>!Number.isFinite(p.value)||p.endpoint_coverage_unverified))return null;
  const first=slices[0],last=slices.at(-1),min=low(slices),max=high(slices);
  const count=slices.reduce((n,s)=>n+(s.denominator||0),0);
  const label=captions[id];
  let heading,detail;
  if(id==="context"||id==="output"){
    heading=label+"中位数"+endpoint(first.value,last.value," token");
    detail=monthlyPath(slices)+(id==="context"?"仅凭中位数无法判断超长请求占了多少输入量。":"这批数据没有单列推理任务，无法判断长回答占比是否上升。");
  }else if(id==="agent"){
    heading="每个会话的模型调用次数，"+names[metric]+endpoint(first.value,last.value," 次");
    detail="按首次调用时间每 4 小时分组，"+fmt(count)+" 个会话中，"+(max.index*4)+" 至 "+(max.index+1)*4+" 时这一组的"+names[metric]+"最高，为 "+fmt(max.value)+" 次。"+
      (end===bins.length-1?"跨日会话被排除，最后一组可能漏掉长任务。":"这些差异只反映这一天的时段变化。");
  }else if(id==="media"){
    const peaks=slices.map(p=>({index:p.index,value:sample(r.groups[p.index],"mean").peak}));
    const peak=high(peaks),group=r.groups[peak.index];
    const mean=sample(group,"mean"),trimmed=sample(group,"minus");
    heading=label+" "+names[metric]+(first.value===last.value&&min.value===max.value?"各期均为 "+fmt(first.value):endpoint(first.value,last.value,""));
    detail="所选 "+fmt(count)+" 条"+(metric==="minus"?"保留":"")+"记录中，"+names[metric]+"的范围为 "+fmt(min.value)+"–"+fmt(max.value)+"。";
    if(Number.isFinite(trimmed.value)){
      detail="在 "+new Date(r.start+peak.index*600000).toISOString().slice(11,16)+" 开始的十分钟内，去掉最大值 "+fmt(peak.value)+" 这一条，均值就从 "+fmt(mean.value)+" 变为 "+fmt(trimmed.value)+"。该指标不能直接当作图片张数。";
    }
  }else if(id==="memory"){
    const length=metric==="first"?"前 512 个 token 的 60 秒内":"前 4,096 个 token 的 60 秒内";
    heading=length+"重访率为 "+percent(min.value)+" 至 "+percent(max.value);
    if(max.value===min.value)heading=length+"重访率各期均为 "+percent(min.value);
    detail="每 5 分钟统计一次，"+(metric==="enough"?"只看至少八块的请求，":"以至少有一块的请求为分母，")+
      "所选 "+fmt(count)+" 条请求中，首期为 "+percent(first.value)+"，末期为 "+percent(last.value)+"。前缀重复只说明有复用机会，实际命中还取决于缓存是否保留。";
  }else if(id==="arrival"){
    heading="每小时请求数的 "+names[metric]+"在第 "+(max.index+1)+" 周最高，达 "+fmt(max.value)+" 条";
    detail="所选周的"+names[metric]+endpoint(first.value,last.value," 条")+"。"+
      (metric==="zeros"?"这里假设没有记录的小时没有请求。":"只统计有记录的 "+fmt(count)+" 个小时。")+"小时流量不能说明请求是否在同一秒涌入。";
  }else return null;
  return {heading,detail};
}

export function mountTrends(host){
  const intro=host.querySelector(".x-title");
  if(!intro)return;
  intro.querySelector("p").textContent="选择一种负载，查看它在不同时间段怎么变化，再调整实验条件验证可能的原因。";
  const link=document.createElement("a");
  link.href="#growth/self";link.className="trend-own";link.textContent="用自己的业务数据回测 →";
  intro.append(link);
  const focus=host.querySelector("#fr-focus");
  if(!focus)return;
  function refresh(){
    const id=host.querySelector('#fr-nav a[aria-current="page"]')?.hash.split("/").at(-1);
    const root=focus.querySelector(".evo-head");
    const period=window.studioSnapshot.evolution.frontier?.periods?.[id];
    const from=focus.querySelector("#tp-from"),to=focus.querySelector("#tp-to"),measure=focus.querySelector("#tp-metric");
    if(!root||!from||!to||!measure||!period)return;
    let summary=root.querySelector(".trend-finding");
    if(!summary){
      summary=document.createElement("div");summary.className="trend-finding";
      summary.setAttribute("aria-live","polite");
      root.prepend(summary);
    }
    const result=summarizeTrend(id,period,measure.value,Number(from.value),Number(to.value),window.Studio.topicHistory.sample);
    summary.replaceChildren();
    if(!result){
      summary.textContent="没有可比较的两个时段，请在历史数据中重新选择起点和终点。";
      return;
    }
    const scope=document.createElement("small"),title=document.createElement("h2"),detail=document.createElement("p");
    let span=from.selectedOptions[0].text+" 至 "+to.selectedOptions[0].text;
    if(id==="memory")span="第 "+5*from.selectedIndex+" 至 "+5*(to.selectedIndex+1)+" 分钟";
    if(id==="agent")span=4*from.selectedIndex+" 至 "+4*(to.selectedIndex+1)+" 时";
    const source=({agent:"Copilot · "+period.day+" UTC",media:"Azure LMM · "+(id==="media"?new Date(period.start).toISOString().slice(0,10)+" UTC":""),
      memory:"Mooncake · 对话请求",arrival:"BurstGPT · 第一分片"})[id]||period.source;
    scope.textContent=source+"　·　"+(id==="media"?span+"（窗口起点）":span);
    title.textContent=result.heading;
    detail.textContent=result.detail;
    const jump=document.createElement("a");
    jump.href="#tp-history";
    jump.textContent="查看分期数据";
    jump.onclick=e=>{
      e.preventDefault();
      const target=focus.querySelector("#tp-history");
      if(target){target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:"start"});}
    };
    detail.append(" ",jump);
    summary.append(scope,title,detail);
  }
  new MutationObserver(refresh).observe(focus,{childList:true});
  focus.addEventListener("change",e=>{if(["tp-from","tp-to","tp-metric"].includes(e.target.id))refresh();});
  refresh();
}
