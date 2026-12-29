// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import WorkbenchAgentMessage, { AgentCitations } from "./WorkbenchAgentMessage";
import { parseAgentSSEFrame } from "./workbench-agent-stream";
import type { AgentCitation, AgentMessage } from "./workbench-agent-contracts";
import { normalizeAgentSessionDetail } from "./workbench-agent-api";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState } from "./workbench-agent-state";
import type { AgentSSEEvent } from "./workbench-agent-contracts";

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

const scope: NonNullable<AgentCitation["cardEvidence"]> = { readDepth: "sections", evidenceLevel: "A", conditions: { hardware: null, unknownFields: ["hardware"] }, limitations: ["站内解读，不含 PDF", "CUDA only；CANN 未核实"] };
it.each(["A", "B", null])("shows only verified card scope alongside the fixed link after history reload (%s)", level => {
  const saved = { ...message, citations: [{ ...citation, cardEvidence: { ...scope, evidenceLevel: level, target: "INTERNAL_ID", excerpt: "SECRET_BODY" } }] };
  const detail = normalizeAgentSessionDetail({ sessionId: "s", studyId: null, title: "会话", memoryMode: "confirm_first", messages: [saved] });
  const view = render(<MemoryRouter><WorkbenchAgentMessage message={detail.messages[0]} /></MemoryRouter>);
  fireEvent.click(screen.getByText(/阅读范围与条件/));
  expect(document.querySelector("details")?.open).toBe(true);
  expect(screen.getByText(new RegExp(`原来源核读：部分章节；证据等级：${level ?? "未提供"}`))).toBeTruthy();
  expect(screen.getByText("CUDA only；CANN 未核实")).toBeTruthy();
  expect(screen.getByRole("link", { name: "定位原文" }).getAttribute("href")).toBe(fixed);
  expect(document.body.textContent).not.toMatch(/INTERNAL_ID|SECRET_BODY|selected-card:/);
  view.rerender(<MemoryRouter><WorkbenchAgentMessage message={{ ...saved, sourceRedacted: true }} /></MemoryRouter>);
  expect(document.querySelector("details")).toBeNull();
  expect(document.body.textContent).not.toContain("CANN 未核实");
});

it("keeps old citations usable without guessing missing scope and preserves metadata/abstract depth", () => {
  const view = render(<AgentCitations citations={[citation]} />);
  expect(document.querySelector("details")).toBeNull(); expect(screen.getByRole("link").getAttribute("href")).toBe(fixed);
  view.rerender(<AgentCitations citations={[{ ...citation, cardEvidence: { ...scope, readDepth: "abstract", evidenceLevel: null } }]} />);
  expect(screen.getByText("原来源核读：摘要；证据等级：未提供")).toBeTruthy();
  view.rerender(<AgentCitations citations={[{ ...citation, cardEvidence: { ...scope, readDepth: "metadata", evidenceLevel: null } }]} />);
  expect(screen.getByText("原来源核读：仅元数据；证据等级：未提供")).toBeTruthy();
});

it("keeps distinct fixed selections with the same URL inspectable and removes revoked scope", () => {
  const a = { ...citation, cardEvidence: scope }, b = { ...citation, resourceId: "another-fixed-selection", citationSourceId: "S2", title: "另一个页段", cardEvidence: { ...scope, evidenceLevel: "B" } };
  const view = render(<MemoryRouter><WorkbenchAgentMessage message={{ ...message, citations: [a, b] }} /></MemoryRouter>);
  expect(document.querySelectorAll("details")).toHaveLength(2);
  expect(screen.getByText("原来源核读：部分章节；证据等级：B")).toBeTruthy();
  view.rerender(<MemoryRouter><WorkbenchAgentMessage message={{ ...message, citations: [a, b, { ...a, sourceDeleted: true }] }} /></MemoryRouter>);
  expect(document.querySelectorAll("details")).toHaveLength(1);
  expect(screen.queryByText("原来源核读：部分章节；证据等级：A")).toBeNull();
});

it("replays scope idempotently and clears it on a definitive lost-access receipt", () => {
  let state = createInitialAgentWorkspaceState();
  state = agentWorkspaceReducer(state, { type: "SELECT_SESSION", sessionId: "s", projectId: null });
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { sessionId: "s", studyId: null, title: "会话", memoryMode: "confirm_first", messages: [] } });
  state = agentWorkspaceReducer(state, { type: "TURN_START", turn: { turnId: "t", sessionId: "s", state: "running" } });
  const payload = { ...citation, cardEvidence: scope, messageId: "m", citationId: "c" };
  const frame = `id: t:1\nevent: citation.attached\ndata: ${JSON.stringify({ v: 1, turnId: "t", seq: 1, at: message.createdAt, payload })}\n\n`;
  const event = parseAgentSSEFrame(frame, "t") as AgentSSEEvent;
  state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event });
  state = agentWorkspaceReducer(state, { type: "STREAM_STATE", turnId: "t", streamState: "reconnecting" });
  state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event });
  expect(state.activeTurn?.citations).toHaveLength(1);
  expect(state.activeTurn?.citations[0].cardEvidence).toEqual(scope);
  state = agentWorkspaceReducer(state, { type: "TURN_STATUS", turn: { turnId: "t", sessionId: "s", state: "failed", referencesUnavailable: true,
    errorCode: "stream_resume_unavailable", retryable: false, settlementState: "pending", lastEventId: "t:1", eventsUrl: "/api/agent/turns/t/events",
    createdAt: message.createdAt, completedAt: message.createdAt, userMessageId: null, references: [], replayStartSeq: 1, retryInput: null } });
  expect(state.activeTurn?.citations).toEqual([]);
});
