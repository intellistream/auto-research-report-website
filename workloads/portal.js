import hashes from "./assets.json";


import script from "./assets/app.js?url&no-inline";
import "./assets/app.css";
import "../src/styles/tokens.css";
import "../src/styles/edition-tokens.css";
import "../src/styles/fields.css";
import "./portal.css";
import { connectDirectoryControls } from "./directory-controls.js";
import snapshot from "./assets/catalog.json.gz?url&no-inline";

const files = {"app.js": script, "catalog.json.gz": snapshot};
const asset = name => files[name];
const loader = document.getElementById("studio-loader");

function load(name) {
  const tag = document.createElement("script");
  tag.src = asset(name);
  if (import.meta.env.PROD) tag.integrity = "sha256-" + btoa(String.fromCharCode(...hashes[name].match(/../g).map(n => parseInt(n,16))));
  return new Promise((resolve,reject) => {
    tag.onload = resolve;
    tag.onerror = reject;
    document.head.append(tag);
  });
}

async function catalog() {
  const response = await fetch(asset("catalog.json.gz"), { credentials: "omit" });
  if (!response.ok) throw Error("catalog");
  const blob = await response.blob();
  const head = new Uint8Array(await blob.slice(0,2).arrayBuffer());
  if (head[0] === 31 && head[1] === 139) {
    return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).json();
  }
  return new Response(blob).json();
}

const pools = ["GSM8K","LOCOMO","LONGALPACA","LONGBENCH","NATURALQUESTIONS","XLSUM","HUMANEVAL","MBPP","BIGCODEBENCH","DS1000","REPOBENCH","XSUM"];
function build(root, selected) {
  root.innerHTML = '<section class="portal-form"><h1>构造负载</h1><p>在网页选定请求参数，再在有材料访问权限的服务器上构造和核验。可用样本数由服务器核实。</p>'+
    '<form><label>数据来源<select name="pool"></select></label><label>请求数<input name="count" type="number" min="1" max="5000" value="4" required></label>'+
    '<label>每条最多输出 token<input name="limit" type="number" min="1" max="32767" value="128" required></label>'+
    '<label>到达方式<select name="timing"><option value="uniform">匀速</option><option value="poisson">泊松到达</option><option value="burst">突发</option></select></label>'+
    '<label>计划速率（请求/秒）<input name="rate" type="number" min="0.001" max="100000" step="any" value="1" required></label>'+
    '<label>随机种子<input name="seed" type="number" min="0" max="2147483647" value="42" required></label>'+
    '<button>生成服务器命令</button></form><div class="portal-output" aria-live="polite"></div></section>';
  const form = root.querySelector("form"), out = root.querySelector(".portal-output");
  const pool = form.elements.pool;
  for (const id of pools) pool.add(new Option(id === "LOCOMO" ? "LoCoMo" : id, id));
  if (pools.includes(selected?.toUpperCase())) pool.value = selected.toUpperCase();
  form.oninput = () => out.replaceChildren();
  form.onsubmit = event => {
    event.preventDefault();
    const v = Object.fromEntries(new FormData(form));
    if (!pools.includes(v.pool) || !["uniform","poisson","burst"].includes(v.timing) || !form.reportValidity()) return;
    const spec = {mode:"pool_recipe", pool:v.pool, filters:{}, count:+v.count, seed:+v.seed, timing:v.timing, rate_rps:+v.rate, max_new_tokens:+v.limit};
    const cmd = window.Studio.recipe.serverCommand(spec);
    out.innerHTML = '<h2>构造与核验</h2><p>在已安装工作台、benchmark 和固定读取器的 Bash 环境执行。记下第一行输出的工作目录，用它设置 STUDIO_DIR。</p>'+
      '<button type="button">复制构造命令</button><details><summary>查看命令</summary><pre></pre></details>';
    out.querySelector("pre").textContent = cmd;
    out.querySelector("button").onclick = async e => {
      const button=e.currentTarget;
      try { await navigator.clipboard.writeText(cmd); button.textContent="已复制"; }
      catch { out.querySelector("details").open=true; }
    };
    window.Studio.experiment.mount(out,{custom:true});
  };
}

function traffic(root) {
  root.innerHTML = '<section class="portal-form"><h1>分析匿名流量</h1><p>文件只需保留到达毫秒数和输入 token 数。这里按一秒分组，对比请求高峰与输入高峰。数据只在浏览器内处理。</p>'+
    '<label>选择 JSONL 文件（.jsonl、.ndjson 或 .txt，最多 8 MiB）<input type="file" accept=".jsonl,.ndjson,.txt"></label>'+
    '<p>每行示例 <code>{"arrival_ms":1200,"input_tokens":512}</code></p><button type="button">试用示例数据</button>'+
    '<div class="portal-output" aria-live="polite"></div></section>';
  const out=root.querySelector(".portal-output"), file=root.querySelector("input");
  let revision=0;
  function summarize(rows,example) {
    const bins=new Map();
    if(!rows.length) throw Error("empty");
    for(const row of rows) {
      if (!row || Object.keys(row).length!==2 || !Number.isSafeInteger(row.arrival_ms) || row.arrival_ms<0 ||
        !Number.isSafeInteger(row.input_tokens) || row.input_tokens<0) throw Error("fields");
      const sec=Math.floor(row.arrival_ms/1000), bin=bins.get(sec)||{sec,n:0,tokens:0};
      bin.n++; bin.tokens+=row.input_tokens;
      if(!Number.isSafeInteger(bin.tokens)) throw Error("overflow");
      bins.set(sec,bin);
    }
    const list=[...bins.values()];
    const peak=k=>list.reduce((a,b)=>a[k]>b[k]||a[k]===b[k]&&a.sec<b.sec?a:b);
    const r=peak("n"), t=peak("tokens");
    const same=list.some(x=>x.n===r.n&&x.tokens===t.tokens);
    out.innerHTML='<h2>'+(example?"示例 · ":"")+rows.length+' 条请求，'+list.length+' 个有请求的秒窗</h2>'+
      '<p>请求最多的一秒从 '+r.sec+' 秒开始，共 '+r.n+' 条，输入 '+r.tokens+' token。</p>'+
      '<p>输入最多的一秒从 '+t.sec+' 秒开始，共 '+t.tokens+' token，分布在 '+t.n+' 条请求中。</p>'+
      '<p>'+(same?'两个峰值有重合。建议在高峰窗口核对排队时间和首字延迟。':'两个峰值出现在不同窗口。建议分别复现密集请求和大输入量，比较排队与首字延迟。')+' 并列时展示最早窗口。</p>'+
      '<a href="#catalog">查看优化方向 →</a>　<a href="#instances">选择实验负载 →</a>';
  }
  root.querySelector("button").onclick=()=>{
    ++revision;file.value="";
    summarize([64,128,64,4096].map((input_tokens,i)=>({arrival_ms:[0,100,300,1200][i],input_tokens})),true);
  };
  file.onchange=async()=>{
    const id=++revision, f=file.files[0];out.replaceChildren();
    if (!f) return;
    if (!f.size) {out.textContent="文件为空，请重新选择 JSONL 文件。";return;}
    if (f.size>8*1024*1024) {out.textContent="文件超过 8 MiB，请先截取有效时间窗。";return;}
    try {
      const data=await f.text();
      if(id===revision) summarize(data.trim().split(/\r?\n/).map(s=>JSON.parse(s)),false);
    } catch {if(id===revision)out.textContent="请检查文件。每行须为一个 JSON 对象，只含 arrival_ms 和 input_tokens 两个非负整数。";}
  };
}

function show(key,id) {
  const root=document.getElementById("view-guide");
  if(key==="runs") {
    root.innerHTML='<div></div>';
    window.Studio.experiment.intake(root.firstElementChild);
    const card = root.querySelector(".experiment-review");
    const title = document.createElement("h1");
    title.textContent = "结果比较";
    card.querySelector("h2").replaceWith(title);
    card.querySelector("p").textContent = "在本机读取 studio-report.json，每份最多 8 MiB。按比较类型选择 1 至 4 份，可逐份添加。";
    card.querySelector("[aria-live]").classList.add("portal-output");
  } else if(key==="recipe"||key==="preview") build(root,id);
  else if(key==="report"||key==="analysis") traffic(root);
  else return false;
  return true;
}

async function start() {
  window.studioSite={show};
  window.studioSnapshot=await catalog();
  connectDirectoryControls(document.getElementById("overview"));
  await load("app.js");
  document.querySelector(".app-shell").hidden=false;
  loader.remove();
}
start().catch(()=>{
  loader.innerHTML='<a href="../#/">返回研报</a>　负载研究资源加载失败。<button>重新加载</button>';
  loader.querySelector("button").onclick=()=>location.reload();
});
