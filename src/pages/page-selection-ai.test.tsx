// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as sessionModule from "./WorkbenchSession";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { WorkbenchApi } from "./workbench-api";
import { MemoryRouter } from "react-router-dom";
import { AgentSelectionProvider } from "./AgentSelectionContext";
import PublicContentSelection from "./PublicContentSelection";
import { PageContentFeedback } from "./PageContentFeedback";

vi.hoisted(() => vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"));
const {createHash, webcrypto} = await vi.importActual<{
  webcrypto: Crypto;
  createHash: (algorithm: string) => {update: (input: string) => {digest: (encoding: "hex") => string}};
}>("node:crypto");
const {Buffer} = await vi.importActual<{Buffer: {from: (input: ArrayBuffer) => Uint8Array<ArrayBuffer>}}>("node:buffer");

const rectangles = ["getClientRects", "getBoundingClientRect"] as const;
const original = rectangles.map(key => Object.getOwnPropertyDescriptor(Range.prototype, key));
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); window.getSelection()?.removeAllRanges(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  rectangles.forEach((key, i) => { if (original[i]) Object.defineProperty(Range.prototype, key, original[i]!); else Reflect.deleteProperty(Range.prototype, key); });
});

it.each(["/", "/?day=2026-12-22", "/reports/"])("leaves native selection alone on %s", path => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  render(<MemoryRouter initialEntries={[path]}>
    <main id="main-content"><p>推理优化全景</p></main><PageContentFeedback />
  </MemoryRouter>);
  const text = screen.getByText("推理优化全景");
  const range = document.createRange();
  range.selectNodeContents(text);
  window.getSelection()?.addRange(range);
  fireEvent.pointerUp(text);
  fireEvent(document, new Event("selectionchange"));
  expect(window.getSelection()?.toString()).toBe("推理优化全景");
  expect(document.documentElement.hasAttribute("data-page-feedback-enabled")).toBe(false);
  expect(screen.queryByText("正在核对选文…")).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

it("captures topic DOM text against a hashed snapshot and hands only fixed coordinates to AI", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  // jsdom ArrayBuffers belong to a different realm; retain real SHA256 validation.
  vi.stubGlobal("crypto", {randomUUID: () => webcrypto.randomUUID(), subtle: {
    digest: (algorithm: string, bytes: ArrayBuffer) => webcrypto.subtle.digest(algorithm, Buffer.from(bytes)),
  }});
  const rect = {left: 10, right: 50, top: 10, bottom: 30, width: 40, height: 20};
  Object.defineProperty(Range.prototype, "getClientRects", {configurable: true, value: () => [rect]});
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {configurable: true, value: () => rect});
  const doc = {page: "topics-sample", route: "/topics/sample", title: "示例专题", blocks: [
    {text: "示例专题", context: "示例专题"}, {text: "甲😀乙", context: "示例专题"},
  ]};
  const raw = JSON.stringify(doc), version = createHash("sha256").update(raw).digest("hex");
  let ready!: () => void;
  const wait = new Promise<void>(resolve => { ready = resolve; });
  const fetcher = vi.fn(async (url: string) => {
    await wait;
    if (url.startsWith('/api/feedback/v1/topic-comments?')) return Response.json({ items: [], next: null });
    return url.endsWith("index.json") ? Response.json({"/topics/sample": version}) : new Response(raw);
  });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(WorkbenchNotesApi.prototype, "listItems").mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
  vi.spyOn(sessionModule, "useWorkbenchSession").mockReturnValue({
    api: new WorkbenchApi(), session: {member: {user_id: "reader", role: "researcher"}}
  } as sessionModule.WorkbenchSessionState);
  const openSelection = vi.fn().mockReturnValue(true);
  render(<MemoryRouter initialEntries={["/topics/sample"]}><AgentSelectionProvider value={{openSelection}}>
    <main id="main-content"><h1>示例专题</h1><p>甲😀乙</p></main><PageContentFeedback/>
  </AgentSelectionProvider></MemoryRouter>);
  const paragraph = screen.getByText("甲😀乙");
  const range = document.createRange(); range.setStart(paragraph.firstChild!, 1); range.setEnd(paragraph.firstChild!, 3);
  window.getSelection()?.addRange(range);
  fireEvent.pointerUp(paragraph);
  expect(screen.getByText("正在核对选文…")).toBeTruthy();
  expect(screen.queryByRole("button", {name: "问 AI"})).toBeNull();
  ready();
  await screen.findByRole("button", {name: "问 AI"});
  const panel = screen.getByRole("complementary", {name: "专题选文"});
  // Native pointerup and the delayed selectionchange may describe the same range.
  // Reprocessing it must not collapse the shared panel or reset its actions.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fireEvent.pointerUp(paragraph);
    fireEvent(document, new Event("selectionchange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  } finally {
    vi.useRealTimers();
  }
  expect(screen.getByRole("complementary", {name: "专题选文"})).toBe(panel);
  expect(openSelection).not.toHaveBeenCalled();
  fireEvent.click(within(panel).getByRole("button", {name: "问 AI"}));
  expect(openSelection).not.toHaveBeenCalled();
  fireEvent.click(within(panel).getByRole("button", {name: "通俗解释"}));
  fireEvent.click(within(panel).getByRole("button", {name: "发送给小马"}));
  expect(openSelection).toHaveBeenCalledWith({id: expect.any(String), kind: "public_selection", label: "专题选文",
    dailyReportId: `page:topics-sample@${version}`, anchor: "pub-sel:v1?ptr=%2Fblocks%2F1&s=1&e=2"}, "😀", "请用通俗的话解释选中这段话的意思。");
  expect(fetcher.mock.calls.every(([url]) => !url.includes("/api/") || url.startsWith("/api/feedback/v1/topic-comments?"))).toBe(true);
  expect(screen.queryByRole("button", {name: "选文反馈"})).toBeNull();
  expect(document.querySelector(".page-feedback-tools")).toBeNull();
  expect(screen.queryByRole("complementary", {name: "专题选文"})).toBeNull();
});


it("keeps the marked reader as the sole owner and does not fetch page snapshots", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  const fetcher=vi.fn(); vi.stubGlobal("fetch", fetcher);
  const selected=vi.fn(), text="已标记的原有报告正文";
  render(<MemoryRouter initialEntries={["/topics/sample"]}><main id="main-content">
    <PublicContentSelection source={{kind:"topic",id:"sample",version:"a".repeat(64)}} blocks={new Map([["/body",text]])} onSelectionChange={selected}>
      <p data-report-pointer="/body">{text}</p>
    </PublicContentSelection>
  </main><PageContentFeedback/></MemoryRouter>);
  const paragraph=screen.getByText(text), range=document.createRange();
  range.selectNodeContents(paragraph);window.getSelection()?.addRange(range);fireEvent.pointerUp(paragraph);
  expect(await screen.findAllByRole("complementary",{name:"专题选文"})).toHaveLength(1);
  expect(selected).toHaveBeenLastCalledWith(expect.objectContaining({highlightText:text}));
  expect(fetcher).not.toHaveBeenCalled();
});

it("does not offer feedback or request archives on image hover or focus", () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
  render(<MemoryRouter initialEntries={["/topics/sample"]}><main id="main-content"><h1>图示</h1>
    <svg role="img" aria-label="示意图"><rect width="100" height="100"/></svg>
  </main><PageContentFeedback/></MemoryRouter>);
  const image=screen.getByRole("img",{name:"示意图"});fireEvent.pointerOver(image);fireEvent.focus(image);
  expect(screen.queryByRole("button",{name:"反馈此图"})).toBeNull();
  expect(screen.queryByRole("button",{name:"展开选文面板"})).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});
