import {setup} from "./install.js";
import {copyButton,esc} from "./shared.js";

const paths={server:"服务器安装",results:"结果回传",mcp:"安装 MCP"};
const command=s=>'<div class="instruction"><pre>'+esc(s)+'</pre><button type="button" class="minor">复制命令</button></div>';
function server(){
  return '<h2>在自己的服务器运行负载</h2>'+
    '<p>只想查询公开负载、数据集和 MOD，可以直接选择「安装 MCP」。下列步骤供需要实际构造、运行实验的人使用。</p>'+
    '<h3>1　准备运行环境</h3>'+
    '<p>网页选材与配置无需安装。实验服务器只需准备一次。组员先用有负载仓读取权限的 GitHub 账号登录 gh，使用新的 Python 3.12 环境。</p>'+
    '<p>Linux ARM64 可离线安装。已联网的电脑先下载，内网服务器只需复制压缩包并从校验步骤开始。原始数据和模型按各自许可单独准备。</p>'+
    command('gh release download studio-20261223.1 -R intellistream/llm-workload-mod-evidence -p studio-cp312-linux-aarch64.zip')+
    command('set -e\necho "7bf6b50fde4f1c19d6fbb1b448e559dac8df5c19d2bcabd2186b8231ad68e81b  studio-cp312-linux-aarch64.zip" | sha256sum -c -\npython3.12 -m venv .studio-env\nsource .studio-env/bin/activate\nmkdir studio-kit\npython -m zipfile -e studio-cp312-linux-aarch64.zip studio-kit\n(cd studio-kit/wheels && echo "d4f8a42c5546f6fd34f0dbb4158b5a370416d5b6ee80883c1f5d905c1cb42efe  requirements.lock" | sha256sum -c - && python -I -m pip install --no-index --require-hashes -r requirements.lock)\npython -I -m pip check')+
    '<details><summary>其他平台或需要修改源码</summary><p>在有权限的负载仓根目录执行，联网安装当前平台依赖。没有读取权限时请向项目维护者申请。网页查询与公开 MCP 不需要仓库权限。</p>'+
    command('python3.12 -m venv .studio-env && source .studio-env/bin/activate && python workload-preparation/tools/get_studio.py --install')+'</details>'+
        '<h3>2　确认安装成功</h3>'+command("python -I -m llm_serving_workloads.studio --help &&\npython -I -m vllm_hust_benchmark.studio_experiment --help")+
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
  return '<h2>实验完成后，选择是否回传</h2>'+
    '<h3>1　选负载，运行实验</h3><p>推荐负载和自定义负载都可以直接运行。默认不启用 MOD，做优化对照时再选。生成、复制命令及预检都不会创建记录。同一方案的多组命令共用一个实验编号。用下面的命令检查执行器是否支持 --record-id 和 --offer-return。</p>'+
    command("python -I -m vllm_hust_benchmark.studio_experiment --help")+
    '<p>运行结束后，输出目录中有详细报告 studio-report.json 和精简摘要 studio-record.json。全部请求均发出并结束后，交互终端才会询问是否回传。回车、选否或无人值守，只在服务器保存文件。</p>'+
    '<p><strong>只测首字</strong>　每条输出上限均为 1 时，预检和执行都加 <code>--prefill-only</code>。收到一个 token 后达到上限也算有效观测。只看首字延迟和有效输入量，不判断生成质量或逐 token 延迟。普通实验仍保留截断。</p>'+
    '<p>默认目标为全部请求成功。也可以在生成命令前指定延迟、吞吐或已支持评分的任务正确率。达标只说明这次运行满足该目标，判断优化效果还要比较开关两次的报告。</p>'+
    '<h3>2　回传由你选择</h3><p>输入 y 后，在已登录研报主站的浏览器打开终端打印的短时链接，点击「确认回传」。留在该页直到看到确认。只有本人和指定审核人可以查看。没有登录、超时或网络中断时，先刷新记录，切勿重跑推理。</p>'+
    '<p>回传内容包括配置、运行和环境摘要标识，实验目标、组别、MOD、成功与计划请求数、延迟、输出量和已评分的正确题数。不会发送请求原文、模型回答、逐条时间或密钥。回传的摘要不自动进入实测排名。</p>'+
    '<details><summary>服务器不能联网或使用批处理时，怎样补交？</summary><p>登录研报主站，打开<a href="#runs/submit">补交实验摘要</a>。选择 studio-record.json 或 studio-report.json，核对并确认。相同运行只保存一次。旧摘要缺少发送和结束计数时，请使用完整报告。仍有请求未发出时，仅可比较详细报告。</p>'+
    '<p>按所在环境允许的文件传输方式取回脱敏报告。下方是 Bash 示例。先在本机设置 SSH_TARGET 为 SSH 别名、REMOTE_RUN 为本组的远端实验目录。新建独立目录，每次只取一份。</p>'+
    command('dest=$(mktemp -d) &&\nscp "$'+'{SSH_TARGET:?}:$'+'{REMOTE_RUN:?}/studio-report.json" "$dest/studio-report.json" &&\necho "$dest/studio-report.json"')+
    '</details><h3>3　需要详细比较时</h3><p>在<a href="#runs/compare">比较详细报告</a>中导入各组 studio-report.json。保留不同目录中的同名文件，按负载或 MOD 做对照。</p>'+
    '<div class="ex-table"><table><tr><th>目标</th><th>需要的报告</th></tr><tr><td>单次记录</td><td>一份，用来检查完成情况</td></tr><tr><td>负载对照</td><td>两份，保持系统配置与 MOD 状态，改变输入组</td></tr><tr><td>优化对照</td><td>两份，固定同一输入，关闭与开启同一 MOD 或比较两个不同实现</td></tr><tr><td>交互实验</td><td>四份，两组负载分别关闭和开启</td></tr></table></div>'+
    '<p>核对模型、环境、模板、分词器、预算、冷启动状态和评分方式。记录失败、未发送与截断。延迟按成功请求看，质量按全部计划请求核对。缺少评分就标为未知。</p>'+
    '<p>比较报告不会发布结果。实验列表只显示本人确认回传、主站已保存的结果。可撤回自己的记录。</p>'+
    '<details><summary>取回服务器历史清单和已审核的排名</summary>'+
    '<p>在原工作台环境、原批次目录下执行。文件已存在时换一个名字。清单只有摘要，不含请求原文。</p>'+
    command("python -I -m llm_serving_workloads.studio.site_exchange --output studio-history.json history")+
    '<p>排名在负载详情另行核对。配置已审核的 WORKLOAD_STUDIO_REVIEWED_RESULTS 与独立的 WORKLOAD_STUDIO_REVIEWED_SHA256。选择目标，复制对应命令。导入 ranking.json 和命令打印的文件摘要。没有同条件证据时不出榜。</p></details>';
}
export function guide(host){
  const dialog=document.createElement("dialog");
  dialog.className="portal-form help-sheet";
  dialog.innerHTML='<header><h1>使用指南</h1><form method="dialog"><button class="minor">关闭</button></form></header>'+
    '<div class="guide-nav">'+Object.entries(paths).map(([k,v])=>'<button data-guide="'+k+'" class="minor">'+v+'</button>').join("")+'</div><section class="instructions"></section>';
  host.append(dialog);
  function show(tab, panel=dialog){
    const body=panel.querySelector(".instructions");
    panel.querySelectorAll(".guide-nav button").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.guide===tab)));
    body.replaceChildren();
    if(tab==="mcp")setup(body);
    else body.innerHTML=tab==="results"?results():server();
    for(const block of body.querySelectorAll(".instruction"))copyButton(block.querySelector("button"),block.querySelector("pre"));
    if(panel===dialog&&!dialog.open)dialog.showModal();
    panel.scrollTop=0;
  }
  dialog.addEventListener("click",e=>{if(e.target.closest('a[href^="#"]'))dialog.close();});
  host.addEventListener("click",e=>{
    const b=e.target.closest("[data-guide]");
    if(!b||!Object.hasOwn(paths,b.dataset.guide))return;
    e.preventDefault();e.stopPropagation();show(b.dataset.guide,b.closest(".guide-page")||dialog);
  },true);
  return (target,tab)=>{
    target.innerHTML='<section class="portal-form guide-page"><h1>安装与 MCP</h1><section class="instructions"></section></section>';
    const page=target.firstElementChild;
    page.querySelector("h1").after(dialog.querySelector(".guide-nav").cloneNode(true));
    show(Object.hasOwn(paths,tab)?tab:"mcp",page);
  };
}
