import {esc} from "./shared.js";

const places=[
  ["recipe","材料构造与在线助手"],["preview","图文突发、前缀重访"],["report","流量保真与公开材料选配"],
  ["analysis","轨迹与压力"],["growth","业务历史预测和回测"],["runs","服务器批次与反馈"],["local","登记自有数据集"],
  ["pairs","文本配对"],["context","证据访问"],["vision","同图多问"],["revisit","受控重访"],
  ["serving-pairs","服务侧输入对照"],["placement","适配器与作业放置"],["shape","请求形状"],["segment","同文异位"],
  ["parallel","并行对照"],["numeric","精度与裁剪"],["lifecycle","启动、能耗与恢复"],["expert","专家路由"],
  ["hybrid","混合检查点"],["resource","模型与共置"],["moon","匿名前缀对照"]
];
export function portURL(port,route) {
  if(!/^[1-9]\d{0,4}$/.test(port)||+port>65535||+port<1024)return "";
  if(!/^[\w@./%~-]{1,384}$/.test(route)||route.includes(".."))return "";
  return "http://127.0.0.1:"+port+"/studio/#"+route;
}
export function initBridge(){
  const dialog=document.createElement("dialog");
  dialog.className="portal-form studio-local";
  dialog.innerHTML='<form method="dialog"><button class="minor">关闭</button></form><h1>打开完整工作台</h1>'+
    '<p>读取本机原件、查看服务器历史或使用在线助手时，打开你自己运行的工作台。页面不会自动连接或提交请求。</p>'+
    '<label>要打开的功能<select></select></label><label>本机端口<input type="number" min="1024" max="65535" step="1" required placeholder="终端显示的端口"></label>'+
    '<a class="site-link" target="_blank" rel="noopener noreferrer">在新标签页打开</a><small role="status"></small>'+
    '<details><summary>首次启动或连接失败？检查服务和端口</summary><p>在已按<button type="button" class="text-action" data-guide="server">安装手册</button>准备工作台、固定读取器和所需资源的环境执行。没有授权时请勿启用在线模型。</p>'+
    '<pre></pre><p>如果服务运行在服务器上，先通过 SSH 将它转发到本机。上方填写本机端口。确认端口属于自己的工作台。</p></details>';
  document.body.append(dialog);
  const port=dialog.querySelector("input"),select=dialog.querySelector("select"),link=dialog.querySelector("a");
  function update(){
    const url=portURL(port.value,select.value);
    if(url)link.href=url;else link.removeAttribute("href");
    link.textContent=url?"打开"+select.selectedOptions[0].textContent+" ↗":"请填写有效端口";
    dialog.querySelector("small").textContent=url||"请先启动自己的工作台，填写终端中的本地端口。";
    dialog.querySelector("pre").textContent=url?"python -I -m llm_serving_workloads.studio serve --port "+Number(port.value):"";
  }
  port.oninput=select.onchange=update;
  function open(route){
    const [key,id]=location.hash.slice(1).split("/");
    const chosen=route||({recipe:"recipe",preview:"preview",report:"report",analysis:"analysis",runs:"runs",growth:"growth",local:"local"})[key];
    select.replaceChildren();
    if(!chosen&&["instances","profiles","catalog","factors","study"].includes(key)&&id&&portURL("8765",location.hash.slice(1)))
      select.add(new Option("当前页面",location.hash.slice(1)));
    for(const [k,v] of places)select.add(new Option(v,k));
    if(chosen&&places.some(x=>x[0]===chosen))select.value=chosen;
    else if(chosen&&portURL("8765",chosen))select.add(new Option("所选功能",chosen,true,true));
    update();dialog.showModal();
  }
  const button=document.createElement("button");button.className="open-workbench";button.textContent="完整工作台";button.onclick=()=>open();
  document.querySelector(".main-nav").append(button);
  document.addEventListener("click",e=>{
    const b=e.target.closest("[data-open-local]");
    if(b){e.preventDefault();open(b.dataset.openLocal);}
  });
}
export function links(rows){
  return '<div class="site-line task-paths">'+rows.map(([key,name])=>'<a href="#'+esc(key)+'">'+esc(name)+' →</a>').join("")+'</div>';
}
export function goLocal(route,label){
  return '<button type="button" class="minor" data-open-local="'+esc(route)+'">'+esc(label)+' ↗</button>';
}
