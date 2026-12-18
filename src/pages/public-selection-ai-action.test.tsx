// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSelectionProvider, type AgentSelectionBridge } from "./AgentSelectionContext";
import { MemoryRouter } from "react-router-dom";
import WorkbenchTopicSelection from "./WorkbenchTopicSelection";
import * as sessionModule from "./WorkbenchSession";
import type { PublicSelection } from "./public-content-source";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const selection: PublicSelection = {
  source: { kind: "page", id: "topics-sample", version: "a".repeat(64) },
  target: { dailyReportId: "page:topics-sample@" + "a".repeat(64), anchor: "pub-sel:v1?ptr=%2Fblocks%2F1&s=0&e=2" },
  highlightText: "甲😀", blockPointer: "/blocks/1", start: 0, end: 2,
};
function openCard(openSelection?: AgentSelectionBridge["openSelection"], checking = false) {
  vi.spyOn(sessionModule, "useWorkbenchSession").mockReturnValue({
    session: { member: { user_id: "reader", role: "researcher" } }, checking,
  } as sessionModule.WorkbenchSessionState);
  const onDismiss = vi.fn();
  render(<MemoryRouter><AgentSelectionProvider value={openSelection ? { openSelection } : null}>
    <WorkbenchTopicSelection selection={selection} range={document.createRange()} message=""
      onDismiss={onDismiss} onCopy={vi.fn()} />
  </AgentSelectionProvider></MemoryRouter>);
  if (openSelection) fireEvent.click(screen.getByRole("button", { name: "问 AI" }));
  return onDismiss;
}

it.each(["", "解释一下"])("keeps the selection on refusal and retries with the same quote and question '%s'", question => {
  const openSelection = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const onDismiss = openCard(openSelection);
  const field = screen.getByRole("textbox", { name: "向小马 AI 提问" }) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: question } });
  const action = () => fireEvent.click(screen.getByRole("button", { name: question ? "发送给小马" : "放入AI助手" }));
  expect(openSelection).not.toHaveBeenCalled();
  action();
  expect(onDismiss).not.toHaveBeenCalled();
  expect(screen.getByText(/请先在小马里处理/)).toBeTruthy();
  expect(field.value).toBe(question);
  action();
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(openSelection).toHaveBeenCalledTimes(2);
  for (const [reference, quote, prompt] of openSelection.mock.calls) {
    expect(reference).toEqual({id: expect.any(String), kind: "public_selection", label: "专题选文", ...selection.target});
    expect(quote).toBe(selection.highlightText);
    expect(prompt).toBe(question || undefined);
  }
});

it("hides the action without the assistant provider", () => {
  openCard();
  expect(screen.queryByRole("button", { name: "问 AI" })).toBeNull();
});

it("does not prepare a selection during session verification", () => {
  const openSelection = vi.fn();
  openCard(openSelection, true);
  fireEvent.click(screen.getByRole("button", { name: "放入AI助手" }));
  expect(openSelection).not.toHaveBeenCalled();
});
