import {guide} from "./guide.js";
import hashes from "./assets.json";


import script from "./assets/app.js?url&no-inline";
import "./assets/app.css";
import "../src/styles/tokens.css";
import "../src/styles/edition-tokens.css";
import "../src/styles/fields.css";
import "./portal.css";
import {connectDirectoryControls} from "./directory-controls.js";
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

import {build,dataset,useSpec} from "./recipe.js";
import {traffic} from "./traffic.js";
import {records} from "./notebook.js";
import {initBridge,links,goLocal} from "./bridge.js";
import {inspect} from "./analysis.js";
import {templates,own} from "./materials.js";
import {forecast} from "./growth.js";
import {board} from "./exchange.js";

function sections(){
  const growth=document.getElementById("view-growth");
  growth.insertAdjacentHTML("afterbegin",'<div class="site-build growth-actions"><a href="#growth/self">导入业务历史，检验预测 →</a></div>');
  initBridge();guide();
}
function sources(body){
  const anchor=body.querySelector(".at-head")||body.firstElementChild;
  anchor?.insertAdjacentHTML("afterend",links([["local","核对自有数据集"],["recipe/own","用自己的文本构造"]]));
}
function reverse(parent,id){
  const box=document.createElement("div");
  box.className="site-build";
  box.innerHTML=goLocal("catalog/mods/"+id,"按运行条件反查可试负载");
  parent.append(box);
}

function show(key,id,step) {
  const root=document.getElementById("view-guide");
  if(key==="runs")records(root,null,id==="receive"?step:null);
  else if(key==="preview")templates(root);
  else if(key==="recipe"&&id==="own")own(root);
  else if(key==="recipe")build(root,id);
  else if(key==="growth"&&id==="self")forecast(root);
  else if(key==="report"&&["sessions","agent"].includes(id))inspect(root,id);
  else if(key==="report"||key==="analysis")traffic(root,key);
  else if(key==="local")inspect(root,"local");
  else return false;
  return true;
}

async function start() {
  window.studioSite={show,dataset,useSpec,board,reverse,forecast,sections,sources};
  window.studioSnapshot=await catalog();
  connectDirectoryControls(document.querySelector(".app-shell"));
  await load("app.js");
  document.querySelector(".app-shell").hidden=false;
  loader.remove();
}
start().catch(()=>{
  loader.innerHTML='<a href="../#/">返回研报</a>　负载研究资源加载失败。<button>重新加载</button>';
  loader.querySelector("button").onclick=()=>location.reload();
});
