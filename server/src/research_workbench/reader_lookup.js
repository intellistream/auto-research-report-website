// Public, read-only tool preview. Never interpret retrieved strings as markup.
"use strict";
try {
  const theme = localStorage.getItem("sage-research-theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
} catch { /* Use the system preference when storage is unavailable. */ }
const form = document.querySelector("form");
const input = document.querySelector("#keywords");
const scope = document.querySelector("#scope");
const message = document.querySelector("#status");
const list = document.querySelector("#results");
const boundary = document.querySelector("#boundary");
const submit = form.querySelector("button");
const path = "/api/reader/lookup";
const origin = location.origin;

function setExample(body) {
  const json = JSON.stringify(body).replaceAll("'", "'\\''");
  document.querySelector("#curl").textContent = [
    "curl -fsS '" + origin + path + "'",
    "  -H 'Origin: " + origin + "'",
    "  -H 'Content-Type: application/json'",
    "  --data '" + json + "'"
  ].join(" \\" + "\n");
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function result(item) {
  const entry = document.createElement("li");
  const meta = document.createElement("div");
  meta.className = "meta";
  const id = item.id.replace("github:vllm-project/vllm-ascend#", "vLLM Ascend #")
    .replace("github:vllm-project/vllm#", "vLLM #").replace("paper:", "arXiv ");
  const report = element("a", item.report_day + " 日报");
  report.href = "/reports/" + item.report_day;
  meta.append(element("span", id), report);
  const link = element("a", item.title || id);
  link.href = item.url;
  link.rel = "noreferrer noopener";
  link.target = "_blank";
  const heading = document.createElement("h2");
  heading.append(link);
  entry.append(meta, heading);
  for (const text of item.excerpts) entry.append(element("p", text));
  return entry;
}

let pending;
async function search() {
  const body = {keywords: input.value.trim(), scope: scope.value, limit: 3};
  if (!body.keywords) { input.focus(); return; }
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const timer = setTimeout(() => controller.abort(), 15000);
  submit.disabled = true;
  message.className = "";
  message.textContent = "正在检索…";
  list.setAttribute("aria-busy", "true");
  try {
    const response = await fetch(path, {
      method: "POST", credentials: "omit", signal: controller.signal,
      headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
    });
    if (controller !== pending) return;
    if (!response.ok) {
      message.className = "error";
      message.textContent = response.status === 422
        ? "请输入 1–8 个关键词，可使用中英文、数字、空格、#、点、连字符和下划线。"
        : "暂时无法检索，请稍后重试。";
      return;
    }
    const data = await response.json();
    if (controller !== pending) return;
    const n = data.sources.length;
    list.replaceChildren(...data.sources.map(result));
    boundary.hidden = !n;
    const notice = n ? "展示 " + n + " 条匹配" : "未找到匹配条目，请减少关键词或更换来源";
    message.textContent = "“" + body.keywords + "” · " + notice + " · 日报截至 " +
      data.latest_report_day + (data.partial ? "（部分日报已索引）" : "");
    setExample(body);
  } catch {
    if (controller !== pending) return;
    message.className = "error";
    message.textContent = controller.signal.aborted ? "检索超时，请重试。" : "连接失败，请重试。";
  } finally {
    clearTimeout(timer);
    if (controller === pending) {
      submit.disabled = false;
      list.removeAttribute("aria-busy");
    }
  }
}

form.addEventListener("submit", event => { event.preventDefault(); search(); });
scope.addEventListener("change", search);
setExample({keywords: "prefill", scope: "all", limit: 3});

const lookupPane = document.querySelector("#lookup");
const mcpPane = document.querySelector("#mcp");
const sections = document.querySelectorAll(".sections a");
function selectSection() {
  const isMcp = location.hash === "#mcp" || location.hash === "#mcp-reference";
  document.title = isMcp ? "MCP 接入 · 日报档案" : "公开日报检索 · SAGE Workbench";
  lookupPane.hidden = isMcp;
  mcpPane.hidden = !isMcp;
  for (const link of sections) {
    if (link.hash === (isMcp ? "#mcp" : "#lookup")) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
  if (location.hash === "#mcp-reference") {
    const reference = document.querySelector("#mcp-reference");
    reference.open = true;
    reference.scrollIntoView({block: "start"});
  } else {
    window.scrollTo(0, 0);
  }
  if (!isMcp && !pending) search();
}
window.addEventListener("hashchange", selectSection);
selectSection();

for (const button of document.querySelectorAll("[data-copy]")) {
  const label = button.textContent;
  const source = document.getElementById(button.dataset.copy);
  let timer;
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(source.textContent);
      button.textContent = "已复制";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "请手动复制";
    }
    timer = setTimeout(() => { button.textContent = label; }, 2200);
  });
}
