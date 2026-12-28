// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import WorkbenchAgentMessage, { AgentCitations } from "./WorkbenchAgentMessage";
import { parseAgentSSEFrame } from "./workbench-agent-stream";
import type { AgentCitation, AgentMessage } from "./workbench-agent-contracts";

const fixed = "https://arxiv.org/html/2608.16157v1#S3.SS3";
const citation: AgentCitation = { resourceId: "selected-card:" + "a".repeat(64), citationSourceId: "S1", title: "FreeToken · 2608.16157v1 · §3.3、§4.1", url: fixed };
const message: AgentMessage = { messageId: "m", sessionId: "s", turnId: "t", role: "assistant", body: "CUDA 图兼容不代表 CANN 支持。{{cite:S1}}", answerFormat: "markdown-citations-v1", sourceRefs: [citation.resourceId!], citations: [citation], createdAt: "2026-12-29T00:00:00Z" };
afterEach(cleanup);

it("keeps the backend fixed-version URL through an actual SSE citation and inline answer link", () => {
  const frame = parseAgentSSEFrame(`id: t:1\nevent: citation.attached\ndata: ${JSON.stringify({ v: 1, turnId: "t", seq: 1, at: message.createdAt, payload: { ...citation, messageId: "m", citationId: "c", paragraphIndex: 0 } })}\n\n`, "t");
  expect(frame).toMatchObject({ event: "citation.attached", payload: { url: fixed, resourceId: citation.resourceId } });
  render(<MemoryRouter><WorkbenchAgentMessage message={message} /></MemoryRouter>);
  const link = screen.getByRole("link", { name: "来源 1" });
  expect(link.getAttribute("href")).toBe(fixed);
  expect(link.getAttribute("title")).toContain("§3.3、§4.1");
  expect(link.getAttribute("rel")).toContain("noopener");
});

it("uses the same original reference link in the source list", () => {
  render(<AgentCitations citations={[citation]} />);
  expect(screen.getByRole("link").getAttribute("href")).toBe(fixed);
});

it("never leaves a clickable citation or body after source redaction", () => {
  render(<MemoryRouter><WorkbenchAgentMessage message={{ ...message, sourceRedacted: true }} /></MemoryRouter>);
  expect(screen.queryByRole("link")).toBeNull();
  expect(document.body.textContent).not.toContain("CUDA 图兼容");
});

it("does not turn a revoked or unsafe card citation into a source link", () => {
  render(<AgentCitations citations={[{ ...citation, sourceDeleted: true }, { ...citation, resourceId: "other", url: "javascript:alert(1)" }]} />);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText("来源已删除")).toBeTruthy();
});
