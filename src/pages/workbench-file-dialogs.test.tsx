// @vitest-environment jsdom
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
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
    localFiles: { resetTransfers: vi.fn(), clearCompletedTransfers: vi.fn(), transfers: [] },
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
  expect(options.localFiles.resetTransfers).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({ sourcesOpen: false, fileListOpened: false, readingFile: false,
    filesMode: null, fileUpload: undefined, fileReader: undefined });
});

it("returns from a direct project upload to the project file list instead of a blank dialog", async () => {
  const state = createInitialAgentWorkspaceState();
  state.activeProjectId = "p1";
  state.projects = [{ id: "p1", name: "P" } as typeof state.projects[number]];
  state.projectsLoading = false;
  const options = {
    current: { current: state }, cleared: { current: false }, writeLock: { current: false },
    available: true, canWrite: () => true, contextCurrent: () => true,
    localFiles: { resetTransfers: vi.fn(), clearCompletedTransfers: vi.fn(), transfers: [] },
    ensureSession: vi.fn(), perform: (work: (signal: AbortSignal) => Promise<void>) => work(new AbortController().signal),
  } as unknown as Parameters<typeof useWorkbenchFileDialogs>[0];
  const { result } = renderHook(() => useWorkbenchFileDialogs(options));
  await act(async () => { await result.current.openFileUpload("study", "study"); });
  expect(result.current.fileUpload?.target).toEqual({ studyId: "p1" });
  act(() => result.current.returnFromUpload());
  expect(result.current).toMatchObject({ filesMode: "study", fileListOpened: true, fileUpload: undefined });
});

it("keeps the content-dedup flag on completed upload transfers", async () => {
  const record = { fileId: "shared", filename: "shared.txt", state: "processing", phase: "queued", parseVersion: null,
    bindings: [{ bindingId: "b", scope: "study", studyId: "p2" }], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] } };
  const api = { quota: vi.fn().mockResolvedValue({ limits: { singleFileBytes: { txt: 100 } } }),
    upload: vi.fn().mockResolvedValue({ file: record, reused: true }), composerFiles: vi.fn() } as unknown as WorkbenchLocalFilesApi;
  const { result } = renderHook(() => useScopedLocalFiles(api, "p2", null, "u", true, () => true, () => true));
  await act(async () => result.current.upload([new File(["x"], "shared.txt")], { studyId: "p2" }, "b", () => true));
  expect(result.current.transfers[0]).toMatchObject({ state: "uploaded", reused: true, record });
});

it.each(["project", "session", "authz", "read-only"] as const)("rejects retained upload callbacks across a %s boundary", async boundary => {
  const upload = vi.fn<WorkbenchLocalFilesApi["upload"]>().mockRejectedValue(new Error("offline"));
  const api = { upload, list: vi.fn().mockResolvedValue({ files: [] }), quota: vi.fn().mockResolvedValue({}) } as unknown as WorkbenchLocalFilesApi;
  const initialProps = { project: "p1", session: "s1", authz: "1", writable: true };
  const { result, rerender, unmount } = renderHook(({ project, session, authz, writable }) =>
    useScopedLocalFiles(api, project, session, authz, true, () => writable, () => true), { initialProps });
  const file = new File(["test"], "private.txt");
  await act(async () => result.current.upload([file], { sessionId: "s1" }, "batch", () => true));
  const first = result.current.transfers[0];
  expect(first.state).toBe("failed");
  await act(async () => { await result.current.retryTransfer(first); });
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[1][2]).toBe(first.key);
  const retained = result.current;
  rerender({ ...initialProps, [boundary === "read-only" ? "writable" : boundary]: boundary === "read-only" ? false : "changed" });
  expect(result.current.transfers).toEqual([]);
  rerender(initialProps);
  await act(async () => {
    await retained.retryTransfer(retained.transfers[0]);
    await result.current.retryTransfer(retained.transfers[0]);
    await retained.upload([file], { sessionId: "s1" }, "batch", () => true);
    await result.current.upload([file], { studyId: "p2" }, "batch", () => true);
  });
  expect(result.current.transfers).toEqual([]);
  expect(upload).toHaveBeenCalledTimes(2);
  unmount();
});

it("reuses the authorized session page and ignores late catalog requests after focus and navigation", async () => {
  const pending: ((rows: import("./workbench-local-files-types").ComposerFile[]) => void)[] = [];
  const composerFiles = vi.fn<WorkbenchLocalFilesApi["composerFiles"]>().mockImplementation(() =>
    new Promise(resolve => { pending.push(resolve); }));
  const api = { composerFiles, quota: vi.fn(), list: vi.fn() } as unknown as WorkbenchLocalFilesApi;
  const item = { fileId: "file", filename: "loading", state: "processing" as const, phase: "queued" as const,
    parseVersion: null, error: null, coverage: { totalPages: 0, usableCount: 0 } };
  const files = [item];
  const initialProps = { session: "s1", epoch: "1", files: files as typeof files | null };
  const { result, rerender, unmount } = renderHook(({ session, epoch, files }) =>
    useScopedLocalFiles(api, "p", session, epoch, true, () => true, () => true, files), { initialProps });
  try {
    expect(result.current.files).toEqual(files);
    expect(composerFiles).not.toHaveBeenCalled();
    act(() => { for (let i = 0; i < 10; i++) window.dispatchEvent(new Event("focus")); });
    expect(composerFiles).toHaveBeenCalledOnce();
    act(() => result.current.refresh());
    expect(composerFiles.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => pending[1]([{ ...item, state: "ready", phase: "complete", parseVersion: "v1" }]));
    await act(async () => pending[0](files));
    expect(result.current.files[0].parseVersion).toBe("v1");
    const previous = result.current;
    act(() => previous.refresh());
    rerender({ ...initialProps, epoch: "2", files: null });
    expect(result.current.files).toEqual([]);
    expect(composerFiles.mock.calls[2][1]?.aborted).toBe(true);
    rerender({ ...initialProps, epoch: "2", session: "s2", files: [] });
    await act(async () => { previous.refresh(); pending[2](files); });
    expect(result.current.files).toEqual([]);
    expect(composerFiles).toHaveBeenCalledTimes(3);
    expect(api.list).not.toHaveBeenCalled();
    expect(api.quota).not.toHaveBeenCalled();
  } finally { unmount(); }
});

it("pauses processing polls in a hidden tab and cancels the next read at unmount", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const composerFiles = vi.fn<WorkbenchLocalFilesApi["composerFiles"]>().mockImplementation(() => new Promise(() => {}));
  const api = { composerFiles } as unknown as WorkbenchLocalFilesApi;
  const files = [{ fileId: "f1", filename: "pdf", state: "processing" as const, phase: "parsing" as const,
    parseVersion: null, error: null, coverage: { totalPages: 0 } }];
  const { unmount } = renderHook(() => useScopedLocalFiles(api, null, "s1", "e", true, () => true, () => true, files));
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(composerFiles).not.toHaveBeenCalled();
    visibility.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(composerFiles).toHaveBeenCalledOnce();
  } finally {
    unmount(); visibility.mockRestore(); vi.useRealTimers();
  }
  expect(composerFiles.mock.calls[0][1]?.aborted).toBe(true);
});

it("keeps a batch across dialog close, allows individual cancellation and reconciles a lost receipt", async () => {
  let release!: (value: unknown) => void;
  const quota = { limits: { singleFileBytes: { txt: 30 } } };
  const received = { fileId: "done" };
  const api = { quota: vi.fn().mockResolvedValue(quota).mockReturnValueOnce(new Promise(resolve => { release = resolve; })),
    upload: vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValue({file: received}),
    receipt: vi.fn().mockResolvedValue(received) };
  let open = true;
  const { result } = renderHook(() => useScopedLocalFiles(api as unknown as WorkbenchLocalFilesApi, "p", null, "u", true, () => true, () => true));
  let batch!: Promise<void>;
  act(() => { batch = result.current.upload(["a","b","c"].map(x => new File([x], x + ".txt")), {studyId:"p"}, "b", () => open); });
  expect(result.current.transfers.map(row => row.state)).toEqual(["checking","waiting","waiting"]);
  open = false;
  act(() => result.current.dismissTransfer(result.current.transfers[1].id));
  await act(async () => { release(quota); await batch; });
  expect(api.upload.mock.calls.map(([file]) => file.name)).toEqual(["a.txt","c.txt"]);
  const failed = result.current.transfers[0];
  await act(async () => { await Promise.all([result.current.retryTransfer(failed), result.current.retryTransfer(failed)]); });
  expect(api.receipt).toHaveBeenCalledOnce();
  expect(api.receipt.mock.calls[0][1]).toBe(failed.key);
  expect(api.upload).toHaveBeenCalledTimes(2);
  expect(result.current.transfers.map(row => row.state)).toEqual(["uploaded","uploaded"]);
});
