import {setup} from "./install.js";
import {copyButton,esc} from "./shared.js";

const paths={server:"服务器安装",results:"结果回传",mcp:"安装 MCP"};
const command=s=>'<div class="instruction"><pre>'+esc(s)+'</pre><button type="button" class="minor">复制命令</button></div>';
function server(){
  return '<h2>在自己的服务器运行负载</h2>'+
    '<p>只想查询公开负载、数据集和 MOD，可以直接选择「安装 MCP」。下列步骤供需要实际构造、运行实验或访问本机历史的人使用。</p>'+
    '<h3>1　准备运行环境</h3>'+
    '<p>请从项目管理员取得与你的操作系统、Python 版本匹配的离线安装目录和单独提供的 requirements.lock 摘要。目录内需要 wheels、工作台、benchmark、固定读取器和任务依赖。受限原件、分词器与模型另行授权。只有浏览权限时，无需下载私有仓库。</p>'+
    '<p>在服务器的专用 Python 环境中使用 Bash。先设置 KIT 为安装目录绝对路径，LOCK_SHA256 为独立核对的摘要。安装命令只读取该目录。</p>'+
    command('(\n  set -eu\n  cd "$'+'{KIT:?}/wheels"\n  printf "%s  requirements.lock\\n" "$'+'{LOCK_SHA256:?}" | sha256sum -c -\n  python -I -m pip install --no-index --require-hashes -r requirements.lock\n  python -I -m pip check\n)')+
    '<details><summary>已拿到源码和对应资源</summary><p>从工作台源码根目录执行。先核对同版本公开资源与依赖，再安装资源。配套 benchmark 和读取器要在同一环境准备好。</p>'+
    command('python -B workload-preparation/studio.py --help\npython workload-preparation/tools/restore_studio_assets.py "$'+'{STUDIO_EXTRACTED:?}" &&\npython workload-preparation/tools/restore_studio_assets.py "$STUDIO_EXTRACTED" --install\npython -B workload-preparation/studio.py serve --port 8765')+'</details>'+
    '<h3>2　确认安装成功</h3>'+command("python -I -m llm_serving_workloads.studio --help &&\npython -I -m vllm_hust_benchmark.studio_experiment --help")+
    '<p>需要完整界面时，在已安装环境启动仅本机访问的工作台。下面以端口 8765 为例。</p>'+
    command("python -I -m llm_serving_workloads.studio serve --port 8765")+
    '<p>服务在远端时，在自己电脑的另一个终端设置 SSH_TARGET 为已有 SSH 主机别名，再执行端口转发。不要暴露公网端口。在网页右上角「完整工作台」填入本机端口。</p>'+
    command('ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 "$'+'{SSH_TARGET:?}"')+
    '<h3>3　选择负载并检查材料</h3>'+
    '<p>已有负载在详情选择实验组、MOD 和对照类型。自定义负载先确认条件。复制当前页面生成的命令，以所选配置为准。下面是只检查 LoCoMo 淘汰对照的例子，不发请求。</p>'+
    command('id=3b1ae1e2e43e43a982957de6f7c67071ebd6c04e4c181b003d6f383a2bc6b453\npython -I -m llm_serving_workloads.studio.registered_plan check "$id"')+
    '<details><summary>获准读取材料后，怎样实际构造并独立核对？</summary>'+command('work=$(mktemp -d) &&\npython -I -m llm_serving_workloads.studio.registered_plan build "$'+'{id:?}" --output "$work/plan" --allow-materials &&\npython -I -m vllm_hust_benchmark.studio_registered_plan "$id" "$work/plan"')+
    '<p>保留生成目录、回执和配置编号。失败时先核对来源权限、版本、材料和分词器。自定义构造请使用构造页命令，并把首行输出目录设为 STUDIO_DIR。</p></details>'+
    '<h3>4　运行前先预检</h3>'+
    '<p>展开「选择实验方案与获取服务器命令」，在同一终端设置服务端口、模型别名、分词器摘要、上下文、请求量、输出总上限、并发、超时、失败上限和独立输出目录。每个实验组先执行预检，预检不发送请求。</p>'+
    '<p>确认已获批准且预算一致，手动设置实际 MOD 开关，核实生效计数。只把本组预检返回的确认值设为 STUDIO_CONFIRM，再执行本组带 --send 的命令。状态未知时先查日志。模拟计划、专用格式与原生评分各用对应执行器。</p>'+
    '<button data-guide="results">下一步　取回报告</button>';
}
function results(){
  return '<h2>把结果带回对应的实验记录</h2>'+
    '<h3>1　取回报告</h3><p>运行结束后，每组从自己的输出目录取一份 <code>studio-report.json</code>。保留各自的目录，避免同名文件覆盖。不要上传原始提示词、服务日志、回答正文或密钥。</p>'+
    '<p>按所在环境允许的文件传输方式取回脱敏报告。下方是 Bash 示例。先在本机设置 SSH_TARGET 为 SSH 别名、REMOTE_RUN 为本组的远端实验目录。新建独立目录，每次只取一份。</p>'+
    command('dest=$(mktemp -d) &&\nscp "$'+'{SSH_TARGET:?}:$'+'{REMOTE_RUN:?}/studio-report.json" "$dest/studio-report.json" &&\necho "$dest/studio-report.json"')+
    '<h3>2　选对比较对象</h3><p>在「实验记录」打开保存过的计划，选择「补录结果或修订」。按计划带入的组别导入报告，也可以从空白记录开始。添加下一份时选择「添加下一份报告」。</p>'+
    '<div class="ex-table"><table><tr><th>目标</th><th>需要的报告</th></tr><tr><td>单次记录</td><td>一份，用来检查完成情况</td></tr><tr><td>负载对照</td><td>两份，保持系统配置与 MOD 状态，改变输入组</td></tr><tr><td>优化对照</td><td>两份，固定同一输入，关闭与开启同一 MOD 或比较两个不同实现</td></tr><tr><td>交互实验</td><td>四份，两组负载分别关闭和开启</td></tr></table></div>'+
    '<p>核对模型、环境、模板、分词器、预算、冷启动状态和评分方式。记录失败、未发送与截断。延迟按成功请求看，质量按全部计划请求核对。缺少评分就标为未知。</p>'+
    '<h3>3　记录效果并交回复核</h3><p>分别填预期、触发证据、性能和质量变化、需要保留的反例或复测计划。点击保存。记录只在当前浏览器，换电脑前点「导出有效记录与反馈」。使用获准渠道把脱敏后的反馈文件交给组员，由对方在实验记录里选择「读取服务器历史或汇总组员反馈」。</p>'+
    '<details><summary>取回服务器历史清单和已审核的排名</summary>'+
    '<p>在原工作台环境、原批次目录下执行。文件已存在时换一个名字。清单只有摘要，不含请求原文。</p>'+
    command("python -I -m llm_serving_workloads.studio.site_exchange --output studio-history.json history")+
    '<p>排名在负载详情另行核对。配置已审核的 WORKLOAD_STUDIO_REVIEWED_RESULTS 与独立的 WORKLOAD_STUDIO_REVIEWED_SHA256。选择目标，复制对应命令。导入 ranking.json 和命令打印的文件摘要。没有同条件证据时不出榜。</p></details>';
}
export function guide(){
  const dialog=document.createElement("dialog");
  dialog.className="portal-form help-sheet";
  dialog.innerHTML='<header><h1>使用指南</h1><form method="dialog"><button class="minor">关闭</button></form></header>'+
    '<div class="guide-nav">'+Object.entries(paths).map(([k,v])=>'<button data-guide="'+k+'" class="minor">'+v+'</button>').join("")+'</div><section class="instructions"></section>';
  document.body.append(dialog);
  function show(tab){
    const body=dialog.querySelector(".instructions");
    dialog.querySelectorAll(".guide-nav button").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.guide===tab)));
    body.replaceChildren();
    if(tab==="mcp")setup(body);
    else body.innerHTML=tab==="results"?results():server();
    for(const block of body.querySelectorAll(".instruction"))copyButton(block.querySelector("button"),block.querySelector("pre"));
    if(!dialog.open)dialog.showModal();
    dialog.scrollTop=0;
  }
  document.addEventListener("click",e=>{
    const b=e.target.closest("[data-guide]");
    if(!b||!Object.hasOwn(paths,b.dataset.guide))return;
    e.preventDefault();e.stopPropagation();show(b.dataset.guide);
  },true);
  const nav=document.querySelector(".main-nav");
  nav.insertAdjacentHTML("beforeend",'<button type="button" data-guide="mcp">安装与 MCP</button>');
  const tab=location.hash.match(/^#guide\/(mcp|server|results)$/)?.[1];
  if(tab)show(tab);
}
