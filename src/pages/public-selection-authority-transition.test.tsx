// @vitest-environment jsdom
import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import * as sessionModule from "./WorkbenchSession";
import { WorkbenchApi } from "./workbench-api";
import PublicContentSelection from "./PublicContentSelection";
import { AgentSelectionProvider } from "./AgentSelectionContext";
import { encodePublicAnchor, resolvePublicSelection, sourceIdentity } from "./public-content-source";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("preserves immediate expansion after verification and resets it when the pinned version changes", async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  vi.spyOn(sessionModule, "useWorkbenchSession").mockReturnValue({
    api: new WorkbenchApi(), session: {member: {user_id:"reader",role:"researcher"}},
  } as sessionModule.WorkbenchSessionState);
  const pending = { kind: "page" as const, id: "pending", version: "0".repeat(64) };
  const first = { kind: "page" as const, id: "topics-sample", version: "a".repeat(64) };
  const next = { ...first, version: "b".repeat(64) };
  const empty = new Map<string, string>(), blocks = new Map([["/blocks/0", "甲😀乙"]]);
  const target = (source: typeof first) => ({ dailyReportId: sourceIdentity(source), anchor: encodePublicAnchor("/blocks/0", 1, 2) });
  const initialSelection = resolvePublicSelection(first, blocks, target(first));
  const nextSelection = resolvePublicSelection(next, blocks, target(next));
  const openSelection = vi.fn().mockReturnValue(true);
  const root = document.createElement("main");
  root.textContent = "甲😀乙";
  document.body.append(root);
  const range = document.createRange();
  range.selectNodeContents(root);

  function FirstInteraction({ ready, updated, immediate }: { ready: boolean; updated: boolean; immediate: boolean }) {
    // Lock the timing to the first committed trigger, before passive effects run.
    // A delayed authority reset must not erase an interaction with that new snapshot.
    useLayoutEffect(() => {
      if (ready && immediate) (screen.getByRole("button", { name: "问 AI" }) as HTMLButtonElement).click();
    }, [ready, immediate]);
    return <PublicContentSelection source={ready ? updated ? next : first : pending} blocks={ready ? blocks : empty}
      external={{ container: root, selection: ready ? updated ? nextSelection : initialSelection : null,
        message: "", onDismiss: vi.fn(), onMessage: vi.fn(), range }}>{null}</PublicContentSelection>;
  }
  const app = (ready: boolean, updated = false, immediate = true) => <MemoryRouter>
    <AgentSelectionProvider value={{ openSelection }}><FirstInteraction ready={ready} updated={updated} immediate={immediate} /></AgentSelectionProvider>
  </MemoryRouter>;

  try {
    // Load the real editor through its first public selection. Exercise the
    // synchronous interaction on the next verified selection in the same tab.
    const view = render(app(true, false, false));
    fireEvent.click(await screen.findByRole("button", { name: "问 AI" }));
    expect(screen.getByRole("textbox", { name: "向小马 AI 提问" })).toBeTruthy();
    await act(async () => { view.rerender(app(false)); });
    expect(screen.queryByRole("textbox", { name: "向小马 AI 提问" })).toBeNull();
    await act(async () => { view.rerender(app(true)); });
    expect(screen.getByRole("button", { name: "问 AI" }).getAttribute("aria-pressed")).toBe("true");
    const panel = screen.getByRole("complementary", { name: "专题选文" });
    expect((within(panel).getByRole("button", { name: "放入AI助手" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(panel).getByRole("textbox", { name: "向小马 AI 提问" }).closest("form")?.textContent).toContain("😀");

    await act(async () => { view.rerender(app(true, true)); });
    expect(screen.getByRole("button", { name: "问 AI" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("textbox", { name: "向小马 AI 提问" })).toBeNull();
    expect(openSelection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "问 AI" }));
    fireEvent.click(screen.getByRole("button", { name: "放入AI助手" }));
    expect(openSelection).toHaveBeenCalledWith(expect.objectContaining(target(next)), "😀", undefined);
  } finally {
    root.remove();
  }
});
