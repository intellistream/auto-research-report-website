// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import actualIndex from "../../../public/group-research/index.json";
import { useGroupData } from "./data";
import { useGroupIndex } from "./group-manifest";
import type { GroupIndex } from "./types";
import GroupMods from "../../pages/GroupMods";

const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>("node:crypto");
const index = actualIndex as unknown as GroupIndex;
const snapshot = index.snapshots.find(row => row.snapshotId === index.currentSnapshotId)!;
const frozen = import.meta.glob<string>("../../../public/group-research/versions/*/bundle.json", { eager: true, query: "?raw", import: "default" });
// Frozen assets use LF in Git, including when the checkout converts them to CRLF.
const bundleText = Object.entries(frozen).find(([path]) => path.endsWith(snapshot.bundlePath!))![1].replace(/\r\n/g, "\n");

let now = Date.now();
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe.each(["/", "/auto-research-report-website/"])("group JSON fetch caching under %s", base => {
  let fetcher: ReturnType<typeof vi.fn>;
  const indexUrl = base + "group-research/index.json";
  const bundleUrl = base + "group-research/" + snapshot.bundlePath;
  beforeEach(() => {
    vi.setSystemTime(now += 3_600_000);
    vi.stubEnv("BASE_URL", base);
    vi.stubGlobal("crypto", webcrypto);
    fetcher = vi.fn().mockImplementation(async (url: string) => {
      if (url === indexUrl) return new Response(JSON.stringify(index), { status: 200 });
      if (url === bundleUrl) return new Response(bundleText, { status: 200 });
      throw new Error("Unexpected static URL: " + url);
    });
    vi.stubGlobal("fetch", fetcher);
  });

  it("shares concurrent revalidation and keeps another reader alive on unmount", async () => {
    let resolve!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
    const first = renderHook(() => useGroupIndex());
    const second = renderHook(() => useGroupIndex());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(fetcher).toHaveBeenCalledWith(indexUrl, expect.objectContaining({ credentials: "omit", cache: "no-cache" }));
    first.unmount();
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(false);
    resolve(Response.json(index));
    await waitFor(() => expect(second.result.current.data).toEqual(index));
  });

  it("publishes reader identity only after the requested bundle has passed verification", async () => {
    let resolveIndex!: (response: Response) => void;
    let resolveBundle!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveIndex = resolve; }));
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveBundle = resolve; }));
    const requested = snapshot.aliases?.[0] || snapshot.snapshotId;
    const view = render(createElement(MemoryRouter, { initialEntries: ["/group-mods?snapshot=" + requested] }, createElement(GroupMods)));
    expect(view.container.querySelector("[data-public-reader-version]")).toBeNull();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    resolveIndex(new Response(JSON.stringify(index), { status: 200 }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(view.container.querySelector("[data-public-reader-version]")).toBeNull();
    resolveBundle(new Response(bundleText, { status: 200 }));
    await waitFor(() => expect(view.container.querySelector("[data-public-reader-version]")?.getAttribute("data-public-reader-version")).toBe(requested));
    const reader = view.container.querySelector("[data-public-reader-version]")!;
    expect(reader.getAttribute("data-public-reader-kind")).toBe("group");
    expect(reader.getAttribute("data-public-reader-id")).toBe("/group-mods");
  });

  it.each(["index-unavailable", "bundle-unavailable", "bundle-corrupt", "snapshot-missing", "snapshot-withdrawn"])("does not publish a reader version for %s", async failure => {
    const historical = index.snapshots.find(row => row.snapshotId !== snapshot.snapshotId)!;
    const responseIndex = failure === "snapshot-withdrawn" ? {...index, snapshots: index.snapshots.map(row => row.snapshotId === historical.snapshotId ? {...row, withdrawn: true} : row)} : index;
    fetcher.mockImplementation(async (url: string) => {
      if (url === indexUrl) return new Response(JSON.stringify(responseIndex), { status: failure === "index-unavailable" ? 503 : 200 });
      if (url === bundleUrl) return new Response(failure === "bundle-corrupt" ? bundleText + " " : bundleText, { status: failure === "bundle-unavailable" ? 404 : 200 });
      throw new Error("Unexpected static URL: " + url);
    });
    const requested = failure === "snapshot-missing" ? "f".repeat(64) : failure === "snapshot-withdrawn" ? historical.snapshotId : snapshot.snapshotId;
    const view = render(createElement(MemoryRouter, { initialEntries: ["/group-mods?snapshot=" + requested] }, createElement(GroupMods)));
    await screen.findByRole("alert");
    expect(screen.getByRole("heading", { name: "组内 MOD" })).toBeTruthy();
    expect(view.container.querySelector("[data-public-reader-version]")).toBeNull();
    expect(view.container.querySelector("[data-public-reader-kind]")).toBeNull();
  });

  it("reuses only verified bytes and checks for withdrawal before reuse", async () => {
    const first = renderHook(() => useGroupData(null));
    await waitFor(() => expect(first.result.current.bundle?.payloadSha256).toBe(index.currentSnapshotId));
    first.unmount();
    const again = renderHook(() => useGroupData(snapshot.aliases?.[0] ?? snapshot.snapshotId));
    await waitFor(() => expect(again.result.current.bundle?.payloadSha256).toBe(index.currentSnapshotId));
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([indexUrl, bundleUrl, indexUrl]);
    again.unmount();

    const next = index.snapshots.find(s => !s.withdrawn && s.snapshotId !== snapshot.snapshotId)!;
    fetcher.mockResolvedValueOnce(Response.json({
      ...index, currentSnapshotId: next.snapshotId,
      snapshots: index.snapshots.map(s => s === snapshot ? { ...s, withdrawn: true, bundlePath: null } : s),
    }));
    const revoked = renderHook(() => useGroupData(snapshot.snapshotId));
    await waitFor(() => expect(revoked.result.current.error).toBeTruthy());
    expect(revoked.result.current.bundle).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("ignores completion of cryptographic verification after changing snapshots", async () => {
    const other = index.snapshots.find(s => !s.withdrawn && s.snapshotId !== snapshot.snapshotId)!;
    const prior = Object.entries(frozen).find(([path]) => path.endsWith(other.bundlePath!))![1].replace(/\r\n/g, "\n");
    fetcher.mockImplementation(async (url: string) => url === indexUrl ? Response.json(index)
      : new Response(url === bundleUrl ? bundleText : prior));
    let release!: () => void;
    const digest = vi.fn(webcrypto.subtle.digest.bind(webcrypto.subtle));
    digest.mockImplementationOnce(async (...params) => {
      await new Promise<void>(resolve => { release = resolve; });
      return webcrypto.subtle.digest(...params);
    });
    vi.stubGlobal("crypto", { subtle: { digest } });
    const view = renderHook(id => useGroupData(id), { initialProps: snapshot.snapshotId });
    await waitFor(() => expect(digest).toHaveBeenCalledTimes(1));
    view.rerender(other.snapshotId);
    await waitFor(() => expect(view.result.current.bundle?.payloadSha256).toBe(other.snapshotId));
    await act(async () => { release(); await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(4)); });
    expect(view.result.current.bundle?.payloadSha256).toBe(other.snapshotId);
    expect(view.result.current.error).toBeUndefined();
  });
});
