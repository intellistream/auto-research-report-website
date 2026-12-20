import {esc,download,copyButton} from "./shared.js";
import {links,goLocal} from "./bridge.js";
export const numberField=(name,label,value,min=0,max=5000,step=1)=>'<label>'+label+'<input required name="'+name+'" type="number" min="'+min+'" max="'+max+'" step="'+step+'" value="'+value+'"></label>';
const checkbox=(key,label)=>'<label class="flag"><input type="checkbox" name="'+key+'">'+label+'</label>';
export function verifyCommands(out,spec,material=false){
  const cli="python -I -m llm_serving_workloads.studio";
  // Never interpolate a material file, prompts, free text or trace rows in a command.
  const input=material?'spec="$'+'{STUDIO_INPUT:?请先设置本机配置文件路径}"':
    "spec=\"$out/spec.json\"\nprintf '%s\\n' '"+JSON.stringify(spec).replaceAll("'","\\u0027")+"' > \"$spec\"";
  const preview='umask 077\nout=$(mktemp -d) && echo "$out"\n'+input+'\n'+cli+' preview --spec "$spec" > "$out/preview.json" && cat "$out/preview.json"';
  const build=cli+' build "$out/preview.json" --spec "$spec" --confirm > "$out/receipt.json" &&\n'+
    'id=$(python -I -c \'import json,sys; print(json.load(open(sys.argv[1]))["build_id"])\' "$out/receipt.json") &&\n'+cli+' validate "$id" && echo "$id"';
  out.insertAdjacentHTML("beforeend",'<h3>在服务器核验并构造</h3>'+
    (material?'<p>原文或轨迹不会写入命令。请在获准环境中保存这份配置，并将 STUDIO_INPUT 设为文件路径。配置包含材料，切勿公开。</p><button class="minor spec-save">保存本地配置</button>':'')+
    '<p>在<button type="button" class="text-action" data-guide="server">已安装工作台</button>且有权读取材料的 Bash 环境中执行。核对预览的 feasible 为 true 后，再在同一终端确认构造。</p><div class="cmd-pair"></div>'+
    '<p>构造成功会打印批次编号。可以在该服务器的实验记录中按编号复查。使用专用执行器时需单独适配模型和输入格式。</p>'+
    links([["runs","记录实验预期和反馈"]])+goLocal("runs","查看服务器批次"));
  if(material)out.querySelector(".spec-save").onclick=()=>download("studio-input.json",JSON.stringify(spec));
  for(const [title,cmd] of [["1　复制预览命令",preview],["2　复制构造与回读命令",build]]){
    const row=document.createElement("div");
    row.innerHTML='<button type="button">'+title+'</button><details><summary>查看命令</summary><pre></pre></details>';
    const pre=row.querySelector("pre");pre.textContent=cmd;copyButton(row.querySelector("button"),pre);
    out.querySelector(".cmd-pair").append(row);
  }
}
export function imageSlots(n,images,inside){
  if(n%10||n<10||n>5000)throw Error("图片突发要求总请求数为 10 的倍数，最多 5,000 条。");
  const free=Array.from({length:n},(_,i)=>i).filter(i=>i%10>=6);
  const middle=free.filter(i=>n<=4*i&&4*i<3*n);
  const max=inside?free.length:middle.length;
  if(images<1||images>max)throw Error("保持六成文本位置固定时，该方案可放 1 到 "+max+" 张图。");
  const spread=Array.from({length:images},(_,i)=>free[Math.floor(i*free.length/images)]);
  const quota=new Map();
  for(const i of spread)quota.set(Math.floor(i/100),1+(quota.get(Math.floor(i/100))||0));
  const concentrated=inside?free.filter(i=>{
    const k=Math.floor(i/100),n=quota.get(k)||0;
    if(n)quota.set(k,n-1);
    return n>0;
  }):middle.slice(0,images);
  return {spread,concentrated};
}
function schedule(values,n){
  const counts=new Array(10).fill(0);
  for(const i of values)counts[Math.floor(i*10/n)]++;
  return '<div class="slot-plot" aria-label="按发送顺序分成十段">'+counts.map(v=>'<div><b>'+v+'</b><i style="height:'+Math.round(72*v/Math.max(...counts))+'px"></i></div>').join("")+'</div>';
}
export function templates(root){
  root.innerHTML='<section class="portal-form"><h1>构造专用对照组</h1>'+
    links([["recipe","多源与自然语言构造"],["recipe/own","使用自己的文本"],["instances","全部现成负载"]])+
    '<form class="builder"><div class="site-grid"><label>要比较什么<select name="mode"><option value="image_burst">图片集中到达</option><option value="prefix_revisit">相同长前缀的重访顺序</option></select></label>'+
    '<label class="picture">图片来源<select name="source"><option>CHARTQA</option><option>DOCVQA</option></select></label>'+
    numberField("count","每组请求数",100,1)+numberField("images","每组图片数",20,1,1000)+
    numberField("max_new_tokens","每条输出上限",128,1,8192)+numberField("seed","随机种子",42,0,2147483647)+'</div>'+
    checkbox("inside","在每个 10 秒窗口内集中，保持每窗图片数相同")+
    '<div class="summary"></div><button>生成这两组的构造命令</button></form><div class="portal-output"></div>'+goLocal("preview","使用原件预览专用模板")+'</section>';
  const form=root.querySelector("form"),f=form.elements,summary=form.querySelector(".summary"),out=root.querySelector(".portal-output");
  function update(){
    out.replaceChildren();
    const image=f.mode.value==="image_burst";
    for(const key of ["images","source","inside"]){
      f[key].closest("label").hidden=!image;f[key].disabled=!image;
    }
    const spec={mode:f.mode.value,count:+f.count.value,seed:+f.seed.value,max_new_tokens:+f.max_new_tokens.value,source:image?f.source.value:"LOCOMO",images:image?+f.images.value:0};
    form.querySelector("button").disabled=true;
    try{
      if(!form.checkValidity())throw Error("请核对数量和上限。");
      if(image){
        if(f.inside.checked)spec.concentration="within_10s";
        const {spread,concentrated}=imageSlots(spec.count,spec.images,f.inside.checked);
        summary.innerHTML='<b>每组分成十段，下图是每段计划放入的图片数</b><h3>均匀分散</h3>'+schedule(spread,spec.count)+'<h3>集中放置</h3>'+schedule(concentrated,spec.count);
      }else{
        summary.textContent="用同一批 LoCoMo 对话，比较集中访问同一前缀和交错访问多个前缀。回读时先确认确实产生重访距离差异，再核对缓存命中、逐出和首字延迟。";
      }
      form.querySelector("button").disabled=false;return spec;
    }catch(e){summary.textContent=e.message;}
  }
  f.mode.onchange=()=>{f.count.value=f.mode.value==="image_burst"?"100":"160";update();};
  form.oninput=update;
  form.onsubmit=e=>{e.preventDefault();const spec=update();if(spec)verifyCommands(out,spec);};
  update();
}

const rowFields=["id","source_id","prompt","input_tokens","reference_tokens","prefix_group","session_id","turn","parent_id","arrival_ms","image_count"];
export function validateRows(raw,preserve,replay){
  const text=raw.trim();
  if(!text)throw Error("请先选择文件、粘贴材料或试用示例。");
  let doc;
  try{doc=JSON.parse(text);}catch{
    doc=text.split(/\r?\n/).map((s,i)=>{try{return JSON.parse(s);}catch{throw Error("第 "+(i+1)+" 行不是有效的 JSON。");}});
  }
  const rows=Array.isArray(doc)?doc:[doc];
  if(rows.length<1||rows.length>10000)throw Error("一次可选 1 到 10,000 行。");
  const seen=new Set(),groups=new Set(),turns=new Map(),bytes=new TextEncoder();
  let last=-1;
  for(const [i,row] of rows.entries()){
    const fail=message=>{throw Error("第 "+(i+1)+" 行"+message);};
    if(!row||typeof row!=="object"||Object.keys(row).some(k=>!rowFields.includes(k)))fail("含不支持的字段，请去掉答案、路径和身份信息。");
    for(const key of ["id","source_id","prompt","parent_id","session_id","prefix_group"]){
      if(!["id","prompt","source_id"].includes(key)&&!(key in row))continue;
      if(typeof row[key]!=="string"||!row[key].trim()||bytes.encode(row[key]).length>(key==="prompt"?262144:256))fail("请核对 "+key+"。");
    }
    for(const k of ["input_tokens","reference_tokens","turn","arrival_ms","image_count"]){
      if(k in row&&(!Number.isSafeInteger(row[k])||row[k]<0||row[k]>1e12))fail("的 "+k+" 须是有效非负整数。");
    }
    if(row.image_count)fail("有图，请用图文模板并一同绑定媒体。");
    if(seen.has(row.id))fail("请求编号重复。");
    if(row.parent_id&&!seen.has(row.parent_id))fail("前驱请求必须先出现。");
    seen.add(row.id);
    const group=JSON.stringify([row.source_id,row.session_id]);
    if(row.session_id)groups.add(group);
    if(preserve){
      if(!row.session_id||row.turn==null||row.turn<=(turns.get(group)??-1))fail("须有会话编号和递增轮次。");
      turns.set(group,row.turn);
    }
    if(replay&&(row.arrival_ms==null||row.arrival_ms<last||row.arrival_ms>604800000))fail("请按原始相对毫秒排序，时长最多七天。");
    last=row.arrival_ms;
  }
  return {rows,sessions:groups.size};
}
export function own(root){
  root.innerHTML='<section class="portal-form"><h1>使用自己的文本和会话</h1>'+
    links([["recipe","按来源构造"],["preview","专用对照模板"],["local","登记数据集"]])+
    '<p>只使用获准的公开材料。每行包含请求编号 id、来源 source_id 和正文字段 prompt。回放原时刻需 arrival_ms，保留会话需 session_id 和递增的 turn。不要放入答案或密钥。</p>'+
    '<div class="site-line"><button id="own-demo">载入两段会话示例</button><label>选择 JSON 或 JSONL<input type="file" accept=".json,.jsonl"></label></div>'+
    '<form class="builder"><label>编辑材料<textarea rows="6" required maxlength="16777216" name="rows" autocomplete="off"></textarea></label>'+
    '<div class="site-grid"><label>到达时间<select name="timing"><option value="replay">按原时刻回放</option><option value="uniform">匀速</option><option value="burst">突发</option><option value="poisson">泊松到达</option></select></label>'+
    '<label>排列顺序<select name="order"><option value="original">保持原序</option><option value="clustered">同组集中</option><option value="interleaved">组间交错</option></select></label>'+
    numberField("count","选取请求数",4,1)+numberField("max_new_tokens","每条输出上限",128,1,65536)+numberField("rate","每秒请求数",2,0.001,100000,0.001)+'</div>'+
    checkbox("keep","保持整段会话和轮次")+checkbox("ok","已获准在本地处理这批公开文本")+
    '<button>核对材料与请求顺序</button></form><div class="portal-output" aria-live="polite"></div>'+
    goLocal("recipe","更多联合条件与原件回读")+'</section>';
  const form=root.querySelector("form"),f=form.elements,out=root.querySelector(".portal-output"),file=root.querySelector('[type="file"]');
  let ticket=0;
  function update(){
    ticket++;out.replaceChildren();
    const replay=f.timing.value==="replay";
    if(replay)f.order.value="original";
    f.order.disabled=f.rate.disabled=replay;
  }
  function set(text){f.rows.value=text;f.ok.checked=false;update();}
  root.querySelector("#own-demo").onclick=()=>{
    file.value="";f.keep.checked=true;f.count.value="4";
    set(["写出一种水果","再举一个不同的例子","列出一种颜色","再列出一种颜色"].map((prompt,i)=>JSON.stringify({
      id:"r"+i,source_id:"example",prompt,session_id:"s"+Math.floor(i/2),turn:i%2,...(i%2?{parent_id:"r"+(i-1)}:{}),arrival_ms:i*500,image_count:0
    })).join("\n"));
  };
  file.onchange=async()=>{
    const selected=file.files[0];set("");if(!selected)return;
    const id=ticket;
    try{
      if(selected.size>16777216)throw Error();
      const text=await selected.text();if(ticket===id)set(text);
    }catch{if(ticket===id)out.textContent="请使用 16 MiB 以内的文本文件。";}
  };
  form.oninput=e=>{if(e.target===f.rows)f.ok.checked=false;update();};
  form.onsubmit=e=>{
    e.preventDefault();update();
    try{
      if(!f.ok.checked)throw Error("请核对公开材料的使用权限。");
      const {rows,sessions}=validateRows(f.rows.value,f.keep.checked,f.timing.value==="replay");
      const count=+f.count.value;
      if(count>rows.length)throw Error("只有 "+rows.length+" 行，不能取 "+count+" 行。");
      const spec={mode:"custom",rows,count,timing:f.timing.value,order:f.order.value,rate_rps:+f.rate.value,seed:42,max_new_tokens:+f.max_new_tokens.value,filters:{},preserve_sessions:f.keep.checked};
      out.innerHTML='<b>已读取 '+rows.length+' 条，含 '+sessions+' 个已标明的会话。准备选取 '+count+' 条。</b><p>服务器将核对整段会话和前驱约束是否能同时满足。静态文本不会自动注入上一轮的模型回答。</p>';
      verifyCommands(out,spec,true);
    }catch(err){out.textContent=err.message;}
  };
  update();
}
