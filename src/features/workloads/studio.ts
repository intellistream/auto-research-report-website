import template from "../../../workloads/index.html?raw";
import snapshot from "../../../workloads/assets/catalog.json.gz?url&no-inline";
import studioStyle from "../../../workloads/assets/app.css?inline";
import portalStyle from "../../../workloads/portal.css?inline";
import fields from "../../styles/fields.css?inline";
import integratedStyle from "./studio.css?inline";
import { connectDirectoryControls } from "../../../workloads/directory-controls.js";
import { workspacePath } from "./navigation";

async function readCatalog() {
  const response = await fetch(snapshot, { credentials: "omit" });
  if (!response.ok) throw new Error("研究数据下载失败");
  const blob = await response.blob();
  const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const compressed = header[0] === 31 && header[1] === 139;
  const content = compressed ? blob.stream().pipeThrough(new DecompressionStream("gzip")) : blob;
  const catalog = await new Response(content).json();
  if (!catalog?.use_coverage?.records?.length) throw new Error("研究数据不完整");
  return catalog;
}

type Navigate = (path: string, replace?: boolean) => void;

// Only the scientific views use the upstream DOM renderers. They get a private
// event target, ID space and CSS scope. React Router owns the real location.
export async function createWorkspace() {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = [studioStyle, fields, portalStyle, integratedStyle].join("\n");
  const body = document.createElement("div");
  body.className = "workload-portal";
  const payload = document.createElement("template");
  payload.innerHTML = template;
  const content = payload.content.querySelector("#overview")!;
  content.querySelector("footer")?.remove();
  const holder = document.createElement("div");
  holder.id = "overview";
  holder.append(...content.childNodes);
  const connection = payload.content.querySelector(".studio-mode")!;
  const tools = document.createElement("div");
  tools.className = "wk-tools";
  body.append(holder, connection, tools, payload.content.querySelector("#toast")!);
  const themeRoot = document.createElement("div");
  themeRoot.append(body);
  root.append(style, themeRoot);
  connectDirectoryControls(body);

  let navigate: Navigate | undefined;
  const location = { hash: "#home" };
  const history = {
    pushState(_: unknown, __: string, hash: string) { navigate?.(workspacePath(hash.slice(1))); },
    replaceState(_: unknown, __: string, hash: string) {
      if (location.hash === hash) return;
      location.hash = hash;
      navigate?.(workspacePath(hash.slice(1)), true);
    },
  };
  const [{ default: createStudio }, studioSnapshot] = await Promise.all([import("virtual:workload-engine"), readCatalog()]);
  const scope = {
    location, history, setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
    scrollTo() {}, studioSnapshot, studioSite: { show: () => true },
  };
  const workspace = {
    body, location,
    createElement: document.createElement.bind(document),
    createDocumentFragment: document.createDocumentFragment.bind(document),
    querySelector: root.querySelector.bind(root),
    querySelectorAll: root.querySelectorAll.bind(root),
    getElementById: root.getElementById.bind(root),
    addEventListener: root.addEventListener.bind(root),
    dispatchEvent: root.dispatchEvent.bind(root),
    get activeElement() { return root.activeElement; },
  };
  const studio = await createStudio(scope, workspace);
  // The site renders this heading even while the research data is loading.
  holder.querySelector("#view-growth > .x-title")?.remove();

  function updateLinks(node: Element) {
    const links = node.matches('a[href^="#"]') ? [node] : node.querySelectorAll('a[href^="#"]');
    for (const link of links) {
      const href = link.getAttribute("href")!;
      if (!href.startsWith("#/") && href.length > 1) link.setAttribute("href", "#" + workspacePath(href.slice(1)));
    }
  }
  updateLinks(body);
  const links = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof Element) updateLinks(record.target);
      else for (const node of record.addedNodes) if (node instanceof Element) updateLinks(node);
    }
  });
  links.observe(body, { childList: true, subtree: true, attributeFilter: ["href"] });
  root.addEventListener("click", event => {
    if (!(event instanceof MouseEvent) || !(event.target instanceof Element) || event.defaultPrevented ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const link = event.target.closest<HTMLElement>("[data-view],[data-route],a[href^='#'],[data-study],[data-compare]");
    if (!link) return;
    const d = link.dataset;
    const target = d.study ? "papers/" + d.study : d.compare ? "profiles/" + d.compare :
      d.atlasRoute || d.view || d.route || link.getAttribute("href")?.slice(1);
    if (!target) return;
    event.preventDefault();
    navigate?.(target.startsWith("/workloads") ? target : workspacePath(target));
  });

  return {
    attach(parent: HTMLElement, route: string, onNavigate: Navigate, recipe?: object) {
      navigate = onNavigate;
      parent.replaceChildren(host);
      holder.hidden = !!recipe || route === "runs";
      tools.hidden = !holder.hidden;
      const hash = "#" + route;
      const unchanged = hash === location.hash;
      location.hash = hash;
      if (recipe) {
        const command = studio.recipe.serverCommand(recipe);
        const details = document.createElement("details");
        details.className = "wk-command";
        const summary = document.createElement("summary"), pre = document.createElement("pre");
        summary.textContent = "查看构造命令";
        pre.textContent = command;
        details.append(summary, pre);
        const button = document.createElement("button");
        button.textContent = "复制构造命令";
        button.onclick = async () => {
          try { await navigator.clipboard.writeText(command); button.textContent = "已复制"; }
          catch { details.open = true; button.textContent = "请手动复制下方命令"; }
        };
        tools.replaceChildren(button, details);
        studio.experiment.mount(tools, { custom: true });
        tools.querySelector("details.experiment-steps")?.setAttribute("open", "");
      } else if (route === "runs") {
        if (!unchanged || !tools.querySelector(".experiment-review")) {
          const anchor = document.createElement("div");
          tools.replaceChildren(anchor);
          studio.experiment.intake(anchor);
          tools.querySelector("h2")?.remove();
          tools.querySelector("p")!.textContent = "studio-report.json · 1–4 份 · 每份最大 8 MiB · 仅在本机读取";
        }
      } else {
        // A new catalog selection must not hold on to imported reports.
        tools.replaceChildren();
        studio.router.render();
        if (holder.querySelector("#view-home:not([hidden])")) throw Error("没有对应的研究页面");
      }
      function theme() { themeRoot.dataset.theme = document.documentElement.dataset.theme || "light"; }
      theme();
      const observer = new MutationObserver(theme);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      return () => { observer.disconnect(); navigate = undefined; host.remove(); };
    },
  };
}
