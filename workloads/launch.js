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
  form.innerHTML='<h3>在实验服务器运行</h3><p>填写服务器上已经启动的 vLLM 兼容服务。请确认模型分词器与负载一致，支持流式返回 token ID。不要填密钥。</p>'+
    '<div class="ex-fields"><label>模型服务别名<input name="model" maxlength="192" required placeholder="与 /v1/models 中的 id 一致"></label>'+
    targets.map((title,i)=>number("port"+i,title+"端口",8000+i,65535)).join("")+
    number("parallel","最大并发",1,128)+'</div>'+
    (targets.length>1?'<p>请为两种配置分别启动服务，保持模型、硬件和其他条件一致。命令依次运行所有组，不能代替 MOD 生效核查。</p>':'')+
    '<details><summary>上下文、时限与失败上限</summary><div class="ex-fields">'+
    number("context","上下文上限（token）",32768,1048576)+number("duration","每组时限（秒）",600,86400)+
    number("timeout","单次超时（秒）",60,86400)+number("failures","每组失败上限",3,5000)+
    '<label>环境标识<input name="environment" required maxlength="100" pattern="[a-zA-Z0-9_.\\-]+" value="default"></label></div>'+
    '<p>记录版本、设备、缓存状态时请使用代号。并发受失败上限约束。环境变化时请更换标识。</p></details>'+
    '<label><input name="prefill" type="checkbox"> 只测首字（每条输出上限须为 1）</label>'+
    '<p>网站将按选定的公开来源核对实际请求。命令只在当前终端连接本机服务，结果默认保留在服务器。</p>'+
    '<button type="submit">核对负载并生成一条运行命令</button><div class="launch-result" role="status"></div>';
  root.append(form);
  const out=form.querySelector(".launch-result"),button=form.querySelector('[type="submit"]');
  for(const name of ["model","environment"])if(draft[name])form.elements.namedItem(name).value=draft[name];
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
    version++;out.replaceChildren();button.disabled=false;button.textContent="核对负载并生成一条运行命令";
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if(button.disabled)return;
    const rev=++version,values=new FormData(form);
    const steps=intent.steps.map(s=>({group:s.group,mod:s.mod,arm:s.arm,port:Number(values.get("port"+targets.indexOf(label(s))))}));
    if(new Set(steps.map(s=>s.port)).size!==targets.length){out.textContent="对照服务必须使用不同端口。";return;}
    const data={config:intent.config,recipe:intent.recipe??null,manifest:manifest??null,study:intent.study,steps,goal,
      model:values.get("model").trim(),environment:values.get("environment").trim(),prefill:values.has("prefill")};
    for(const k of ["context","parallel","duration","timeout","failures"])data[k]=Number(values.get(k));
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/.test(data.model)){out.textContent="请填写服务中的模型 id，不能包含空格。";return;}
    if(data.prefill&&/^(throughput|correct):/.test(goal)){out.textContent="首字诊断请选择延迟或成功率目标。";return;}
    if(data.prefill&&data.recipe){
      const invalid=data.recipe.pool.split("+").some(key=>
        (data.recipe.mix?.options?.[key]?.max_new_tokens??data.recipe.max_new_tokens)!==1);
      if(invalid){out.textContent="只测首字要求所有来源的输出上限都是 1。请修改各组上限并重新构造，或取消只测首字。";return;}
    }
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
      pre.textContent=result.command;
      copyButton(out.querySelector(".run-copy"),pre);
      button.textContent="已生成，领取后请勿重复运行";
      // Editing any field invalidates this view. Never resubmit on a failed copy.
      setTimeout(()=>{if(form.isConnected&&rev===version){out.textContent="命令已过期。如已领取，请先检查运行日志。";button.disabled=false;}},result.expires_in*1000);
    }catch(err){if(form.isConnected&&rev===version){button.disabled=false;out.textContent=explain(err);}}
  };
}
