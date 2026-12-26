import {catalog,scopes,enums} from "./collection.js";
import {esc} from "./shared.js";

const limits={flag:1,score:100,time:604800000,group:10000};
const labels={status:["完成","失败","超时","拒绝","取消","未结束"],finish:["自然结束","达到上限","停止条件","错误","取消"],admission:["接纳","拒绝","限流"]};
const valid=v=>{if(!v)throw Error("请核对所选列、数值范围与时间顺序。仅接收脱敏计数、状态和批内分组。");};
const num=n=>n.toLocaleString("zh-CN",{maximumFractionDigits:2});
export function decodeSelection(d){
  const {fields,scope,skipped,rows}=d;
  valid(d.version===2&&Object.keys(d).length===5&&typeof scope==="string"&&Object.hasOwn(scopes,scope)&&
    Array.isArray(fields)&&fields.length>0&&fields.length<=catalog.size&&new Set(fields).size===fields.length&&fields.every(k=>catalog.has(k))&&
    Array.isArray(rows)&&rows.length>0&&rows.length<=10000&&Number.isInteger(skipped)&&skipped>=0&&skipped<=1e9);
  const data=rows.map(row=>{
    valid(Array.isArray(row)&&row.length===fields.length&&row.some(x=>x!==null));
    const item={};
    fields.forEach((key,i)=>{
      const type=catalog.get(key).type,v=row[i];
      if(v===null)return;
      const low=type==="signed"?-1e9:type==="group"?1:0;
      const high=key==="call"||key==="parent"?20000:enums[type]?enums[type].length-1:limits[type]??1e9;
      valid(Number.isInteger(v)&&v>=low&&v<=high);
      item[key]=key==="status"?enums.status[v]:v;
    });
    const times=[item.admitted_ms,item.forward_ms,item.first_ms,item.end_ms].filter(Number.isFinite);
    valid(times.every((t,i)=>!i||times[i-1]<=t)&&!(item.stream===0&&item.first_ms!=null));
    if(item.prefix!=null)item.prefix_group="g"+item.prefix;
    return item;
  });
  return {data,events:false,fields,scope,skipped};
}

export function median(values){
  const a=values.slice().sort((x,y)=>x-y),m=Math.floor(a.length/2);
  return !a.length?null:a.length%2?a[m]:(a[m-1]+a[m])/2;
}

function describe(key,values){
  const {type,unit}=catalog.get(key);
  if(!values.length)return "本批没有有效值";
  if(type==="group"){
    const counts=new Map();
    for(const value of values)counts.set(value,(counts.get(value)||0)+1);
    return counts.size+" 组，出现至少两次的有 "+[...counts.values()].filter(v=>v>1).length+" 组";
  }
  if(labels[type])return labels[type].map((label,i)=>{
    const count=values.filter(x=>x===(type==="status"?enums.status[i]:i)).length;
    return count?label+" "+count:"";
  }).filter(Boolean).join("，");
  if(type==="flag")return "是 "+values.filter(Boolean).length+"，否 "+values.filter(v=>v===0).length;
  const sorted=values.slice().sort((a,b)=>a-b);
  if(key==="arrival_ms")return "记录跨度 "+num(sorted.at(-1)-sorted[0])+" ms";
  return "中位数 "+num(median(values))+"，95 分位 "+num(sorted[Math.ceil(sorted.length*.95)-1])+(unit?" "+unit:"");
}

export function analyzeSelected({fields,scope,skipped,data}){
  if(!fields)return "";
  const facts=[],n=data.length,values=k=>data.map(r=>r[k]).filter(x=>x!=null);
  const unique=k=>new Set(values(k)).size;
  if(unique("logical"))facts.push(values("logical").length+" 次有编号的请求尝试，对应 "+unique("logical")+" 个逻辑请求。");
  const pairs=data.filter(x=>x.input_tokens!=null&&x.output_tokens!=null);
  if(pairs.length){
    const threshold=median(pairs.map(r=>r.input_tokens));
    const long=pairs.filter(r=>r.input_tokens>threshold),short=pairs.filter(r=>r.input_tokens<=threshold);
    if(long.length)facts.push("有 "+pairs.length+" 条同时记录输入和输出。输入不超过 "+num(threshold)+" token 的 "+short.length+" 条，输出中位数为 "+num(median(short.map(x=>x.output_tokens)))+" token，较长的 "+long.length+" 条为 "+num(median(long.map(x=>x.output_tokens)))+" token。");
  }
  if(unique("session")){
    const rounds=data.filter(r=>r.session!=null&&r.turn!=null);
    const total=new Set(rounds.map(r=>r.session+"-"+r.turn)).size;
    facts.push("观察到 "+unique("session")+" 个会话"+(total?"，其中 "+rounds.length+" 条记录能区分出 "+total+" 个会话轮次":"")+"。");
  }
  const parents=data.filter(r=>r.parent!=null);
  if(parents.length){
    const calls=new Set(values("call"));
    facts.push(parents.filter(r=>calls.has(r.parent)).length+" / "+parents.length+" 条上级调用能在这批数据中找到。");
  }
  if(values("prefix").length)facts.push("相同前缀只说明内容可能重复，实际缓存命中需要另行验证。");
  const limits=data.filter(x=>x.deadline_ms!=null&&x.end_ms!=null);
  if(limits.length)facts.push("有 "+limits.filter(x=>x.end_ms>x.deadline_ms).length+" / "+limits.length+" 条的总耗时超过了响应时限。");
  if(unique("model")>1||unique("tokenizer")>1)facts.push("包含不同模型或分词口径，合计值只能描述本批混合负载。");
  const details=fields.map(k=>{
    const items=values(k);
    return '<tr><th>'+esc(catalog.get(k).label)+'</th><td>'+items.length+' / '+n+'</td><td>'+esc(describe(k,items))+'</td></tr>';
  }).join("");
  return '<p>'+esc(scopes[scope])+' · '+n+' 条有效记录'+(skipped?'，另跳过 '+skipped+' 条无效或超限记录':'')+'。只统计这批记录。</p>'+
    facts.map(s=>'<p>'+esc(s)+'</p>').join("")+
    '<div class="ex-table"><table><thead><tr><th>所选指标</th><th>有值 / 总数</th><th>统计结果</th></tr></thead><tbody>'+details+'</tbody></table></div>';
}
