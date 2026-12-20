import {timeline} from "./history.js";
import {esc,download,localGuide} from "./shared.js";
import {previous} from "./growth.js";
import {inbound} from "./exchange.js";
import {useSpec} from "./recipe.js";
const storage="workload.experiment.notebook.v1";
const kinds={single:"单次运行",optimization:"MOD 开关对照",load:"负载对照",implementation:"两个实现对照",interaction:"交互实验"};
const outcomes={pending:"待验证",met:"符合预期",partial:"部分符合",flat:"未见收益",worse:"性能或质量退化",unknown:"证据不足"};
const triggered={unknown:"尚未确认",yes:"已看到触发证据",no:"未触发"};
const fmt=n=>Number.isFinite(n)?Number(n.toFixed(3)):"未知";
function load(){
  const entries=JSON.parse(localStorage.getItem(storage)||"[]");
  if(!Array.isArray(entries)||entries.some(x=>!x||x.schema!=="workload-note/1"||typeof x.id!=="string"||typeof x.name!=="string"))
    throw Error("invalid history");
  return entries;
}
function title(plan,result){
  const sample=result?.samples[0], cid=plan?.config||sample?.config;
  const purpose=window.studioSnapshot.mod_routes.config_uses[cid]?.join("、");
  const groups=[...new Set(plan?.steps.map(s=>s.label)||result?.samples.map(s=>s.group||"自定义组")||[])];
  const mods=[...new Set(result?.samples.map(s=>s.mod)||[])].join(" / ");
  return [plan?.recipe?.pool,purpose,cid?.slice(0,10),groups.join(" / "),mods].filter(Boolean).join(" · ").slice(0,220);
}
function reportTable(result){
  if(!result)return "";
  return '<div class="ex-table"><table><thead><tr><th>负载组 / 实现</th><th>成功 / 计划</th><th>首字中位数 ms</th><th>端到端 P95 ms</th><th>输出 token/s</th><th>正确率</th></tr></thead><tbody>'+
    result.samples.map(x=>'<tr><td>'+esc(x.group||"自定义组")+' · '+esc(x.mod)+(x.arm==="on"?" 开启":" 关闭")+'</td><td>'+fmt(x.ok)+' / '+fmt(x.n)+'</td><td>'+fmt(x.ttft)+'</td><td>'+fmt(x.tail)+'</td><td>'+fmt(x.rate)+'</td><td>'+(x.accuracy==null?'未评分':fmt(x.accuracy*100)+'%')+'</td></tr>').join("")+'</tbody></table></div>';
}
export function records(root, prior=null, challenge=null){
  let plan=null,result=null,blocked=false;
  root.innerHTML='<section class="portal-form notebook"><h1>实验记录</h1>'+
    '<div class="record-host"></div><div class="history"></div><div role="status" class="saved"></div>'+
    '<div class="site-line guide-shortcuts"><a href="#instances">选择负载</a><a href="#recipe">构造负载</a>'+
    '<button class="text-action" type="button" data-guide="results">如何回传结果</button><button class="text-action" type="button" data-guide="mcp">安装 MCP</button></div>'+
    '<details class="compare-original"><summary>比较完整报告</summary><div class="intake"></div></details>'+
    '<details class="entry"><summary>补充实验观察与复测建议（选填）</summary><div class="site-line"><button class="minor" id="fresh">清空重填</button><button class="minor" id="export">导出有效记录与反馈</button></div>'+
    '<p class="plan-name"></p>'+
    '<label>负载与优化方案<input name="name" maxlength="220" placeholder="从负载方案自动带入，也可手填实验名与 MOD"></label>'+
    '<label>预期效果<input name="expect" maxlength="240" placeholder="例如，长输入组开启 PyramidKV，首字延迟下降，正确率不降低"></label>'+
    '<div class="site-line"><button id="save-plan" class="minor">先保存计划</button></div>'+
    '<div class="previous"></div>'+
    '<div class="site-grid">'+
    '<label>优化机制是否触发<select name="trigger">'+Object.entries(triggered).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join("")+'</select></label>'+
    '<label>是否达到预期<select name="outcome">'+Object.entries(outcomes).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join("")+'</select></label></div>'+
    '<label>判断依据与实际效果<textarea name="observed" rows="2" maxlength="600" placeholder="填写触发计数、性能变化和质量结果。缺失项写明未知。"></textarea></label>'+
    '<label>下一步如何修改或复测<textarea name="followup" rows="2" maxlength="600" placeholder="例如，增加短输入反例，修正推荐门槛，换一批请求复验。"></textarea></label>'+
    '<p>此处是个人观察。报告只核对格式和可比性，无法确认真实执行或机制触发。请勿填写密钥、原文或个人信息。反馈待人工核实，不直接改推荐或实测排名。</p>'+
    '<button id="save-note">保存反馈</button><p class="message" role="status"></p></details>'+
    localGuide("runs","查看本地工作台的原有历史、反馈修订和复验")+
    '</section>';
  const $=s=>root.querySelector(s), field=name=>$('[name="'+name+'"]'), note=$(".message");
  const keys=["name","expect","outcome","trigger","observed","followup"];
  const fillTitle=()=>{if(!field("name").value||field("name").dataset.auto==="1"){
    field("name").value=title(plan,result);field("name").dataset.auto="1";
  }};
  field("name").oninput=()=>{field("name").dataset.auto="";};
  if(prior){
    for(const key of keys)field(key).value=prior[key]||"";
    $(".previous").innerHTML=prior.result?'<h3>上次保存的摘要</h3>'+reportTable(prior.result):"";
  }
  let current=prior;
  function persist(rows){
    try{localStorage.setItem(storage,JSON.stringify(rows));return true;}
    catch{note.textContent="未保存。请检查本机存储空间和浏览器权限。";return false;}
  }
  function history(){
    let rows;
    try{ rows=load(); }
    catch{$(".history").textContent="无法读取本机记录，未覆盖原数据。请检查浏览器存储权限。";return;}
    const live=rows.filter(x=>!x.replaced&&!x.withdrawn);
    $("#export").disabled=!live.length;
    $("#export").onclick=()=>download("workload-feedback.json",JSON.stringify({schema:"workload-feedback/1",review:"pending",entries:live},null,2));
    $(".history").textContent=live.length?"已保存的实验观察与反馈":"";
    for(const r of live.slice().reverse()){
      const item=document.createElement("details");
      item.innerHTML='<summary>'+esc(r.name)+' · '+esc(outcomes[r.outcome])+'</summary>'+
        '<p>'+esc(new Date(r.when).toLocaleString())+'　'+esc(kinds[r.plan?.kind||r.result?.kind]||"手动记录")+' · '+esc(triggered[r.trigger])+(r.result?" · 已导入摘要":" · 未附报告")+'</p>'+
        '<p>预期　'+esc(r.expect)+'</p>'+reportTable(r.result)+'<p>观察　'+esc(r.observed||"待补充")+'</p><p>下一步　'+esc(r.followup||"待补充")+'</p>'+
        '<div class="site-line"><button class="continue">补录结果或修订</button><button class="minor withdraw">撤回记录</button></div>';
      item.querySelector(".continue").onclick=()=>{records(root,r);root.querySelector(".record-tools").open=true;root.querySelector(".entry").open=true;root.querySelector(".entry").scrollIntoView();};
      item.querySelector(".withdraw").onclick=()=>{
        if(!confirm("撤回后保留本机历史，不再列入有效反馈。确定撤回？"))return;
        const latest=load(),old=latest.find(x=>x.id===r.id);
        if(old&&!old.replaced){old.withdrawn=true;if(persist(latest))records(root);}
      };
      if(r.plan?.recipe){
        const reuse=document.createElement("button");reuse.textContent="复用构造条件";reuse.className="minor";
        reuse.onclick=()=>useSpec(r.plan.recipe,"已带入上次的构造条件。修改参数后生成新计划。");
        item.querySelector(".site-line").append(reuse);
      }else if(/^#instances\/detail\/[A-Za-z0-9_.%/-]+$/.test(r.plan?.route)){
        const a=document.createElement("a");a.href=r.plan.route;a.textContent="返回负载详情 →";item.querySelector(".site-line").append(a);
      }
      $(".history").append(item);
    }
    if(rows.length>live.length){
      const archive=document.createElement("details");
      archive.innerHTML='<summary>已修订或撤回 · '+(rows.length-live.length)+'</summary>'+
        rows.filter(x=>x.replaced||x.withdrawn).map(x=>'<p>'+esc(x.name)+' · '+esc(x.observed)+' · '+(x.withdrawn?"已撤回":"已修订")+'</p>').join("");
      $(".history").append(archive);
    }
  }
  function save(onlyPlan){
    const record=Object.fromEntries(keys.map(k=>[k,field(k).value.trim()]));
    const warn=m=>{note.textContent=m;note.scrollIntoView({block:"center"});};
    if(!record.name)record.name=title(plan,result)||"手动观察 · "+new Date().toLocaleDateString();
    if(!record.expect)record.expect="未预设目标";
    if(onlyPlan&&(result||current?.result||record.observed||record.followup||record.outcome!=="pending"||record.trigger!=="unknown"))
      return warn("已有结论或报告，请保存完整记录。");
    if(!onlyPlan&&blocked)return warn("核对未完成。请补齐或重新选择报告，手工记录请先清空导入。");
    if((record.trigger!=="unknown"||record.outcome!=="pending")&&!record.observed)return warn("请补充实际观察和判断依据。");
    if(record.trigger==="no"&&["met","partial","flat","worse"].includes(record.outcome))
      return warn("机制未触发，不能据此判断优化收益。请选择待验证或证据不足。");
    let rows;
    try{rows=load();}catch{return warn("本机存储不可用，无法保存。");}
    const id=crypto.randomUUID();
    if(current){
      const old=rows.find(r=>r.id===current.id&&!r.withdrawn&&!r.replaced);
      if(!old)return warn("记录已更新或撤回，请重新打开。");
      old.replaced=id;
    }
    const entry={...record,when:Date.now(),schema:"workload-note/1",id,previous:current?.id,plan,
      result:result||current?.result||null,review:"pending"};
    if(!persist([...rows,entry]))return;
    current=entry;history();
    note.textContent="已保存在当前浏览器。";
    $(".saved").textContent="已保存「"+record.name+"」。可展开补录报告、修订或复用条件。";
    $(".history").scrollIntoView({block:"center"});
  }
  $("#save-plan").onclick=()=>save(true);
  $("#save-note").onclick=()=>save(false);
  $("#fresh").onclick=()=>{records(root);root.querySelector(".record-tools").open=true;root.querySelector(".entry").open=true;};
  window.Studio.experiment.intake($(".intake"),{
    resume:prior?.plan,
    onPlan:value=>{
      plan=value;
      $(".plan-name").textContent=plan?"已带入 "+kinds[plan.kind]+" · "+title(plan,null):"";
      if(plan)fillTitle();
    },
    onResult:value=>{
      result=value;
      if(result){blocked=false;fillTitle();}
    }
  });
  const card=$(".experiment-review");
  card.querySelector("h2").textContent="比较实验结果";
  card.addEventListener("change",e=>{
    if(e.target.type==="file")blocked=true;
    else if(e.target.tagName==="SELECT"&&!e.target.closest("[aria-live]")){blocked=false;fillTitle();}
  },true);
  card.querySelector("button").addEventListener("click",()=>{
    if(current)return records(root);
    blocked=false;fillTitle();
  });
  if(prior){
    card.querySelector("select").disabled=true;
    if(prior.result){
      card.hidden=true;
      $(".previous").insertAdjacentHTML("beforeend","<p>修订会保留原始结果。如需核对新实验，请新建记录。</p>");
    }
  }
  timeline($(".record-host"),challenge);
  $(".entry").open=!!prior;
  $(".compare-original").open=!!prior&&!prior.result;
  const transfer=document.createElement("div");
  $(".entry").before(transfer);
  inbound(transfer,r=>{
    records(root);
    root.querySelector(".record-tools").open=true;root.querySelector(".entry").open=true;
    root.querySelector('[name="name"]').value=("复测 · "+r.name).slice(0,220);
    root.querySelector('[name="expect"]').value=(r.expect||"").slice(0,240);
    root.querySelector(".entry").scrollIntoView({block:"start"});
  });
  previous(transfer);
  const tools=document.createElement("details");
  tools.className="record-tools";
  tools.innerHTML="<summary>历史批次、复测与备注</summary>";
  transfer.before(tools);
  tools.append(transfer,$(".entry"),$(".notebook > .local-guide"));
  tools.open=!!prior;
  history();
}
