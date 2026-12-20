export const esc = value => String(value??"").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
export const help = 'https://github.com/intellistream/llm-workload-mod-evidence/blob/main/workload-preparation/docs/workload-studio.md';
export function localGuide(route, title) {
  return '<details class="local-guide"><summary>'+title+'</summary>'+
    '<p>在有材料权限的电脑上，按<a href="'+help+'" target="_blank" rel="noopener">安装说明</a>准备工作台和数据。在该环境执行</p>'+
    '<pre>python -I -m llm_serving_workloads.studio serve --port 0</pre>'+
    '<p>用本机浏览器打开终端打印的工作台地址。可在下方填写该服务端口直达对应功能。研报站不会读取你的服务、材料和实验数据库。</p><button type="button" data-open-local="'+route+'" class="minor">打开对应功能 ↗</button></details>';
}
export function download(name, content, type="application/json") {
  const link=document.createElement("a");
  link.download=name;
  link.href=URL.createObjectURL(new Blob([content],{type}));
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),10000);
}
export function copyButton(button,pre){
  button.onclick=async()=>{
    try {await navigator.clipboard.writeText(pre.textContent);button.textContent="已复制";}
    catch {pre.closest("details").open=true;button.textContent="请手动复制下方命令";}
  };
}
export function canonical(o) {
  if (Array.isArray(o)) return o.map(canonical);
  if (!o || typeof o!=="object") return o;
  return Object.fromEntries(Object.keys(o).sort().map(k=>[k,canonical(o[k])]));
}
export async function configId(spec) {
  const bytes=new TextEncoder().encode(JSON.stringify(canonical(spec)));
  const digest=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,"0")).join("");
}
