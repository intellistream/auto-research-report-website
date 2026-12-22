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
