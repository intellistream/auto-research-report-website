// @vitest-environment jsdom
import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchAgentComposer from "./WorkbenchAgentComposer";
import { DEFAULT_PROJECT_SETTINGS, SKILL_LABELS, type AgentWorkspaceState } from "./workbench-agent-state";

const question = "【界面体验测试】请用两句话解释 Prefill 和 Decode 的区别，并说明 KV_CACHE_BLOCK_SIZE 的影响。";

function Harness({ initial }: { initial: AgentWorkspaceState["composer"] }) {
  const [composer, setComposer] = useState(initial), textareaRef = useRef<HTMLTextAreaElement | null>(null);
  return <WorkbenchAgentComposer composer={composer} textareaRef={textareaRef} reports={[]} sections={[]} settings={DEFAULT_PROJECT_SETTINGS} streaming={false}
    onChange={patch => setComposer(current => ({ ...current, ...patch }))}
    onSelectSkill={skill => setComposer(current => ({ ...current, selectedSkill: skill }))}
    onAddReference={() => undefined} onSend={vi.fn()} onCancelTurn={vi.fn()} />;
}

afterEach(cleanup);

// jsdom has no layout engine, so the width regression from #175 is measured in a
// real browser instead; these cases pin the editing and draft behaviour that the
// chip row must not disturb.
describe("composer with a selected skill", () => {
  it("keeps the chip in its own row above the textarea", () => {
    render(<Harness initial={{ text: question, selectedSkill: "research_query", references: [] }} />);
    const bar = document.querySelector(".wb-agent-reference-bar") as HTMLElement;
    const textarea = screen.getByRole("textbox", { name: "消息" });
    expect(bar.textContent).toContain(`@${SKILL_LABELS.research_query}`);
    expect(bar.contains(textarea)).toBe(false);
    expect(bar.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("removes the chip without discarding the draft", () => {
    render(<Harness initial={{ text: question, selectedSkill: "research_query", references: [] }} />);
    const textarea = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "移除技能" }));
    expect(screen.queryByRole("button", { name: "移除技能" })).toBeNull();
    expect(textarea.value).toBe(question);
    expect(document.querySelector(".wb-agent-reference-bar")?.childElementCount).toBe(0);
  });
});
