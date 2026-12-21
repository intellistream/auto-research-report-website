import source from "./collector.py?raw";
import groups from "./collection-fields.json";
import {download,esc,copyButton} from "./shared.js";
import {siteClient} from "./client.js";

export const catalog=new Map(Object.values(groups).flat().map(([key,label,unit,type])=>[key,{label,unit,type}]));
export const scopes={unknown:"采样范围未说明",all:"连续记录全部尝试",sample:"部分抽样",accepted:"只记录已接纳的请求",completed:"只有已结束的请求"};
export const enums={status:["completed","failed","timeout","rejected","cancelled","pending"],finish:["eos","limit","stop","error","cancelled"],admission:["accepted","rejected","limited"]};
const basic=["arrival_ms","input_tokens","output_tokens","status"];
const automatic=new Set(["arrival_ms","status","end_ms"]);

export function collector(keys,scope){
  if(!keys.length||new Set(keys).size!==keys.length||keys.some(k=>!catalog.has(k))||!Object.hasOwn(scopes,scope))throw Error("请选择可用的指标和采样范围。");
  const fields=Object.fromEntries(keys.map(k=>[k,catalog.get(k).type]));
  return source.replace(/^SELECTED = [\s\S]*?^SCOPE = "unknown"/m,"SELECTED = "+JSON.stringify(fields)+"\nSCOPE = "+JSON.stringify(scope));
}

function example(keys,logs){
  const title=k=>catalog.get(k).label;
  const help=k=>{
    const {type,unit}=catalog.get(k);
    return title(k)+(unit?"（"+unit+"）":"")+(enums[type]?" · "+enums[type].join(" / "):
      type==="flag"?" · True 或 False":type==="group"?" · 用内部编号分组，不填原文":type==="score"?" · 0 到 100":"");
  };
  const lines=["import workload_trace as trace",""];
  if(logs){
    lines.push("# 把 records 换成你的日志行列表，右侧列名可修改","for item in records:","    trace.record({");
    for(const k of keys)lines.push('        "'+k+'": item.get("'+k+'"),  # '+help(k));
    lines.push("    })");
  }else{
    lines.push("# 在实际请求处使用，替换原有调用名","with trace.request() as row:");
    if(keys.includes("first_ms")){
      lines.push("    for chunk in stream_model(question):","        if has_content(chunk):",'            row.setdefault("first_ms", trace.elapsed(row["start"]))',"        send(chunk)","    # 从流式接口的最终用量及业务记录读数");
    }else lines.push("    response = call_model(question)");
    for(const k of keys.filter(k=>!automatic.has(k)&&k!=="first_ms")){
      const value=!keys.includes("first_ms")&&["input_tokens","output_tokens"].includes(k)?
        "response.usage."+(k==="input_tokens"?"prompt_tokens":"completion_tokens"):'metrics.get("'+k+'")';
      lines.push('    row["'+k+'"] = '+value+"  # "+help(k));
    }
    if(keys.includes("status"))lines.push('    # 异常会自动标记，主动拒绝时设置 row["status"] = "rejected"');
  }
  lines.push("","# 一批请求结束后只调用一次","trace.finish()");
  return lines.join("\n");
}

export function collect(root,load){
  root.innerHTML='<h2>1　选择要分析的信息</h2><p>按你能提供的内容勾选，可以跨组搭配。没有的数据留空即可。</p>'+
    '<div class="site-line field-actions"><strong class="selection-count" aria-live="polite"></strong><button class="minor reset-fields">只选基础 4 项</button><button class="minor clear-fields">清空</button></div>'+
    '<div class="measurement-groups">'+Object.entries(groups).map(([title,items])=>
      '<fieldset><legend><label><input class="group-check" type="checkbox">'+title+'</label></legend>'+
      items.map(([k,label,unit])=>'<label><input type="checkbox" value="'+k+'" data-measure '+(basic.includes(k)?"checked":"")+'>'+label+(unit?' <small>'+unit+'</small>':'')+'</label>').join("")+'</fieldset>').join("")+'</div>'+
    '<div class="scope-line"><label>这批数据包含哪些请求？<select id="coverage">'+Object.entries(scopes).map(([key,text])=>'<option value="'+key+'">'+text+'</option>').join("")+'</select></label><p class="can-tell"></p></div>'+
    '<h2>2　获取对应的采集代码</h2>'+
    '<div class="site-line"><button class="live-source" aria-pressed="true">接入业务代码</button><button class="log-source minor" aria-pressed="false">使用已有日志</button></div>'+
    '<p class="how"></p><div class="site-line"><button class="save">下载所选采集器</button><button class="minor copy">复制接入示例</button></div><pre></pre>'+
    '<p>分组标识只在本批次内转成序号。请勿传入原文、图片、用户身份或密钥。不采集设备和引擎内部信息。</p>'+
    '<h2>3　导入并查看分析</h2><p>在终端粘贴导入码，网页会自动接收并分析这批脱敏数据。每个码仅限一次，10 分钟内有效。按回车可只保存文件。超过 128 条或 16 KiB 时请用文件导入。</p>'+
    '<div class="site-line"><button class="pair">生成导入码</button><button class="minor cancel" hidden>取消接收</button></div><div role="status" class="pair-status"></div>';
  const $=s=>root.querySelector(s);
  const checks=[...root.querySelectorAll("[data-measure]")];
  let logs=false;
  function update(){
    const keys=checks.filter(x=>x.checked).map(x=>x.value);
    for(const group of root.querySelectorAll("fieldset")){
      const box=group.querySelector(".group-check"),n=group.querySelectorAll("[data-measure]:checked").length;
      box.checked=n===group.querySelectorAll("[data-measure]").length;box.indeterminate=!!n&&!box.checked;
    }
    $(".selection-count").textContent="已选 "+keys.length+" / "+catalog.size+" 项";
    const can=[];
    for(const [k,label] of [["arrival_ms","到达节奏"],["input_tokens","输入长度"],["output_tokens","输出长度"],["status","完成情况"],["session","会话分组"],["prefix","前缀重用机会"],["first_ms","首响速度"],["tool_ms","工具耗时"],["doc_tokens","文档规模"],["image_count","图片数量"]]){
      if(keys.includes(k))can.push(label);
    }
    $(".can-tell").textContent=can.length?"可以分析"+can.join("、")+"。":keys.length?"显示所选指标的分布和有效记录数。":"请至少选择一项。";
    $(".save").disabled=$(".copy").disabled=!keys.length;
    $(".save").textContent=keys.length?"下载采集器（"+keys.length+" 项）":"请选择指标";
    $(".copy").textContent="复制接入示例";
    $(".how").textContent="将 workload_trace.py 放到你的 Python 程序旁。"+(logs?"把示例右侧的字段名改为日志列名。时间使用相对毫秒，缺失值用 None。":"将示例中的调用替换成真实接口。"+(keys.some(k=>!automatic.has(k)&&!["first_ms","input_tokens","output_tokens"].includes(k)||keys.includes("first_ms")&&["input_tokens","output_tokens"].includes(k))?"metrics 代表业务已有的指标字典，没有的字段可以删掉。":""))+"更改选择后请重新下载。";
    $("pre").textContent=keys.length?example(keys,logs):"";
    $("pre").hidden=!keys.length;
    $(".save").onclick=()=>download("workload_trace.py",collector(keys,$("#coverage").value),"text/plain");
    copyButton($(".copy"),$("pre"));
  }
  root.querySelector(".measurement-groups").onchange=e=>{
    if(e.target.matches(".group-check"))for(const box of e.target.closest("fieldset").querySelectorAll("[data-measure]"))box.checked=e.target.checked;
    update();
  };
  for(const mode of ["live","log"])$("."+mode+"-source").onclick=()=>{
    logs=mode==="log";
    for(const name of ["live","log"]){
      const b=$("."+name+"-source");b.setAttribute("aria-pressed",String(mode===name));b.classList.toggle("minor",mode!==name);
    }
    update();
  };
  $(".reset-fields").onclick=()=>{for(const box of checks)box.checked=basic.includes(box.value);update();};
  $(".clear-fields").onclick=()=>{for(const box of checks)box.checked=false;update();};
  update();
  const button=$(".pair"),cancel=$(".cancel"),status=$(".pair-status");
  let stop=()=>{};
  button.onclick=async()=>{
    button.disabled=true;status.textContent="正在生成导入码…";
    let active=true,post,slot;
    stop=()=>{active=false;if(post&&slot)post("traffic/read",{slot,cancel:true}).catch(()=>{});status.replaceChildren();cancel.hidden=true;button.disabled=false;};
    cancel.onclick=stop;
    try{
      post=await siteClient();
      if(!active||!root.isConnected)return;
      const result=await post("traffic/start",{});slot=result.slot;
      if(!active||!root.isConnected){stop();return}
      cancel.hidden=false;
      status.innerHTML='<p>请勿分享此码。保持本页打开，脱敏指标仅临时中转，接收后从服务器移除。</p><code>'+esc(result.proof)+'</code> <button class="minor">复制导入码</button>';
      copyButton(status.querySelector("button"),status.querySelector("code"));
      while(active&&root.isConnected){
        await new Promise(resolve=>setTimeout(resolve,2500));
        if(!active||!root.isConnected)break;
        const r=await post("traffic/read",{slot});
        if(!active||!root.isConnected)return;
        if(r.capture){slot=null;status.textContent="已接收脱敏指标。";load(JSON.stringify(r.capture));return;}
      }
    }catch(e){if(active)status.textContent=(e.name==="Error"?e.message:"暂时无法连接。")+" 也可以直接选择脱敏文件。"}
    finally{if(active){if(post&&slot)post("traffic/read",{slot,cancel:true}).catch(()=>{});cancel.hidden=true;button.disabled=false;}}
  };
  return ()=>stop();
}
