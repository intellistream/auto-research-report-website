// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useProjectPages } from "./workbench-project-pages";
import { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import { researchArtifactsFixture as fixture } from "./workbench-skill-runs-fixtures";

afterEach(cleanup);

const auth = { getOwnerId: () => "owner", getAuthEpoch: () => 1, getCsrfToken: () => "csrf", onAuthLost: vi.fn() };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function setup(response: (url: URL) => Response | Promise<Response>, selected: string[] = []) {
  const urls: URL[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async path => {
    const url = new URL(String(path), "https://offline.test");
    urls.push(url);
    return response(url);
  });
  const clients = { evidence: new WorkbenchProjectEvidenceApi(auth, { fetchImpl }), judgments: new WorkbenchProjectJudgmentsApi(auth, { fetchImpl }) };
  const onEvidence = vi.fn(), onInvalidated = vi.fn();
  const hook = renderHook((identity: string) => useProjectPages({
    identity: identity.split("/")[0], clients, available: !identity.endsWith("/paused"), projectId: fixture.projectId, selected, onEvidence, onInvalidated,
    request: work => work(new AbortController().signal),
  }), { initialProps: "login-1" });
  return { ...hook, urls, onEvidence, onInvalidated };
}

it("loads independent windows only when asked and binds history to a single ID", async () => {
  const { result, urls, onEvidence } = setup(url => {
    const cursor = url.searchParams.get("cursor");
    if (url.pathname.endsWith("/evidence")) return reply({ items: cursor ? fixture.evidence.slice(1) : fixture.evidence.slice(0,1), nextCursor: cursor ? null : "pins" });
    if (url.pathname.endsWith("/mechanism-matrix")) return reply({ ...fixture.matrix, items: [fixture.matrix!.items[cursor ? 1 : 0]], nextCursor: cursor ? null : "rows" });
    return reply({ items: fixture.judgments, nextCursor: null });
  });
  expect(urls).toHaveLength(0);
  await act(() => result.current.load());
  expect(urls).toHaveLength(2);
  expect(urls.every(url => !url.searchParams.has("cursor") && !url.searchParams.has("includeHistory"))).toBe(true);
  expect(onEvidence).toHaveBeenLastCalledWith(fixture.evidence.slice(0,1), false);
  await act(() => result.current.load("evidence"));
  expect(urls.at(-1)?.searchParams.get("cursor")).toBe("pins");
  expect(onEvidence).toHaveBeenLastCalledWith(fixture.evidence, true);
  await act(() => result.current.load("matrix"));
  expect(result.current.current?.matrix?.items).toHaveLength(1);
  await act(() => result.current.load("matrix"));
  expect(urls.at(-1)?.searchParams.get("cursor")).toBe("rows");
  expect(result.current.current?.matrix?.items).toEqual(fixture.matrix!.items);
  await result.current.history(fixture.judgments[0].id);
  expect(urls.at(-1)?.searchParams.get("judgmentId")).toBe(fixture.judgments[0].id);
  expect(urls.at(-1)?.searchParams.get("includeHistory")).toBe("true");
});

it("retains a selected pin after an edit moves its position outside the loaded window", async () => {
  const outside = fixture.evidence[2];
  const { result, urls } = setup(url => {
    if (url.searchParams.has("evidenceIds")) return reply({ items: [outside], nextCursor: null });
    if (url.pathname.endsWith("/evidence")) return reply({ items: fixture.evidence.slice(0,1), nextCursor: "pins" });
    return reply({ items: [], nextCursor: null });
  }, [outside.id]);
  await act(() => result.current.load());
  expect(result.current.current?.evidence).toContainEqual(outside);
  expect(urls.at(-1)?.searchParams.get("evidenceIds")).toBe(outside.id);
});

it("ignores a successful late response from a different login", async () => {
  let finish!: (response: Response) => void;
  const late = new Promise<Response>(resolve => { finish = resolve; });
  const { result, rerender, onEvidence } = setup(url => url.pathname.endsWith("/evidence") ? late : reply({ items: [], nextCursor: null }));
  let pending!: Promise<void>;
  act(() => { pending = result.current.load(); });
  rerender("login-2");
  finish(reply({ items: fixture.evidence, nextCursor: null }));
  await act(() => pending);
  expect(result.current.current).toBeUndefined();
  expect(onEvidence).not.toHaveBeenCalled();
  expect(result.current.loading).toBe(false);
});

it("offers a scoped retry on transient failure and invalidates a revoked grant", async () => {
  let status = 503;
  const { result, onInvalidated } = setup(url => url.pathname.endsWith("/evidence")
    ? reply({ detail: { code: status === 503 ? "storage_unavailable" : "source_revoked" } }, status)
    : reply({ items: [], nextCursor: null }));
  await act(() => result.current.load());
  expect(result.current.retry).toBeTypeOf("function");
  expect(onInvalidated).not.toHaveBeenCalled();
  status = 410;
  await act(() => result.current.load());
  expect(onInvalidated).toHaveBeenCalledOnce();
});

it("resumes a paused page only for the same display lease and drops its late reply", async () => {
  let finish!: (response: Response) => void;
  const late = new Promise<Response>(resolve => { finish = resolve; });
  let attempt = 0;
  const { result, rerender, onEvidence } = setup(url => {
    if (!url.pathname.endsWith("/evidence")) return reply({ items: [], nextCursor: null });
    if (!url.searchParams.has("cursor")) return reply({ items: fixture.evidence.slice(0, 1), nextCursor: "pins" });
    if (++attempt === 1) return late;
    return reply({ items: fixture.evidence.slice(1), nextCursor: null });
  });
  await act(() => result.current.load());
  let pending!: Promise<void>;
  act(() => { pending = result.current.load("evidence"); });
  expect(attempt).toBe(1);
  rerender("login-1/paused");
  expect(result.current.current?.evidence).toHaveLength(1);
  finish(reply({ items: [], nextCursor: null }));
  await act(() => pending);
  expect(onEvidence).toHaveBeenCalledTimes(1);
  await act(async () => rerender("login-1"));
  expect(attempt).toBe(2);
  expect(result.current.current?.evidence).toEqual(fixture.evidence);
  expect(result.current.loading).toBe(false);
  rerender("login-1/paused");
  await act(() => result.current.load());
  await act(async () => rerender("login-2"));
  expect(result.current.current).toBeUndefined();
  expect(onEvidence).toHaveBeenCalledTimes(2);
});

it("discards a revoked card when its history becomes invisible", async () => {
  const { result, onInvalidated } = setup(() => reply({ items: [], nextCursor: null }));
  await expect(result.current.history(fixture.judgments[0].id)).rejects.toMatchObject({ status: 404 });
  expect(onInvalidated).toHaveBeenCalledWith({ reason: "not_found" });
});
