// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSafeSkillMarkdown } from "./WorkbenchResearchMarkdown";
import type { LocalFileAnchor } from "./workbench-local-files-types";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("structures notes and keeps references, calls to action and code distinct", () => {
  const text = [
    "## 调度争用", "### 推理链", "1. 内存 → 并发 [材料:E1 p.2]", "2. 负载 [PagedAttention p.4]",
    "- 调度 [vLLM #42]", "视觉未核查", "撤回判据：无收益", "| 条件 | 结果 |", "| --- | --- |",
    "| 32K | 未知 |", "```text", "<img src=x onerror=alert(1)>", "```",
  ].join("\n");
  const { container } = render(<article>{renderSafeSkillMarkdown(text)}</article>);
  expect(screen.getAllByRole("heading")).toHaveLength(2);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-citation")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-research-warning,.wb-decision")).toHaveLength(2);
  expect(screen.getByRole("table").textContent).toContain("32K");
  expect(container.querySelector("pre code")?.textContent).toBe("<img src=x onerror=alert(1)>");
  expect(container.querySelector("img,script,a")).toBeNull();
});

it("renders unsafe syntax as literal text even inside structured blocks", () => {
  const attack = "[来源](javascript:alert(1)) ![图](https://example.invalid/x) <script>bad()</script>";
  const { container } = render(<article>{renderSafeSkillMarkdown("## " + attack + "\n- " + attack)}</article>);
  expect(screen.getByRole("heading").textContent).toBe(attack);
  expect(screen.getByRole("listitem").textContent).toBe(attack);
  expect(container.querySelector("img,script,a,iframe")).toBeNull();
});
const anchor: LocalFileAnchor = { fileId: "paper", parseVersion: "v1", locationId: "p123", location: { kind: "pdf", page: 123 } };
const token = "[材料:论文甲 p.123]";
const anchors = new Map([[token, { anchor, number: 1, displayName: "论文甲", label: "论文甲 · 第 123 页，查看来源" }]]);

it("renders all 266 authorized occurrences as native keyboard accessible buttons", () => {
  const onOriginal = vi.fn();
  const markdown = "## 正文\n" + Array.from({ length: 266 }, (_, n) => `${n}. 结果 ${token}`).join("\n");
  const started = performance.now();
  const { container } = render(<>{renderSafeSkillMarkdown(markdown, { anchors, onOriginal })}</>);
  const buttons = container.querySelectorAll<HTMLButtonElement>("button.wb-citation");
  expect(buttons).toHaveLength(266);
  buttons.forEach(button => {
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("论文甲 · 第 123 页，查看来源");
    fireEvent.click(button);
    expect(button.textContent).toBe("[1, p.123]");
    const dialog = document.getElementById(button.getAttribute("aria-controls")!)!;
    const action = dialog.querySelector<HTMLButtonElement>("button")!;
    expect(action.textContent).toBe("打开原文");
    expect(document.activeElement).toBe(action);
    fireEvent.click(action);
  });
  expect(onOriginal).toHaveBeenCalledTimes(266);
  expect(onOriginal.mock.calls.every(([value]) => value === anchor)).toBe(true);
  console.info("PR491_FIX1_266_MS=" + (performance.now() - started).toFixed(1));
});

it("binds headings, bold prose, list items and table cells without active URLs or HTML", () => {
  const onOriginal = vi.fn();
  const { container } = render(<>{renderSafeSkillMarkdown(`### ${token}\n**结果 ${token}**\n- ${token}\n| 结果 | 依据 |\n|---|---|\n| 实验 | ${token} |\n<img src=x onerror=alert(1)> ${token} [link](javascript:alert(1))`, { anchors, onOriginal })}</>);
  expect(screen.getAllByRole("button")).toHaveLength(5);
  expect(container.querySelector("img, script, a, iframe")).toBeNull();
});

it("leaves unknown, revoked, placeholder and unqualified markers inert", () => {
  const onOriginal = vi.fn();
  const context = { anchors: new Map([...anchors, ["[sid]", { anchor, number: 9, displayName: "未授权", label: "must never be used" }]]), onOriginal };
  const { rerender, container } = render(<>{renderSafeSkillMarkdown(`${token} [材料:外部 p.123] [sid] [1234567890abcdef] [p.123]`, context)}</>);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  rerender(<>{renderSafeSkillMarkdown(`${token} [sid]`, { anchors: new Map(), onOriginal })}</>);
  expect(screen.queryByRole("button")).toBeNull();
  fireEvent.click(container);
  expect(onOriginal).not.toHaveBeenCalled();
});

it("uses artifact order for historical UUIDs, deduplicates adjacent same pages and never reveals unknown names", () => {
  const id = "12345678-1234-1234-1234-123456789abc", marker = `[材料:${id} p.123]`;
  const materials = new Map([[id, { number: 4, displayName: "很长的授权文件名".repeat(50) + ".pdf" }]]);
  const onOriginal = vi.fn();
  const { container } = render(<>{renderSafeSkillMarkdown(marker + `[材料：${id} p.123]` + marker + " [材料:unknown p.123]", {
    materials, anchors: new Map([[marker, { anchor, label: "授权原页" }]]), onOriginal,
  })}</>);
  expect(container.querySelectorAll("sup button")).toHaveLength(1);
  expect(container.textContent).toBe("[4, p.123] [来源待核]");
  fireEvent.mouseMove(screen.getByRole("button"));
  expect(screen.getByRole("dialog").textContent).toContain(materials.get(id)!.displayName);
  expect(screen.getByRole("dialog").textContent).not.toContain("unknown");
  expect(onOriginal).not.toHaveBeenCalled();
});

it("opens page-less and unavailable authorized sources without granting an original-page action", () => {
  const materials = new Map([["text", { number: 2, displayName: "实验记录.txt", noFixedPage: true }],
    ["pdf", { number: 3, displayName: "定位缺失.pdf" }]]);
  const onOriginal = vi.fn();
  render(<>{renderSafeSkillMarkdown("[材料:text p.123] [材料:pdf p.3] [材料:missing p.4]", {
    materials, anchors: new Map([["[材料:text p.123]", { anchor, label: "错误的文本页锚" }]]), onOriginal,
  })}</>);
  const buttons = screen.getAllByRole("button");
  expect(buttons.map(button => button.textContent)).toEqual(["[2]", "[3, p.3]"]);
  fireEvent.click(buttons[0]);
  expect(screen.getByRole("dialog").textContent).toContain("实验记录.txt");
  expect(screen.getByRole("dialog").textContent).toContain("无固定页码 · 定位暂不可用");
  fireEvent.click(buttons[1]);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("dialog").textContent).toContain("第 3 页 · 定位暂不可用");
  expect(screen.queryByRole("button", { name: "打开原文" })).toBeNull();
  expect(onOriginal).not.toHaveBeenCalled();
});

it("supports focus, click toggle, outside close, hover and Escape before native reader listeners", () => {
  const onOriginal = vi.fn();
  const view = render(<div className="wb-agent-reader"><button>外部</button>{renderSafeSkillMarkdown(token, { anchors, onOriginal })}</div>);
  const trigger = screen.getByRole("button", { name: /论文甲/ }), closed = vi.fn();
  view.container.firstElementChild!.addEventListener("keydown", event => { if ((event as KeyboardEvent).key === "Escape") closed(); });
  fireEvent.focus(trigger);
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(trigger, { key: "Enter" });
  const action = within(screen.getByRole("dialog")).getByRole("button", { name: "打开原文" });
  expect(document.activeElement).toBe(action);
  fireEvent.keyDown(action, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(closed).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.pointerDown(screen.getByRole("button", { name: "外部" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps a single popup across Markdown bodies and clears metadata immediately after revocation", () => {
  const onOriginal = vi.fn();
  const view = render(<>{renderSafeSkillMarkdown(token, { anchors, onOriginal })}{renderSafeSkillMarkdown(token, { anchors, onOriginal })}</>);
  const triggers = screen.getAllByRole("button", { name: /论文甲/ });
  fireEvent.click(triggers[0]); fireEvent.click(triggers[1]);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(triggers[0].getAttribute("aria-expanded")).toBe("false");
  expect(triggers[1].getAttribute("aria-expanded")).toBe("true");
  view.rerender(<>{renderSafeSkillMarkdown(token, { anchors: new Map(), onOriginal })}</>);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(view.container.textContent).toBe("[来源待核]");
  expect(view.container.querySelector(".wb-citation-unavailable")?.getAttribute("title")).toContain("无法对应到已授权材料或页码");
});

it("splits table delimiters around escaped pipes and matched single or multiple backtick spans", () => {
  render(<>{renderSafeSkillMarkdown("| 方法 | 条件 | 结果 |\n| --- | --- | --- |\n| A\\|B | `a | b` | 32.5 ms / batch=16 |\n| C | ``a ` | b`` | 2.7×（同设备） |")}</>);
  const rows = screen.getAllByRole("row");
  expect(rows.map(row => within(row).queryAllByRole("cell").length)).toEqual([0, 3, 3]);
  expect(screen.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["A|B", "a | b", "32.5 ms / batch=16", "C", "a ` | b", "2.7×（同设备）"]);
  expect(screen.getByRole("table").querySelectorAll("code")).toHaveLength(2);
});

it.each(["Enter", " "])("moves keyboard activation %s into the first and middle reference actions without manual action focus", key => {
  const second = "[材料:second p.3]", secondAnchor = { ...anchor, locationId: "p3", location: { kind: "pdf" as const, page: 3 } };
  const onOriginal = vi.fn();
  const view = render(<>{renderSafeSkillMarkdown(`${token} ${second} [材料:notes]`, {
    anchors: new Map([...anchors, [second, { anchor: secondAnchor, number: 2, displayName: "第二篇", label: "第二篇" }]]),
    materials: new Map([["notes", { number: 3, displayName: "笔记.txt", noFixedPage: true }]]), onOriginal,
  })}</>);
  const triggers = view.container.querySelectorAll<HTMLButtonElement>("button.wb-citation");
  for (let i = 0; i < 2; i++) {
    triggers[i].focus(); fireEvent.keyDown(triggers[i], { key });
    const action = document.activeElement as HTMLButtonElement;
    expect(action.textContent).toBe("打开原文");
    // jsdom does not perform the native button default click; Chromium covers that path.
    fireEvent.click(action);
    expect(onOriginal).toHaveBeenLastCalledWith(i ? secondAnchor : anchor);
  }
  triggers[2].focus(); fireEvent.keyDown(triggers[2], { key });
  expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toBe("关闭来源");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(triggers[2]);
});

it("never moves keyboard focus for hover or replaces an explicitly focused action on hover", () => {
  const onOriginal=vi.fn();
  const view=render(<><button>阅读前控件</button>{renderSafeSkillMarkdown(token+" "+token,{anchors,onOriginal})}</>);
  const outside=screen.getByRole("button",{name:"阅读前控件"});outside.focus();
  const triggers=view.container.querySelectorAll<HTMLButtonElement>("button.wb-citation");
  fireEvent.mouseMove(triggers[0]);expect(document.activeElement).toBe(outside);
  fireEvent.click(triggers[0]);const action=document.activeElement;
  fireEvent.mouseMove(triggers[1]);expect(document.activeElement).toBe(action);
  expect(triggers[0].getAttribute("aria-expanded")).toBe("true");
  expect(triggers[1].getAttribute("aria-expanded")).toBe("false");
  fireEvent.keyDown(document.activeElement!,{key:"Escape"});
  fireEvent.mouseEnter(triggers[0]);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.mouseMove(triggers[0]);
  expect(screen.getByRole("dialog")).toBeTruthy();
});

it.each(["missing", "show-throws", "hide-throws", "probe-throws"])("keeps the body and usable fallback mounted when native popover is %s", mode => {
  const show = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "showPopover"), hide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "hidePopover");
  Object.defineProperty(HTMLElement.prototype, "showPopover", {configurable:true,value: mode === "missing" ? undefined : () => { if (mode === "show-throws") throw new DOMException("fixture", "InvalidStateError"); }});
  Object.defineProperty(HTMLElement.prototype, "hidePopover", {configurable:true,value: mode === "missing" ? undefined : () => { if (mode === "hide-throws") throw new DOMException("fixture", "InvalidStateError"); }});
  if (mode === "probe-throws") Object.defineProperty(HTMLElement.prototype,"showPopover",{configurable:true,get:()=>{throw new DOMException("fixture","InvalidStateError");}});
  try {
    const onOriginal = vi.fn();
    const view = render(<>{renderSafeSkillMarkdown("## 正文\n" + token + " " + token, { anchors, onOriginal })}</>);
    const triggers = view.container.querySelectorAll<HTMLButtonElement>("button.wb-citation");
    fireEvent.click(triggers[0]);
    if (mode !== "hide-throws") expect(screen.getByRole("dialog").hasAttribute("popover")).toBe(false);
    fireEvent.click(screen.getByRole("button", {name:"打开原文"}));
    expect(onOriginal).toHaveBeenCalledWith(anchor);
    fireEvent.click(triggers[1]);
    expect(screen.getByRole("dialog").hasAttribute("popover")).toBe(false);
    expect(view.container.querySelectorAll("button.wb-citation")).toHaveLength(2);
    expect(screen.getByRole("heading", {name:"正文"})).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, {key:"Escape"});
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    cleanup();
    if (show) Object.defineProperty(HTMLElement.prototype,"showPopover",show); else delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover;
    if (hide) Object.defineProperty(HTMLElement.prototype,"hidePopover",hide); else delete (HTMLElement.prototype as Partial<HTMLElement>).hidePopover;
  }
});

it("yields Escape to 229 composition and upper menus, and suppresses passive modal focus return", async () => {
  const onOriginal = vi.fn();
  const view = render(<>{renderSafeSkillMarkdown(token, {anchors,onOriginal})}</>);
  const trigger = view.container.querySelector<HTMLButtonElement>("button.wb-citation")!;
  fireEvent.mouseMove(trigger);
  const composing = new KeyboardEvent("keydown",{key:"Escape",keyCode:229,bubbles:true,cancelable:true});
  document.dispatchEvent(composing);
  expect(composing.defaultPrevented).toBe(false); expect(screen.getByRole("dialog")).toBeTruthy();
  const menu = document.createElement("div"); menu.setAttribute("role","menu"); document.body.append(menu);
  const escape = new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true});
  document.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(false); expect(screen.getByRole("dialog")).toBeTruthy(); menu.remove();
  const modal = document.createElement("dialog"); modal.open=true; modal.tabIndex=-1; document.body.append(modal);
  fireEvent.focusIn(modal);
  expect(screen.queryByRole("dialog",{name:"来源 [1]"})).toBeNull();
  modal.remove(); trigger.focus();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(trigger,{key:"Enter"}); expect(screen.getByRole("dialog")).toBeTruthy();
});

it.each([
  ["| a \\` | b \\` |", ["a `","b `"]],
  ["| a\\|b | c |", ["a|b","c"]],
  ["| a\\\\| b |", ["a\\\\","b"]],
  ["| a\\\\\\|b | c |", ["a\\\\|b","c"]],
  ["| `a | b` | c |", ["a | b","c"]],
  ["| ``a | `b` | c`` | d |", ["a | `b` | c","d"]],
])("keeps table escape and delimiter rules aligned for %s", (row, expected) => {
  render(<>{renderSafeSkillMarkdown("| 条件 | 数值 |\n| --- | --- |\n" + row)}</>);
  expect(screen.getAllByRole("cell").map(cell=>cell.textContent)).toEqual(expected);
});
it("pads short rows and retains every character of inconsistent or over-wide tables", () => {
  const view = render(<>{renderSafeSkillMarkdown("| 条件 | 数值 |\n| --- | --- |\n| 32.5 ms |")}</>);
  expect(screen.getAllByRole("cell").map(cell=>cell.textContent)).toEqual(["32.5 ms",""]);
  for (const markdown of ["| a | b |\n| --- | --- | --- |\n| 1 | 2 |", "| a | b |\n| --- | --- |\n| 32.5 ms | batch=16 | 2.7× |"] ) {
    view.rerender(<>{renderSafeSkillMarkdown(markdown)}</>);
    expect(screen.queryByRole("table")).toBeNull(); expect(view.container.textContent).toBe(markdown);
  }
});

it.each(["native", "getter-throws"])("protects keyboard focus from hover across two bodies (%s)", mode => {
  const show=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"showPopover"), hide=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"hidePopover");
  Object.defineProperty(HTMLElement.prototype,"showPopover",mode === "native" ? {configurable:true,value:()=>undefined}
    : {configurable:true,get:()=>{throw new DOMException("fixture","InvalidStateError");}});
  Object.defineProperty(HTMLElement.prototype,"hidePopover",{configurable:true,value:()=>undefined});
  try {
    const context={anchors,onOriginal:vi.fn()};
    const view=render(<><article data-testid="body-a">{renderSafeSkillMarkdown(token+" "+token,context)}</article><article data-testid="body-b">{renderSafeSkillMarkdown(token,context)}</article></>);
    const a=view.getByTestId("body-a").querySelectorAll<HTMLButtonElement>("button.wb-citation"), b=view.getByTestId("body-b").querySelector<HTMLButtonElement>("button.wb-citation")!;
    a[0].focus();fireEvent.keyDown(a[0],{key:"Enter"});const action=document.activeElement;
    expect((action as HTMLElement).textContent).toBe("打开原文");
    for (const trigger of [a[1],b]) {
      fireEvent.mouseEnter(trigger);fireEvent.mouseMove(trigger);
      expect(document.activeElement).toBe(action);expect(a[0].getAttribute("aria-expanded")).toBe("true");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");expect(screen.getAllByRole("dialog")).toHaveLength(1);
    }
    fireEvent.click(b);
    expect(a[0].getAttribute("aria-expanded")).toBe("false");expect(b.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(action);expect((document.activeElement as HTMLElement).textContent).toBe("打开原文");
    a[1].focus();fireEvent.keyDown(a[1],{key:" "});
    expect(a[1].getAttribute("aria-expanded")).toBe("true");expect(b.getAttribute("aria-expanded")).toBe("false");
  } finally {
    cleanup();
    if(show)Object.defineProperty(HTMLElement.prototype,"showPopover",show);else delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover;
    if(hide)Object.defineProperty(HTMLElement.prototype,"hidePopover",hide);else delete (HTMLElement.prototype as Partial<HTMLElement>).hidePopover;
  }
});

it.each(["prepend","append"])("orders native layers by toggle activation instead of DOM %s order", order => {
  const show=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"showPopover"),hide=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"hidePopover"),open=new WeakSet<HTMLElement>();
  const matches=HTMLElement.prototype.matches;
  vi.spyOn(HTMLElement.prototype,"matches").mockImplementation(function(this:HTMLElement,selector){return selector===":popover-open" ? open.has(this) : matches.call(this,selector);});
  const toggle=(node:HTMLElement,state:string)=>{node.dispatchEvent(Object.assign(new Event("beforetoggle"),{newState:state}));if(state==="open")open.add(node);else open.delete(node);node.dispatchEvent(Object.assign(new Event("toggle"),{newState:state}));};
  Object.defineProperty(HTMLElement.prototype,"showPopover",{configurable:true,value:function(this:HTMLElement){toggle(this,"open");}});
  Object.defineProperty(HTMLElement.prototype,"hidePopover",{configurable:true,value:function(this:HTMLElement){toggle(this,"closed");}});
  let upper:HTMLElement|undefined;
  try {
    const view=render(<>{renderSafeSkillMarkdown(token,{anchors,onOriginal:vi.fn()})}</>);
    const trigger=view.container.querySelector<HTMLButtonElement>("button.wb-citation")!;
    fireEvent.click(trigger);
    upper=document.createElement("div");upper.setAttribute("popover","manual");document.body[order === "prepend" ? "prepend" : "append"](upper);upper.showPopover();
    const event=new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true});document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);expect(trigger.getAttribute("aria-expanded")).toBe("true");
    upper.hidePopover();upper.remove();
    fireEvent.keyDown(document.activeElement!,{key:"Escape"});
    expect(trigger.getAttribute("aria-expanded")).toBe("false");expect(document.activeElement).toBe(trigger);
  } finally {
    upper?.remove();cleanup();vi.restoreAllMocks();
    if(show)Object.defineProperty(HTMLElement.prototype,"showPopover",show);else delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover;
    if(hide)Object.defineProperty(HTMLElement.prototype,"hidePopover",hide);else delete (HTMLElement.prototype as Partial<HTMLElement>).hidePopover;
  }
});

it("closes on null focusout and window blur, but preserves internal pointer blur and original clicks", () => {
  const onOriginal=vi.fn();const view=render(<>{renderSafeSkillMarkdown(token,{anchors,onOriginal})}</>);
  const trigger=view.container.querySelector<HTMLButtonElement>("button.wb-citation")!;
  fireEvent.click(trigger);let action=screen.getByRole("button",{name:"打开原文"});
  const blank=screen.getByRole("dialog").querySelector("strong")!;
  fireEvent.pointerDown(blank);fireEvent.focusOut(action,{relatedTarget:null});fireEvent.pointerUp(blank);fireEvent.click(blank);
  expect(screen.getByRole("dialog")).toBeTruthy();fireEvent.click(action);expect(onOriginal).toHaveBeenCalledWith(anchor);
  fireEvent.click(trigger);action=screen.getByRole("button",{name:"打开原文"});fireEvent.focusOut(action,{relatedTarget:null});
  expect(screen.queryByRole("dialog")).toBeNull();expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);fireEvent(window,new Event("blur"));
  expect(screen.queryByRole("dialog")).toBeNull();expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it.each([false,true])("keeps safe inline citations in lossless table fallback (separator mismatch: %s)", mismatch => {
  const markdown=["| 条件 | 指标 |",mismatch?"| --- | --- | --- |":"| --- | --- |",`| A ${token} [材料:unknown p.4] | 32.5 ms |`,"| batch=16 | 2.7× | 345678901 |"].join("\n");
  const onOriginal=vi.fn();const view=render(<>{renderSafeSkillMarkdown(markdown,{anchors,onOriginal})}</>);
  expect(screen.queryByRole("table")).toBeNull();
  const text=view.container.textContent!;
  expect(text).toBe(markdown.replace(token,"[1, p.123]").replace("[材料:unknown p.4]","[来源待核]"));
  expect(text).not.toContain("[材料:");expect(text.split("|")).toHaveLength(markdown.split("|").length);
  expect(view.container.querySelectorAll("sup button.wb-citation")).toHaveLength(1);
  expect(view.container.querySelector("img,script,a,iframe")).toBeNull();
  fireEvent.click(view.container.querySelector("button.wb-citation")!);fireEvent.click(screen.getByRole("button",{name:"打开原文"}));
  expect(onOriginal).toHaveBeenCalledWith(anchor);
});
