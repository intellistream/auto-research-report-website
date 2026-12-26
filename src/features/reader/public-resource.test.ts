import { describe, expect, it, vi } from "vitest";
import { publicResource, readyResource } from "./public-resource";

describe("shared public reads", () => {
  it("keeps concurrent readers independent and reuses successful results", async () => {
    const load = vi.fn(async (signal: AbortSignal) => {
      await Promise.resolve();
      signal.throwIfAborted();
      return 42;
    });
    const first = new AbortController(), second = new AbortController();
    const a = publicResource("one", first.signal, load);
    const b = publicResource("one", second.signal, load);
    first.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(await b).toBe(42);
    expect(await publicResource("one", second.signal, load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("aborts a deserted load and never caches errors", async () => {
    const controller = new AbortController();
    const abandoned = vi.fn();
    const a = publicResource("two", controller.signal, signal => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { abandoned(); reject(signal.reason); });
    }));
    controller.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(abandoned).toHaveBeenCalledOnce();
    const { signal } = new AbortController();
    await expect(publicResource("two", signal, async () => { throw Error("offline"); })).rejects.toThrow();
    expect(await publicResource("two", signal, async () => 1)).toBe(1);
  });

  it("expires a stuck loader for every subscriber and ignores a late completion after retry", async () => {
    vi.useFakeTimers();
    try {
      const signal = new AbortController().signal;
      let finish!: (value: number) => void;
      const load = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
      const results = Promise.allSettled([publicResource("slow", signal, load), publicResource("slow", signal, load)]);
      await vi.runAllTimersAsync();
      expect(load).toHaveBeenCalledOnce();
      const failure = { status: "rejected", reason: { name: "TimeoutError" } };
      expect(await results).toMatchObject([failure, failure]);
      expect(await publicResource("slow", signal, async () => 2)).toBe(2);
      finish(1);
      await vi.runAllTimersAsync();
      expect(readyResource("slow")).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("limits a burst of unfinished work without blocking shared reads or a later retry", async () => {
    const signal = new AbortController().signal;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const load = vi.fn(() => pending);
    const burst = Array.from({ length: 256 }, (_, i) => publicResource("burst-" + i, signal, load));
    const results = Promise.allSettled(burst);
    const shared = publicResource("burst-0", signal, load);
    release();
    await shared;
    const replies = await results;
    expect(load.mock.calls.length).toBeGreaterThan(0);
    expect(load.mock.calls.length).toBeLessThan(burst.length);
    expect(replies.filter(x => x.status === "fulfilled")).toHaveLength(load.mock.calls.length);
    expect(await publicResource("burst-255", signal, async () => 7)).toBe(7);
  });

  it("bounds retained results by size and does not retain mutable resources", async () => {
    const { signal } = new AbortController();
    await publicResource("mutable", signal, async () => true, 0);
    expect(readyResource("mutable")).toBeUndefined();
    const large = "x".repeat(2200000);
    await publicResource("old", signal, async () => large);
    await publicResource("new", signal, async () => large);
    expect(readyResource("old")).toBeUndefined();
    expect(readyResource("new")).toBe(large);
  });
});
