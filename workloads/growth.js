import {workspace} from "./workspace-context.js";
import {esc,download} from "./shared.js";
import {numberField} from "./materials.js";
import {links} from "./bridge.js";

const methods=["last","seasonal","drift"];
const names=["沿用前一期","参考周期同期","延续近期趋势"];
const key="workload.forecasts.1";
const pretty=x=>x==null?"缺测":x.toLocaleString("zh-CN",{maximumFractionDigits:3});
// Same chronological split, missing slots and baseline gates as factors/evolution.py.
export function rolling(values,season,horizon,domain="nonnegative"){
  if(!Array.isArray(values)||!values.length||values.length>10000||values.some(x=>x!==null&&
    (!Number.isFinite(x)||Math.abs(x)>1e15||(domain!=="integer"&&x<0)||(domain==="ratio"&&x>1)))||
    !values.some(Number.isFinite)||!Number.isInteger(season)||season<2||!Number.isInteger(horizon)||horizon<1)
    throw Error("请输入同一口径的有效观测，保留空位并核对周期和跨度。");
  const limit=v=>domain==="integer"?v:Math.max(0,domain==="ratio"?Math.min(1,v):v);
  function predict(i){
    const last=values[i], prior=values[i-season], seasonal=values[i+horizon-Math.ceil(horizon/season)*season];
    if([last,prior,seasonal].some(v=>v==null))return null;
    return {last,seasonal,drift:limit(last+horizon*(last-prior)/season)};
  }
  const folds=[];
  for(let i=2*season-1;i<values.length-horizon;i++){
    const p=predict(i),v=values[i+horizon];
    folds.push(!p||v==null?null:methods.map(k=>Math.abs(v-p[k])));
  }
  function scores(data){
    const good=data.filter(Boolean);
    if(!good.length)return {};
    return Object.fromEntries(methods.map((k,i)=>{
      const xs=good.map(r=>r[i]).sort((a,b)=>a-b);
      return [k,{n:xs.length,mae:xs.reduce((a,b)=>a+b,0)/xs.length,p90_absolute_error:xs[Math.ceil(.9*xs.length)-1]}];
    }));
  }
  const development=scores(folds.slice(0,-4)),confirmation=scores(folds.slice(-4));
  const prediction=predict(values.length-1);
  const out={development,confirmation,prediction,forecast:null,error_band:null};
  if(!(development.last?.n>=4&&confirmation.last?.n===4))return {...out,reason:"可比较的历史不足。前段至少需要四个有效预测点，最后四点也要完整。"};
  for(const {last,seasonal,drift} of [development,confirmation])
    if(drift.mae>=Math.min(last.mae,seasonal.mae)||drift.p90_absolute_error>Math.min(last.p90_absolute_error,seasonal.p90_absolute_error))
      return {...out,reason:"近期趋势在两个阶段没有稳定优于简单方法，暂不给出预测。"};
  if(!prediction)return {...out,reason:"近期观测有缺失。"};
  const radius=confirmation.drift.p90_absolute_error;
  return {...out,forecast:prediction.drift,error_band:[limit(prediction.drift-radius),limit(prediction.drift+radius)]};
}
let carry=null;
export function transferHistory(values,width){
  carry={values,width};workspace.Studio.router.go("growth/self");
}
const history=()=>JSON.parse(localStorage.getItem(key)||"[]");
export function previous(root){
  const block=document.createElement("details");block.className="local-guide";
  root.append(block);
  const render=()=>{
    block.innerHTML='<summary>历史预测与到期复核</summary>'+links([["growth/self","录入历史数据并回测"]]);
    let data;
    try{data=history();}catch{block.append("无法读取此浏览器中的预测。");return;}
    if(!data.length)block.append("此浏览器还没有保存过预测。");
    for(const s of data){
      const row=document.createElement("section");
      row.innerHTML='<h3>'+esc(s.name)+' · '+esc(s.population)+' · '+esc(s.evidence)+'</h3><p>'+esc(s.category==="fixture"?"演示序列":"业务序列")+'，目标时刻 '+esc(s.time)+'，预测 '+esc(pretty(s.forecast))+' '+esc(s.unit)+'</p>';
      if(s.actual!=null){
        row.insertAdjacentHTML("beforeend",'<p>到期观测 '+esc(pretty(s.actual))+'。各方法绝对误差为 '+methods.map((k,i)=>names[i]+" "+esc(pretty(Math.abs(s.actual-s.prediction[k])))).join("，")+'</p>');
      }else{
        row.insertAdjacentHTML("beforeend",'<form><label>目标时刻的同口径实际值<input required type="number" step="any" max="'+(s.kind==="ratio"?1:1e15)+'" min="'+(s.kind==="integer"?-1e15:0)+'"></label><button>保存观测并核对</button></form>');
        row.querySelector("form").onsubmit=e=>{
          e.preventDefault();
          try{
            const fresh=history(),matched=fresh.find(t=>t.id===s.id);
            if(matched&&matched.actual==null){matched.actual=+row.querySelector("input").value;localStorage.setItem(key,JSON.stringify(fresh));}
            render();
          }catch{row.append("存储不可用，观测未保存。");}
        };
      }
      block.append(row);
    }
  };
  render();
}
export function forecast(root){
  const factors=workspace.studioSnapshot.factor_index.factors.filter(r=>r.kind!=="boolean");
  root.innerHTML='<section class="portal-form"><h1>用业务历史检验预测</h1>'+
    links([["growth","查看六个演进主题"],["report","从流量生成时间序列"]])+
    '<p>用相同业务人群、时间间隔和测量口径的观测值比较三种方法。留出最后四期，检查趋势能否延续。</p>'+
    '<button class="minor" id="series-demo">试用等间隔示例</button>'+
    '<form class="builder"><div class="site-grid"><label>数据性质<select name="category"><option value="observed">实际业务观测</option><option value="fixture">示例或假设</option><option value="capability">模型能力上限</option><option value="benchmark">评测点</option></select></label>'+
    '<label>观测因素<select name="factor">'+factors.map(x=>'<option value="'+esc(x.ref)+'">'+esc(x.name)+' · '+esc(x.unit)+'</option>').join("")+'</select></label>'+
    '<label>业务范围与模型<input name="population" maxlength="100" required></label><label>证据版本与测量口径<input name="evidence" maxlength="160" required></label>'+
    numberField("start","起始时刻",0,0,1e12)+numberField("step","观测间隔",1,1,1e12)+numberField("season","周期含有几期",3,2,5000)+numberField("horizon","向后预测几期",1,1,5000)+numberField("stress","压力试算倍数",2,1,100,"any")+'</div>'+
    '<label>按时间顺序填写，逗号隔开，缺失保留空位<textarea required rows="3" maxlength="200000" name="series"></textarea></label><button>比较历史误差</button></form><div class="portal-output" aria-live="polite"></div>'+'</section>';
  const form=root.querySelector("form"),f=form.elements,out=root.querySelector(".portal-output");
  const review=document.createElement("div");
  out.after(review);
  previous(review);
  f.factor.value="F-WORK-01@2";
  form.oninput=()=>out.replaceChildren();
  root.querySelector("#series-demo").onclick=()=>{
    form.reset();out.replaceChildren();f.category.value="fixture";f.factor.value="F-WORK-01@2";f.population.value="合成窗口";f.evidence.value="固定采样示例";
    f.series.value=Array.from({length:18},(_,i)=>100+i*12).join(", ");
  };
  if(carry){
    f.series.value=carry.values.join(",");f.step.value=carry.width;carry=null;
    f.category.value="fixture";out.textContent="已带入各窗口的输入总量，未观测的窗口保留为空。请确认窗口覆盖、数据性质和测量口径。";
  }
  form.onsubmit=e=>{
    e.preventDefault();out.replaceChildren();
    try{
      const values=f.series.value.split(/[,，\n]/).map(x=>x.trim()?Number(x):null);
      const factor=factors.find(x=>x.ref===f.factor.value);
      const result=rolling(values,+f.season.value,+f.horizon.value,factor.kind);
      const time=+f.start.value+(values.length-1+Number(f.horizon.value))*f.step.value;
      if(!Number.isSafeInteger(time))throw Error("请减小时间跨度。");
      const pressure=values.at(-1)==null?null:values.at(-1)*f.stress.value;
      out.innerHTML='<p>最新观测 '+pretty(values.at(-1))+'，压力假设 '+(factor.kind==="ratio"&&pressure>1?"超过比例上限":pretty(pressure))+' '+esc(factor.unit)+'。压力倍数仅供设计实验。</p>';
      if(!["observed","fixture"].includes(f.category.value)){out.append("能力上限和评测点不能用作业务流量预测。");return;}
      out.insertAdjacentHTML("beforeend",'<h2>'+(f.category.value==="fixture"?"示例 · ":"")+(result.reason||("目标时刻 "+time+"，预计 "+pretty(result.forecast)+" "+esc(factor.unit)))+'</h2>'+
        (result.error_band?'<p>末段绝对误差 P90 对应范围 '+result.error_band.map(pretty).join(" – ")+'。仅描述历史误差。</p>':"")+
        '<div class="ex-table"><table><tr><th>平均绝对误差 / P90</th><th>前段 '+(result.development.last?.n||0)+' 期</th><th>末段 '+(result.confirmation.last?.n||0)+' 期</th></tr>'+
        methods.map((k,i)=>'<tr><th>'+names[i]+'</th>'+[result.development,result.confirmation].map(a=>'<td>'+pretty(a[k]?.mae)+' / '+pretty(a[k]?.p90_absolute_error)+'</td>').join("")+'</tr>').join("")+'</table></div>');
      if(result.forecast==null)return;
      const entry={id:crypto.randomUUID(),...result,time,category:f.category.value,population:f.population.value,evidence:f.evidence.value,
        unit:factor.unit,ref:factor.ref,name:factor.name,kind:factor.kind,season:+f.season.value,horizon:+f.horizon.value,step:+f.step.value};
      out.insertAdjacentHTML("beforeend",'<div class="site-line"><button id="keep-series">保存在此浏览器，稍后核对</button><button class="minor" id="save-series">导出预测摘要</button></div>');
      out.querySelector("#save-series").onclick=()=>download("forecast-summary.json",JSON.stringify(entry,null,2));
      out.querySelector("#keep-series").onclick=e=>{
        try{localStorage.setItem(key,JSON.stringify([entry,...history()]));e.target.disabled=true;e.target.textContent="已保存";review.replaceChildren();previous(review);review.querySelector("details").open=true;}catch{out.append("本机存储不可用。");}
      };
    }catch(err){out.textContent=err.message;}
  };
}
