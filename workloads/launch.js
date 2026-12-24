import {siteClient} from "./client.js";
import {esc,copyButton} from "./shared.js";

export async function prepare(data, target){
  const client=await siteClient();
  if(!target.isConnected) return;
  const {id}=await client("build",data);
  if(!/^[a-f0-9]{32}$/.test(id))throw Error("没有收到构造编号。");
  for(let i=0;i<180;i++){
    await new Promise(resolve=>setTimeout(resolve,i<4?450:1250));
    if(!target.isConnected)return;
    const response=await fetch("/api/workloads/v1/build/"+id,{credentials:"same-origin",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error("构造任务已过期或账号不可用，请重新登录后再试。");
    const row=await response.json();
    if(row.state==="failed")throw Error(row.error||"网站无法生成这份负载。");
    if(row.state==="claimed")throw Error("任务已经领取，请查看实验服务器的日志。");
    if(row.state==="building")continue;
    if(row.config!==data.config||row.state!==(data.preview?"profile":"ready"))throw Error("配置已经改变，请重新构造。");
    return row;
  }
  throw Error("网站构造超时，没有发起推理。");
}

export function explain(e){
  return e instanceof TypeError||e?.name==="TimeoutError"?"连接中断。网站没有发起推理，请检查网络。":e.message;
}

const drafts=new WeakMap();
export function launch(root, intent, goal, manifest){
  const draft=drafts.get(root)||{ports:new Map()};
  drafts.set(root,draft);
  const label=s=>s.mod==="baseline"?"推理服务":s.mod+(s.arm==="on"?" 开启":" 关闭");
  const targets=[...new Set(intent.steps.map(label))];
  const portKey=name=>targets[Number(name.slice(4))];
  const remembered=name=>name.startsWith("port")?draft.ports.get(portKey(name)):draft[name];
  const number=(name,title,value,max)=>'<label>'+esc(title)+'<input type="number" name="'+name+'" min="1" step="1" max="'+max+'" required value="'+esc(remembered(name)??value)+'"></label>';
  const form=document.createElement("form");
  form.className="web-run";
  const managed=draft.mode!=="existing";
  const mods=[...new Set(intent.steps.map(s=>s.mod).filter(m=>m!=="baseline"))];
  const steps=intent.steps.map(s=>esc(s.label)).join(" → ");
  form.innerHTML='<h3>运行实验</h3><div class="run-mode" role="group" aria-label="运行方式">'+
    '<button type="button" data-mode="script" aria-pressed="'+managed+'">直接运行脚本</button>'+
    '<button type="button" data-mode="existing" aria-pressed="'+(!managed)+'">使用已有服务</button></div>'+
    (managed?'<p>把命令粘贴到已安装 vLLM 的 Linux 服务器。脚本在本机启动模型，完成一组后关闭，再运行下一组。无需开放外网端口。</p>'+
      '<div class="run-grid"><label class="wide">服务器上的模型目录<input name="path" placeholder="/models/Qwen2.5-7B-Instruct" required maxlength="1024"></label>'+
      '<label>设备<select name="devices"><option value="inherit">沿用服务器分配</option><option value="cuda">NVIDIA GPU</option><option value="ascend">昇腾 NPU</option></select></label>'+
      '<label class="card-ids">设备编号<input name="ids" placeholder="例如 0,1" maxlength="200"></label>'+
      number("tp","张量并行度",1,64)+number("parallel","最大并发",1,128)+'</div>'+
      (mods.length?'<div class="run-note"><b>同机按顺序运行</b><p>'+steps+'</p>请先安装对应实现。'+
        (mods.includes("pyramidkv-ascend-migration")?'Ascend PyramidKV 需设置 VLLM_ASCEND_PYRAMIDKV_CONFIG，脚本自动切换 VLLM_ASCEND_PYRAMIDKV_ENABLED。':'')+
        (mods.some(m=>m!=="pyramidkv-ascend-migration")?'其他实现需在服务器用 STUDIO_MOD_SWITCHES 指定本机已支持的 0/1 开关。<details><summary>如何指定开关</summary>示例（把示例变量替换为该实现真实的开关名）<pre>'+esc("export STUDIO_MOD_SWITCHES='"+JSON.stringify(Object.fromEntries(mods.filter(m=>m!=="pyramidkv-ascend-migration").map((m,i)=>[m,"MY_MOD_"+i+"_ENABLED"])))+"'")+'</pre>没有独立开关的实现请用已有服务模式。</details>':'')+
        '<p>未配置开关时整批停止。是否触发优化需核对引擎计数。</p></div>':''):
      '<p>使用已启动的 vLLM 兼容服务，命令只连接本机，不启停服务。需支持流式返回 token ID。</p><div class="run-grid">'+
      '<label>模型服务别名<input name="model" required maxlength="192" placeholder="与 /v1/models 中的 id 一致"></label>'+
      targets.map((title,i)=>number("port"+i,title+"端口",8000+i,65535)).join("")+number("parallel","最大并发",1,128)+'</div>')+
    '<label class="run-toggle"><input name="prefill" type="checkbox">只测首字（各组输出上限须为 1）</label>'+
    '<details><summary>高级设置</summary><div class="run-grid">'+
    (managed?number("localPort","本机临时端口",8000,65535)+number("startup","模型启动时限（秒）",600,3600):"")+
    number("context","上下文上限（token）",32768,1048576)+number("duration","每组时限（秒）",600,86400)+
    number("timeout","单次超时（秒）",60,86400)+number("failures","每组失败上限",3,5000)+
    '<label>环境标识<input name="environment" required maxlength="100" value="default"></label></div>'+
    '<p>更换版本、硬件或缓存条件时请修改环境标识。不要填密钥。</p></details>'+
    '<button type="submit">核对负载并生成一条运行命令</button><div class="launch-result" role="status"></div>';
  root.append(form);
  const out=form.querySelector(".launch-result"),button=form.querySelector('[type="submit"]');
  for(const name of ["model","environment","path","devices","ids"])if(draft[name]&&form.elements.namedItem(name))form.elements.namedItem(name).value=draft[name];
  for(const b of form.querySelectorAll("[data-mode]"))b.onclick=()=>{
    if(b.getAttribute("aria-pressed")==="true")return;
    draft.mode=b.dataset.mode;
    root.replaceChildren();
    launch(root,intent,goal,manifest);
  };
  function syncDevice(){
    if(!managed)return;
    const hide=form.elements.devices.value==="inherit";
    form.querySelector(".card-ids").hidden=hide;
    form.elements.ids.disabled=hide;
    form.elements.ids.required=!hide;
  }
  syncDevice();
  const prefill=form.elements.namedItem("prefill");
  prefill.checked=draft.prefill===true;
  form.addEventListener("invalid",e=>{
    const section=e.target.closest("details");
    if(section)section.open=true;
  },true);
  let version=0;
  form.oninput=e=>{
    const {name,value}=e.target;
    if(name.startsWith("port"))draft.ports.set(portKey(name),value);
    else if(name)draft[name]=e.target.type==="checkbox"?e.target.checked:value;
    syncDevice();version++;out.replaceChildren();button.disabled=false;button.textContent="核对负载并生成一条运行命令";
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if(button.disabled)return;
    const rev=++version,values=new FormData(form);
    const steps=intent.steps.map(s=>({group:s.group,mod:s.mod,arm:s.arm,port:Number(values.get(managed?"localPort":"port"+targets.indexOf(label(s))))}));
    if(!managed&&new Set(steps.map(s=>s.port)).size!==targets.length){out.textContent="对照服务必须使用不同端口。";return;}
    const data={config:intent.config,recipe:intent.recipe??null,manifest:manifest??null,study:intent.study,steps,goal,
      managed,model:managed?"studio-local":values.get("model").trim(),environment:values.get("environment").trim(),prefill:values.has("prefill")};
    for(const k of ["context","parallel","duration","timeout","failures"])data[k]=Number(values.get(k));
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/.test(data.model)){out.textContent="请填写服务中的模型 id，不能包含空格。";return;}
    if(data.prefill&&/^(throughput|correct):/.test(goal)){out.textContent="首字诊断请选择延迟或成功率目标。";return;}
    if(data.prefill&&data.recipe){
      const invalid=data.recipe.pool.split("+").some(key=>
        (data.recipe.mix?.options?.[key]?.max_new_tokens??data.recipe.max_new_tokens)!==1);
      if(invalid){out.textContent="只测首字要求所有来源的输出上限都是 1。请修改各组上限并重新构造，或取消只测首字。";return;}
    }
    let suffix="";
    if(managed){
      const local={path:values.get("path").trim(),devices:values.get("devices"),ids:(values.get("ids")||"").trim(),tp:Number(values.get("tp")),timeout:Number(values.get("startup"))};
      if(!local.path.startsWith("/")||/[\r\n]/.test(local.path)){out.textContent="请填写实验服务器上的模型绝对路径。";return;}
      if(local.devices!=="inherit"&&(!/^(0|[1-9]\d*)(,(0|[1-9]\d*))*$/.test(local.ids)||new Set(local.ids.split(",")).size!==local.tp||local.ids.split(",").length!==local.tp)){
        out.textContent="设备编号不能重复，数量须与张量并行度一致。";return;
      }
      // Local machine specifics stay in the copied command, never in the build request.
      suffix=" "+btoa(Array.from(new TextEncoder().encode(JSON.stringify(local)),x=>String.fromCharCode(x)).join(""));
    }
    if(!/^[A-Za-z0-9_.-]+$/.test(data.environment)){form.querySelector("input[name=environment]").closest("details").open=true;out.textContent="环境标识请使用字母、数字、点、下划线或短横线。";return;}
    button.disabled=true;out.textContent="网站正在选取材料并逐组回读，尚未发起推理…";
    try{
      const result=await prepare(data,form);
      if(!form.isConnected||version!==rev||!result)return;
      if(result.groups.length!==steps.length||!result.command.startsWith("python3 -I -S -c "))throw Error("执行信息不完整。");
      out.innerHTML='<h4>已核验 '+result.requests+' 条请求 · 合计最多输出 '+result.output+' token</h4>'+
        result.groups.map((g,i)=>'<p>'+esc(intent.steps[i].label)+' · '+g.requests+' 条 · 输入 '+g.min+'–'+g.max+' token · 最后到达 '+g.last_ms+' ms</p>').join("")+
        '<p>确认预算后在实验服务器粘贴一次。需要 Python 3.11、能访问研报站、当前目录可写。命令最多 15 分钟有效，只能领取一次，请勿转发。运行后可选择回传摘要。</p>'+
        '<button type="button" class="run-copy">复制运行命令</button><details><summary>查看命令和分词器校验值</summary><pre></pre><p>分词器 SHA-256 · '+esc(result.tokenizer)+'</p></details>';
      const pre=out.querySelector("pre");
      pre.textContent=result.command+suffix;
      copyButton(out.querySelector(".run-copy"),pre);
      button.textContent="已生成，领取后请勿重复运行";
      // Editing any field invalidates this view. Never resubmit on a failed copy.
      setTimeout(()=>{if(form.isConnected&&rev===version){out.textContent="命令已过期。如已领取，请先检查运行日志。";button.disabled=false;}},result.expires_in*1000);
    }catch(err){if(form.isConnected&&rev===version){button.disabled=false;out.textContent=explain(err);}}
  };
}
