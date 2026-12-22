import {setup} from "./install.js";
import {copyButton,esc} from "./shared.js";

const paths={server:"服务器实验",results:"结果回传",mcp:"安装 MCP"};
const command=s=>'<div class="instruction"><pre>'+esc(s)+'</pre><button type="button" class="minor">复制命令</button></div>';
function server(){
  return '<h2>从网页到实验服务器</h2>'+
    '<h3>1　选择请求</h3><p>在负载详情选实验组，或在「构造负载」选来源和比例。确认后网站选取获准的材料、核对时序并展示分布。自定义方案不自动入库。</p>'+
    '<h3>2　核对运行条件</h3><p>在「选择实验方案并运行」填写本机服务模型别名、端口和并发。服务器需有 Python 3.11 或 3.12、可访问研报站，并已启动能返回 token ID 的 vLLM 兼容服务。核对分词器、上下文及授权预算。不要把密钥填进网页。</p>'+
    '<h3>3　复制一条命令</h3><p>点击「核对负载并生成一条运行命令」。确认实际条数和总输出上限，再复制到服务器终端执行。无需下载仓库或安装 Studio。命令会领取本次请求，核验摘要和各组服务，再按计划运行。对照组须事先启动各自的服务，实际启用情况需检查运行计数器。</p>'+
    '<p>每条命令只能领取一次，最多保留 15 分钟，请勿转发。中断时先看终端打印的运行目录和日志。不要在状态未知时重新提交。</p>'+
    '<p>原始材料受限、需原生评分或多模型映射时，请使用对应的受控实验环境。若站点尚未开放构造服务，静态预览只用于选材与编辑参数。</p>'+
    '<button data-guide="results">下一步　查看与回传结果</button>';
}
function results(){
  return '<h2>实验完成后，选择是否回传</h2>'+
    '<h3>1　选负载，运行实验</h3><p>推荐负载和自定义负载都可以直接运行。默认不启用 MOD，做优化对照时再选。生成、复制命令及预检都不会创建记录。同一方案下的多组实验共用一个实验编号，一条命令按顺序运行。</p>'+
    '<p>运行结束后，输出目录中有详细报告 studio-report.json 和精简摘要 studio-record.json。全部请求均发出并结束后，交互终端才会询问是否回传。回车、选否或无人值守，只在服务器保存文件。</p>'+
    '<p><strong>只测首字</strong>　每条输出上限均为 1 时，在实验条件中勾选「只测首字」。收到一个 token 后达到上限也算有效观测。只看首字延迟和有效输入量，不判断生成质量或逐 token 延迟。普通实验仍保留截断。</p>'+
    '<p>默认目标为全部请求成功。也可以在生成命令前指定延迟、吞吐或已支持评分的任务正确率。达标只说明这次运行满足该目标，判断优化效果还要比较开关两次的报告。</p>'+
    '<h3>2　回传由你选择</h3><p>输入 y 后，在已登录研报主站的浏览器打开终端打印的短时链接，点击「确认回传」。留在该页直到看到确认。只有本人和指定审核人可以查看。没有登录、超时或网络中断时，先刷新记录，切勿重跑推理。</p>'+
    '<p>回传内容包括配置、运行和环境摘要标识，实验目标、组别、MOD、成功与计划请求数、延迟、输出量和已评分的正确题数。不会发送请求原文、模型回答、逐条时间或密钥。回传的摘要不自动进入实测排名。</p>'+
    '<details><summary>服务器不能联网或使用批处理时，怎样补交？</summary><p>登录研报主站，打开<a href="#runs/submit">补交实验摘要</a>。选择 studio-record.json 或 studio-report.json，核对并确认。相同运行只保存一次。旧摘要缺少发送和结束计数时，请使用完整报告。仍有请求未发出时，仅可比较详细报告。</p>'+
    '<p>按所在环境允许的文件传输方式取回脱敏报告。下方是 Bash 示例。先在本机设置 SSH_TARGET 为 SSH 别名、REMOTE_RUN 为本组的远端实验目录。新建独立目录，每次只取一份。</p>'+
    command('dest=$(mktemp -d) &&\nscp "$'+'{SSH_TARGET:?}:$'+'{REMOTE_RUN:?}/studio-report.json" "$dest/studio-report.json" &&\necho "$dest/studio-report.json"')+
    '</details><h3>3　需要详细比较时</h3><p>在<a href="#runs/compare">比较详细报告</a>中导入各组 studio-report.json。保留不同目录中的同名文件，按负载或 MOD 做对照。</p>'+
    '<div class="ex-table"><table><tr><th>目标</th><th>需要的报告</th></tr><tr><td>单次记录</td><td>一份，用来检查完成情况</td></tr><tr><td>负载对照</td><td>两份，保持系统配置与 MOD 状态，改变输入组</td></tr><tr><td>优化对照</td><td>两份，固定同一输入，关闭与开启同一 MOD 或比较两个不同实现</td></tr><tr><td>交互实验</td><td>四份，两组负载分别关闭和开启</td></tr></table></div>'+
    '<p>核对模型、环境、模板、分词器、预算、冷启动状态和评分方式。记录失败、未发送与截断。延迟按成功请求看，质量按全部计划请求核对。缺少评分就标为未知。</p>'+
    '<p>比较报告不会发布结果。实验列表只显示本人确认回传、主站已保存的结果。可撤回自己的记录。</p>';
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
    target.innerHTML='<section class="portal-form guide-page"><h1>实验与 MCP</h1><section class="instructions"></section></section>';
    const page=target.firstElementChild;
    page.querySelector("h1").after(dialog.querySelector(".guide-nav").cloneNode(true));
    show(Object.hasOwn(paths,tab)?tab:"mcp",page);
  };
}
