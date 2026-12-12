// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";
import { createInitialAgentWorkspaceState } from "./workbench-agent-state";

it("clears open files, private anchors and upload targets and fences late session creation on revocation", async () => {
  const state = createInitialAgentWorkspaceState();
  const controller = new AbortController();
  let resolve!: (id: string) => void;
  const created = new Promise<string>(done => { resolve = done; });
  const options = {
    current: { current: state }, cleared: { current: false }, writeLock: { current: false },
    available: true, canWrite: () => true, contextCurrent: () => !controller.signal.aborted,
    localFiles: { clearCompletedTransfers: vi.fn(), transfers: [] },
    ensureSession: () => created, perform: (work: (signal: AbortSignal) => Promise<void>) => work(controller.signal),
  } as unknown as Parameters<typeof useWorkbenchFileDialogs>[0];
  const { result } = renderHook(() => useWorkbenchFileDialogs(options));
  let opening!: Promise<void>;
  act(() => { opening = result.current.openFiles("session"); });
  act(() => {
    result.current.setSourcesOpen(true);
    result.current.setFileReader({ fileId: "private", context: { sessionId: "s1" } });
    result.current.setFilesMode("manage");
  });
  expect(result.current.readingFile).toBe(true);
  act(() => result.current.resetDialogs());
  expect(result.current.fileReader).toBeUndefined();
  state.activeProjectId = "p1";
  state.projects = [{ id: "p1" } as typeof state.projects[number]];
  state.projectsLoading = false;
  await act(async () => { await result.current.openFileUpload("study"); });
  expect(result.current.fileUpload?.target).toEqual({ studyId: "p1" });
  act(() => { controller.abort(); result.current.resetDialogs(); });
  await act(async () => { resolve("late"); await opening; });
  expect(result.current).toMatchObject({ sourcesOpen: false, fileListOpened: false, readingFile: false,
    filesMode: null, fileUpload: undefined, fileReader: undefined });
});
