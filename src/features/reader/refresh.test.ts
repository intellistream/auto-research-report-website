// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

it("releases a frozen snapshot refresh and ignores its body after a newer publication", async () => {
  const seed = (digit: string) => ({ schema: 1, server: true, key: digit.repeat(64), days: [] });
  const tag = document.createElement("script");
  tag.id = "reader-seed";
  tag.type = "application/json";
  tag.textContent = JSON.stringify(seed("1"));
  document.head.append(tag);
  const stuck = new AbortController();
  let deliver!: (data: unknown) => void;
  const body = new Promise(resolve => { deliver = resolve; });
  const request = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: () => body })
    .mockResolvedValueOnce({ ok: true, json: async () => seed("3") });
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(stuck.signal);
  vi.stubGlobal("fetch", request);
  try {
    const { revalidateReader, publication } = await import("./snapshot");
    const first = revalidateReader(true);
    expect(revalidateReader(true)).toBe(first);
    await Promise.resolve();
    stuck.abort();
    await first;
    expect(publication()?.seed.key).toBe(seed("1").key);
    await revalidateReader(true);
    deliver(seed("2"));
    await body;
    expect(request).toHaveBeenCalledTimes(2);
    expect(publication()?.seed.key).toBe(seed("3").key);
  } finally {
    tag.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  }
});
