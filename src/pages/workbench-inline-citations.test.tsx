// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import WorkbenchAgentMessage from "./WorkbenchAgentMessage";
import { normalizeAgentSessionDetail } from "./workbench-agent-api";
import { parseAgentSSEFrame } from "./workbench-agent-stream";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState } from "./workbench-agent-state";
import type { AgentCitation, AgentMessage, AgentSSEEvent } from "./workbench-agent-contracts";

const citation = (source = "S156", fileId = "file-a"): AgentCitation => ({ citationSourceId: source, resourceId: fileId + ":p2", fileId, parseVersion: "v1", locationId: "p2", title: "Exact original" });
const message = (body: string, citations = [citation()]): AgentMessage => ({ messageId: "m1", turnId: "t1", sessionId: "s1", role: "assistant", answerFormat: "markdown-citations-v1", body, citations, sourceRefs: [], createdAt: "2026-12-23T10:00:00Z" });
function show(value: AgentMessage, streaming = false) {
  const onOpenLocalFile = vi.fn(), onOpenReport = vi.fn();
  return { ...render(<MemoryRouter><WorkbenchAgentMessage message={value} streaming={streaming} onOpenLocalFile={onOpenLocalFile} onOpenReport={onOpenReport}/></MemoryRouter>), onOpenLocalFile, onOpenReport };
}
afterEach(cleanup);
it("replaces in place, orders by first appearance, reuses numbers and clicks every occurrence", () => {
  const value = message("First {{cite:S9}}{{cite:S156}}, middle {{cite:missing}}, again {{cite:S9}}. [S156]", [citation(), citation("S9", "file-b")]);
  const ui = show(value);
  const buttons = screen.getAllByRole("button");
  expect(buttons.map(n => n.textContent)).toEqual(["〔1〕", "〔2〕", "〔1〕"]);
  expect(document.querySelector("p")?.textContent).toBe("First 〔1〕〔2〕, middle 引用不可用, again 〔1〕. [S156]");
  for (const button of buttons) fireEvent.click(button);
  expect(ui.onOpenLocalFile.mock.calls.map(([x]) => x.fileId)).toEqual(["file-b", "file-a", "file-b"]);
});
it.each(["ordinary text\nnext line", "# Heading\n\n| A | B |\n|---|---|\n| a | b |", "{\"paragraphs\":[{\"text\":\"literal JSON\",\"sources\":[\"S156\"]}]}"])("delivers uncited content without inventing links: %s", body => {
  show(message(body)); expect(document.querySelector("article")?.textContent).toContain(body.startsWith("#") ? "Heading" : body.split("\n")[0]);
  expect(screen.queryByRole("button")).toBeNull();
});
it.each([
  "`{{cite:S156}}`", "`` {{cite:S156}} ``", "```json\n{\"paragraphs\":[{\"text\":\"{{cite:S156}}\",\"sources\":[\"S156\"]}]}\n```",
  "~~~text\n{{cite:S156}}\n~~~", "    {{cite:S156}}", "- item\n\n  ```md\n  {{cite:S156}}\n  ```", "> ```md\n> {{cite:S156}}\n> ```",
  "$x_{{cite:S156}}$", "$$x + {{cite:S156}}$$", "\\(x+{{cite:S156}}\\)", "\\[x+{{cite:S156}}\\]",
  "[{{cite:S156}}](https://example.org/)", "[{{cite:S156}}][ref]\n\n[ref]: https://example.org/", "![{{cite:S156}}](https://example.org/a.png)",
  "\\{{cite:S156}}", "&#123;&#123;cite:S156}}",
])("protects code, math, links and escaped/entity text: %s", body => {
  show(message(body));expect(document.querySelector(".wb-agent-citation-chip")).toBeNull();
  expect(document.querySelector("article")?.textContent).toContain("{{cite:S156}}");
});
it("does not let dollar signs in code hide a later prose citation", () => {
  show(message("`price $` then {{cite:S156}}"));expect(screen.getByRole("button", { name: "来源 1" })).toBeTruthy();
});
it("handles raw offsets across entities, escapes, emphasis, tables and astral characters", () => {
  show(message("# Hi {{cite:S156}}\n\n&#123;&#123;cite:S156}} 😀 &amp; **bold {{cite:S156}}**\n\n| A | B |\n|---|---|\n| *x* | {{cite:S156}} |"));
  expect(screen.getAllByRole("button", { name: "来源 1" })).toHaveLength(3); expect(screen.getByRole("table")).toBeTruthy();
});
it("keeps Markdown URL and HTML safety", () => {
  show(message('<img src=x onerror=alert(1)> <script>bad()</script> [bad](javascript:bad) {{cite:S156}}', [ { citationSourceId: "S156", url: "javascript:bad" } ]));
  expect(document.querySelector("img, script, iframe, [onerror], a, button")).toBeNull();expect(screen.getByText("引用不可用")).toBeTruthy();
});
it.each([{}, { sourceDeleted: true }, { parseVersion: undefined }])("shows unusable bindings without links: %s", patch => {
  const c = Object.keys(patch).length ? { ...citation(), ...patch } : { citationSourceId: "S156", resourceId: "no-readable-target" };
  show(message("Keep {{cite:S156}} body", [c]));expect(screen.getByText("引用不可用")).toBeTruthy();expect(screen.queryByRole("button")).toBeNull();
});
it("hides private body and citations after revocation", () => {
  show({ ...message("PRIVATE {{cite:S156}}"), sourceRedacted: true });expect(document.body.textContent).not.toContain("PRIVATE");expect(screen.queryByRole("button")).toBeNull();
});
it("never shows a partial token across any split", () => {
  const token = "{{cite:S156}}", ui = show(message("Prefix "), true);
  for (let i = 1; i < token.length; i++) {
    ui.rerender(<MemoryRouter><WorkbenchAgentMessage message={message("Prefix " + token.slice(0, i))} streaming/></MemoryRouter>);
    expect(document.querySelector("article")?.textContent).toBe("Prefix ");
  }
  ui.rerender(<MemoryRouter><WorkbenchAgentMessage message={message("Prefix " + token)} onOpenLocalFile={ui.onOpenLocalFile}/></MemoryRouter>);
  expect(screen.getByRole("button", { name: "来源 1" })).toBeTruthy();
});
it("binds refresh and another answer's identical source ID to their own original", () => {
  const detail = (row: AgentMessage) => normalizeAgentSessionDetail({ sessionId: "s1", studyId: null, title: "History", memoryMode: "confirm_first", messages: [row] });
  const first = detail(message("Original {{cite:S156}}")), next = detail(message("New {{cite:S156}}", [citation("S156", "new-file")]));
  const ui = show(first.messages[0]);fireEvent.click(screen.getByRole("button"));expect(ui.onOpenLocalFile).toHaveBeenLastCalledWith(expect.objectContaining({ fileId: "file-a" }));
  ui.rerender(<MemoryRouter><WorkbenchAgentMessage message={next.messages[0]} onOpenLocalFile={ui.onOpenLocalFile}/></MemoryRouter>);fireEvent.click(screen.getByRole("button"));expect(ui.onOpenLocalFile).toHaveBeenLastCalledWith(expect.objectContaining({ fileId: "new-file" }));
  ui.rerender(<MemoryRouter><WorkbenchAgentMessage message={first.messages[0]} onOpenLocalFile={ui.onOpenLocalFile}/></MemoryRouter>);fireEvent.click(screen.getByRole("button"));expect(ui.onOpenLocalFile).toHaveBeenLastCalledWith(expect.objectContaining({ fileId: "file-a" }));
});
it("roundtrips streaming bindings and format through SSE/reducer completion", () => {
  let state = createInitialAgentWorkspaceState();
  state = agentWorkspaceReducer(state, {type:"SELECT_SESSION", sessionId:"s1", projectId:null});
  state = agentWorkspaceReducer(state, {type:"SESSION_DETAIL", detail:{sessionId:"s1", studyId:null, title:"Test", memoryMode:"confirm_first",messages:[]}});
  state = agentWorkspaceReducer(state, {type:"TURN_START", turn:{turnId:"t1", sessionId:"s1",state:"running"},userMessage:{...message("question"), messageId:"u1", answerFormat:undefined, role:"user"}});
  const values: [string, unknown][] = [["citation.attached", {...citation(),paragraphIndex:0,messageId:"m1",citationId:"c1"}], ["message.delta", {messageId:"m1",paragraphIndex:0,text:"answer {{cite:S156}}",answerFormat:"markdown-citations-v1"}], ["turn.completed", {status:"completed", settlementState:"settled"}]];
  values.forEach(([kind,payload], i) => {
    const frame = `id: t1:${i+1}\nevent: ${kind}\ndata: ${JSON.stringify({v:1,turnId:"t1",seq:i+1,at:"2026-12-23T10:00:00Z",payload})}\n\n`;
    state = agentWorkspaceReducer(state, {type:"SSE_EVENT",event:parseAgentSSEFrame(frame,"t1") as AgentSSEEvent});
  });
  const saved=state.sessionDetail!.messages.at(-1)!;
  expect(saved.answerFormat).toBe("markdown-citations-v1");expect(saved.body).toBe("answer {{cite:S156}}");
  show(saved);expect(screen.getByRole("button", {name:"来源 1"})).toBeTruthy();
});

it.each(["$x_a_b + {{cite:S156}}$", "$$x_a_b | \n {{cite:S156}}$$", "\\(x_a_b + {{cite:S156}}\\)", "\\[x_a_b + {{cite:S156}}\\]"])("preserves exact formula characters without Markdown emphasis: %s", formula => {
  show(message("Before " + formula + " after"));
  expect(document.querySelector("article")?.textContent).toBe("Before " + formula + " after");
  expect(document.querySelector("em, .wb-agent-citation-chip")).toBeNull();
});
it("keeps a malformed four-column table as supplied", () => {
  const raw="**Heading**\n\n| A | B | C | D |\n|---|---|---|\n| a | 36 K | c | d |";
  show(message(raw));expect(screen.getByText("Heading")).toBeTruthy();expect(screen.queryByRole("table")).toBeNull();expect(document.body.textContent).toContain("|---|---|---|");
});
it("opens an authorized external source at its provided URL", () => {
  show(message("Public {{cite:S7}} and {{cite:S7}}", [{citationSourceId:"S7",url:"https://example.org/paper#section"}]));
  const links=screen.getAllByRole("link",{name:"来源 1"});expect(links).toHaveLength(2);for(const link of links)expect(link.getAttribute("href")).toBe("https://example.org/paper#section");
});
it("opens an authorized report section from each occurrence", () => {
  const ui=show(message("Report {{cite:S3}}{{cite:S3}}", [{citationSourceId:"S3",reportId:"report-1",sectionId:"methods"}]));
  for(const button of screen.getAllByRole("button",{name:"来源 1"}))fireEvent.click(button);
  expect(ui.onOpenReport.mock.calls).toEqual([["report-1","methods"],["report-1","methods"]]);
});

it.each([["`code ","`"],["$x_a + ","$"],["\\(x_a + ","\\)"]])("keeps citations literal while %s is still opening across stream fragments", (open,close) => {
  const raw = "Before " + open + "{{cite:S156}}";
  const ui=show(message(raw),true);expect(screen.queryByRole("button")).toBeNull();
  ui.rerender(<MemoryRouter><WorkbenchAgentMessage message={message(raw+close+" after {{cite:S156}}")} streaming onOpenLocalFile={ui.onOpenLocalFile}/></MemoryRouter>);
  expect(screen.getAllByRole("button",{name:"来源 1"})).toHaveLength(1);
});

it("preserves plain-text spaces and line breaks around inline citations", () => {
  const raw="  First  \nsecond {{cite:S156}}\n\n\nlast {{cite:S156}}  ";
  show(message(raw));expect(document.querySelector("article")?.textContent).toBe(raw.replaceAll("{{cite:S156}}","〔1〕"));
  expect(screen.getAllByRole("button",{name:"来源 1"})).toHaveLength(2);
});
