import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./DailyReportReader", () => ({ default: () => null }));
const path = `2026-12-06/${"a".repeat(64)}/report.json`;
const base = "/auto-research-report-website/";
let loaders: typeof import("./report-route-loaders");
let fetcher: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("BASE_URL", base);
  fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ day: "2026-12-06" })));
  vi.stubGlobal("fetch", fetcher);
  loaders = await import("./report-route-loaders");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("daily reader prefetch", () => {
  it("shares the same module and request for repeated activation of the exact report version", async () => {
    expect(loaders.loadDailyReportReader()).toBe(loaders.loadDailyReportReader());
    loaders.prefetchDailyReport(path);
    const pending = loaders.prefetchedDailyReport(path);
    loaders.prefetchDailyReport(path);
    expect(loaders.prefetchedDailyReport(path)).toBe(pending);
    expect(loaders.prefetchedDailyReport(path.replace("a".repeat(64), "b".repeat(64)))).toBeUndefined();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(base + "word-reports/" + path, { cache: "default", signal: undefined });
    expect(await pending).toEqual({ day: "2026-12-06" });
  });

  it("ignores mutable and unrelated paths", () => {
    for (const pathname of ["catalog.json", path + "?v=1", path.replace("12-06", "02-30"), undefined]) {
      loaders.prefetchDailyReport(pathname);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("allows a subsequent attempt after a failed speculative read", async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    loaders.prefetchDailyReport(path);
    await expect(loaders.prefetchedDailyReport(path)).rejects.toThrow("HTTP 503");
    expect(loaders.prefetchedDailyReport(path)).toBeUndefined();
    loaders.prefetchDailyReport(path);
    expect(await loaders.prefetchedDailyReport(path)).toEqual({ day: "2026-12-06" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
