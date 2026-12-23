import serverText from "./workload_mcp.py?raw";
import {download,esc,copyButton} from "./shared.js";

const revision="617c4042c761599d6c7a297a069a949ae17f909f";
export const publicScript="https://raw.githubusercontent.com/intellistream/auto-research-report-website/"+revision+"/workloads/workload_mcp.py";
const scriptPin="8cb0c099282f96e10521a2682106150e489c7dc0857586047e2116cbae175772";
const textBytes=s=>new TextEncoder().encode(s);
const name="workload-public";
const clients={
  codex:["Codex","https://developers.openai.com/codex/mcp/"],
  cursor:["Cursor","https://cursor.com/docs/mcp/install-links"],
  vscode:["VS Code","https://code.visualstudio.com/api/extension-guides/ai/mcp"],
  claude:["Claude Code","https://code.claude.com/docs/en/mcp"],
  desktop:["Claude Desktop","https://github.com/anthropics/mcpb/blob/main/MANIFEST.md"],
  gemini:["Gemini CLI","https://geminicli.com/docs/tools/mcp-server/"],
  other:["其他客户端",null]
};
function archive(files){
  // Small, deterministic store-only ZIP. File names and content are release assets.
  const entries=[],index=[];
  let offset=0,size=0;
  const header=(...words)=>{
    const b=new Uint8Array(words.length*2),d=new DataView(b.buffer);
    words.forEach((w,i)=>d.setUint16(i*2,w,true));return b;
  };
  const pair=x=>[x&65535,x>>>16];
  for(const [file,text] of Object.entries(files)){
    const fileName=textBytes(file),bytes=textBytes(text);
    let crc=0xffffffff;
    for(const octet of bytes){crc^=octet;for(let i=0;i<8;i++)crc=crc>>>1^(crc&1?0xedb88320:0);}
    const flags=[20,0x800,0,0,33,...pair(~crc),...pair(bytes.length),...pair(bytes.length),fileName.length,0];
    const local=header(0x4b50,0x0403,...flags);
    const directory=header(0x4b50,0x0201,20,...flags,0,0,0,0,0,...pair(offset));
    entries.push(local,fileName,bytes);index.push(directory,fileName);
    offset+=local.length+fileName.length+bytes.length;size+=directory.length+fileName.length;
  }
  const n=Object.keys(files).length;
  return new Blob([...entries,...index,header(0x4b50,0x0605,0,0,n,n,...pair(size),...pair(offset),0)],{type:"application/zip"});
}
export function extension(){
  const manifest={manifest_version:"0.4",name,version:"1.0.0",display_name:"负载工作台 · 公开只读",
    description:"按方向、来源与因素查找负载，核对 MOD 与预检命令。仅查公开目录。",author:{name:"Intellistream"},
    server:{type:"uv",entry_point:"src/server.py"}};
  return archive({"manifest.json":JSON.stringify(manifest,null,2),"src/server.py":serverText,
    "pyproject.toml":'[project]\nname = "workload-public"\nversion = "1.0.0"\nrequires-python = ">=3.11"\ndependencies = ["mcp==2.3.0"]\n'});
}
function path(value,exe){
  const s=value.trim();
  if(!/^(?:[A-Za-z]:[\\/]|\/)[\p{L}\p{N} ._+:\\/\-()]+$/u.test(s)||s.split(/[\\/]/).includes("..")||
    (exe?!/(?:^|[\\/])python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(s):!/[\\/]workload_mcp\.py$/i.test(s)))
    throw Error(exe?"请填已安装工作台的 Python 解释器绝对路径。":"请填已保存的 workload_mcp.py 绝对路径。");
  return s;
}
function base64(s){
  return btoa(Array.from(textBytes(s),b=>String.fromCharCode(b)).join(""));
}
const quote=s=>/^[a-zA-Z0-9_./:-]+$/.test(s)?s:'"'+s+'"';
export function installPlan(client,mode="public",file=""){
  if(!Object.hasOwn(clients,client)||!["public","local","full"].includes(mode))throw Error("请选择客户端和安装方式。");
  const server=mode==="full"?"workload-studio":name;
  const cfg=mode==="full"?{command:path(file,true),args:["-I","-m","llm_serving_workloads.studio.mcp_server"]}:
    {command:"uv",args:["run","--no-config","--no-project","--script",mode==="public"?publicScript:path(file,false)]};
  const command=[cfg.command,...cfg.args].map(quote).join(" ");
  const cli={
    codex:"codex mcp add "+server+" -- "+command,
    claude:"claude mcp add --transport stdio --scope user "+server+" -- "+command,
    gemini:"gemini mcp add --scope user "+server+" "+quote(cfg.command)+" -- "+cfg.args.map(quote).join(" ")
  }[client];
  const link=client==="cursor"?"cursor://anysphere.cursor-deeplink/mcp/install?name="+server+"&config="+encodeURIComponent(base64(JSON.stringify(cfg))):
    client==="vscode"?"vscode:mcp/install?"+encodeURIComponent(JSON.stringify({name:server,type:"stdio",...cfg})):null;
  const config=client==="codex"?"[mcp_servers."+server+"]\ncommand = "+JSON.stringify(cfg.command)+"\nargs = "+JSON.stringify(cfg.args)+"\nstartup_timeout_sec = 90":
    JSON.stringify(client==="vscode"?{servers:{[server]:{type:"stdio",...cfg}}}:{mcpServers:{[server]:cfg}},null,2);
  return {cli,link,config,server,command,cfg};
}
// Only generated for fixed public settings. Never interpolate text or a path provided by the visitor.
export function installer(client,windows){
  const {cli}=installPlan(client);
  if(!cli)throw Error("客户端没有可用的命令行安装器。");
  const program=cli.split(" ")[0];
  if(windows)return ['@echo off','setlocal','where uv >nul 2>&1 || (echo Install uv first. & pause & exit /b 1)',
    'where '+program+' >nul 2>&1 || (echo Install '+program+' CLI first. & pause & exit /b 1)',
    'echo Register the read-only public workload tools for '+program+'?','echo '+cli,
    'choice /C YN /M "Continue"','if errorlevel 2 exit /b 0','call '+cli,
    'if errorlevel 1 (echo Registration failed. Check the existing entry. & pause & exit /b 1)',
    'echo Registered. Restart the client and check studio_status.','pause',''].join("\r\n");
  return ['#!/bin/sh','set -eu','command -v uv >/dev/null || { echo "Install uv first."; exit 1; }',
    'command -v '+program+' >/dev/null || { echo "Install '+program+' CLI first."; exit 1; }',
    "echo '"+cli+"'","printf 'Register this read-only MCP server? [y/N] '",'read -r answer',
    'case "$answer" in y|Y) '+cli+' ;; *) exit 0 ;; esac','echo "Restart the client and check studio_status."',''].join("\n");
}
export function setup(root){
  root.innerHTML='<h2>把负载工作台接入智能体</h2>'+
    '<p>将公开目录添加到常用的 AI 助手，支持 15 组、89 个研究方向，提供检索、MOD 双向查询和命令生成。无需私有仓库账号、API 密钥或推理服务器。</p>'+
    '<div class="client-set" role="group" aria-label="选择智能体">'+Object.entries(clients).map(([k,[title]])=>'<button type="button" class="minor" data-client="'+k+'">'+title+'</button>').join("")+'</div>'+
    '<label class="mcp-mode">启动方式<select id="edition"><option value="public">自动获取固定版本</option><option value="local">使用已下载的脚本</option></select></label>'+
    '<label class="script-path" hidden><span></span><input type="text" maxlength="500" autocomplete="off"></label>'+
    '<div class="mcp-action" aria-live="polite"></div>'+
    '<p class="mcp-deps"></p>'+
    '<div class="site-line"><button id="save-mcp" class="minor">保存只读查询脚本</button><a href="https://docs.astral.sh/uv/getting-started/installation/" target="_blank" rel="noopener noreferrer">安装 uv ↗</a></div>'+
    '<details><summary>文件校验、权限和移除</summary><p>此页内置脚本的 SHA-256</p><code>'+scriptPin+'</code>'+
    '<p>核对安装项的名称、启动程序和参数。只保留信任的来源。无需开启自动批准。若已安装同名项，请先在客户端检查原配置，避免替换。移除时在客户端的 MCP 设置中删除对应服务，然后重启。</p>'+
    '<p>公开版不读取业务日志、个人实验记录或密钥。不要在客户端配置里加入执行授权参数。</p></details>';
  const $=s=>root.querySelector(s),mode=$("#edition"),field=$(".script-path input"),box=$(".mcp-action");
  let client="codex";
  $("#save-mcp").onclick=()=>download("workload_mcp.py",serverText,"text/plain;charset=utf-8");
  function display(){
    root.querySelectorAll("[data-client]").forEach(b=>b.setAttribute("aria-pressed",String(client===b.dataset.client)));
    const [label,docs]=clients[client],preinstalled=mode.value==="full";
    $(".script-path").hidden=mode.value==="public";
    $(".script-path span").textContent=preinstalled?"工作台环境的 Python 绝对路径":"已下载的 workload_mcp.py 绝对路径";
    field.placeholder=preinstalled?"/opt/studio/bin/python":"/home/me/workload_mcp.py";
    const ext=client==="desktop"&&mode.value==="public";
    $(".mcp-deps").textContent=ext?"使用支持 MCPB 0.4 和 uv 的桌面版本。打开扩展包，核对并确认安装。若客户端不支持该格式，可使用下面的配置。":
      preinstalled?"客户端在本机启动现有工作台。请先确认该 Python 能运行工作台的 MCP 模块。":
      "先在智能体所在电脑安装 uv。"+(mode.value==="public"?"启动时读取固定公开脚本。无法访问 GitHub 时，请下载下方文件，切换到“已保存到本机”。":"脚本已含公开目录。")+"首次运行需要安装 Python 依赖。";
    box.replaceChildren();
    const title=document.createElement("h3");
    title.textContent=label+" · "+(mode.value==="local"?"本地脚本":"安装与配置");
    box.append(title);
    let plan;
    try{plan=installPlan(client,mode.value,field.value);}catch(e){box.append(e.message);return;}
    const {cli,link,config,server}=plan;
    const controls=document.createElement("div");controls.className="site-line";box.append(controls);
    function action(text,handler){
      const b=document.createElement("button");b.type="button";b.textContent=text;b.onclick=handler;controls.append(b);return b;
    }
    if(link){
      const a=document.createElement("a");a.href=link;a.className="site-link mcp-link";a.textContent="在 "+label+" 中安装";controls.append(a);
      box.insertAdjacentHTML("beforeend","<p>浏览器会请求打开客户端。在客户端核对配置后确认。没有唤起时，使用下方配置。</p>");
    }
    if(ext)action("下载 Claude Desktop 安装包",()=>download("workload-public.mcpb",extension(),"application/octet-stream"));
    if(cli){
      if(mode.value==="public"){
        const win=/windows/i.test(navigator.userAgent);
        action("下载 "+label+" 安装脚本",()=>download("install-"+client+(win?".cmd":".sh"),installer(client,win),"text/plain"));
        box.insertAdjacentHTML("beforeend","<p>需已安装 "+label+" 命令行工具和 uv。"+(win?"打开下载的 .cmd 文件":"在下载目录执行 <code>sh install-"+client+".sh</code>")+"，核对后确认。也可以直接复制以下注册命令到终端。</p>");
      }
      const pre=document.createElement("pre");pre.textContent=cli;box.append(pre);
      const cmd=action("复制注册命令",()=>{});if(mode.value==="public")cmd.className="minor";
      copyButton(cmd,pre);
    }
    const details=document.createElement("details");
    details.open=!link&&!cli&&!ext;
    details.innerHTML='<summary>手动配置'+(client==="codex"?" · TOML":" · JSON")+'</summary><p>合并这一项并保留原有服务。</p><pre></pre>';
    details.querySelector("pre").textContent=config;
    box.append(details);
    const c=action("复制配置",()=>{});c.className="minor";copyButton(c,details.querySelector("pre"));
    box.insertAdjacentHTML("beforeend",'<h3>连接后试一次</h3><p>重新打开客户端，在 MCP 工具列表里找到 <code>'+server+'</code>。'+
      (preinstalled?"用已安装版本的目录查询工具查 GSM8K。":"调用 <code>studio_status</code>，应返回 110 个公开来源。再试问「帮我找适合验证 KV 缓存淘汰的负载，列出三个有依据的候选，说明什么情况下可能不生效」。")+'</p>'+
      (docs?'<a href="'+esc(docs)+'" target="_blank" rel="noopener noreferrer">'+label+' 官方安装说明 ↗</a>':""));
  }
  mode.onchange=()=>{field.value="";display();};field.oninput=display;
  root.querySelectorAll("[data-client]").forEach(b=>b.onclick=()=>{client=b.dataset.client;display();});display();
}
