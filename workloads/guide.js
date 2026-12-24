import {setup} from "./install.js";
import {copyButton,esc} from "./shared.js";
const command=s=>'<div class="instruction"><pre>'+esc(s)+'</pre><button type="button" class="minor">复制命令</button></div>';
function results(){
  return '<h2>实验完成后，选择是否回传</h2>'+
    '<h3>1　选负载，运行实验</h3><p>推荐负载和自定义负载都可以直接运行。默认不启用 MOD，做优化对照时再选。生成、复制命令及预检都不会创建记录。同一方案下的多组实验共用一个实验编号，一条命令按顺序运行。</p>'+
    '<p>运行结束后，输出目录中有详细报告 studio-report.json 和精简摘要 studio-record.json。全部请求均发出并结束后，交互终端才会询问是否回传。回车、选否或无人值守，只在服务器保存文件。</p>'+
    '<p><strong>只测首字</strong>　每条输出上限均为 1 时，在运行设置中勾选「只测首字」。收到一个 token 后达到上限也算有效观测。只看首字延迟和有效输入量，不判断生成质量或逐 token 延迟。普通实验仍保留截断。</p>'+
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

export function returnHelp(root){
  const panel=document.createElement("details");
  panel.className="return-help";
  panel.innerHTML="<summary>如何回传实验结果？</summary>"+results();
  root.append(panel);
  for(const block of panel.querySelectorAll(".instruction"))copyButton(block.querySelector("button"),block.querySelector("pre"));
}
export function guide(){
  return target=>{
    target.innerHTML='<section class="portal-form guide-page"><h1>MCP 接入</h1><section class="instructions"></section></section>';
    setup(target.querySelector(".instructions"));
  };
}
