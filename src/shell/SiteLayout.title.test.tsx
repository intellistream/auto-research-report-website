// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchSessionProvider } from "../pages/WorkbenchSession";
import SiteLayout from "./SiteLayout";

function show(path: string, days: string[]) {
  const tree = (value: string[]) => (
    <WorkbenchSessionProvider>
      <SiteLayout days={value}><p>标题测试</p></SiteLayout>
    </WorkbenchSessionProvider>
  );
  const view = render(<MemoryRouter initialEntries={[path]}>{tree(days)}</MemoryRouter>);
  return { rerender: (next: string[]) => view.rerender(<MemoryRouter initialEntries={[path]}>{tree(next)}</MemoryRouter>) };
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.setAttribute("data-theme", "light");
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", "");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () =>
    new Response(JSON.stringify({ detail: { code: "authentication_required" } }), { status: 401 })));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.title = "";
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SiteLayout document title", () => {
  it("uses the latest report date for /reports/latest and matches the dated report title", () => {
    show("/reports/latest", ["2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 29 日日报 · 推理性能研报");
    cleanup();
    show("/reports/2026-12-29", ["2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 29 日日报 · 推理性能研报");
  });

  it("updates the /reports/latest title once the report catalog arrives", () => {
    const view = show("/reports/latest", []);
    expect(document.title).toBe("推理性能研报");
    view.rerender(["2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 29 日日报 · 推理性能研报");
  });

  it("keeps existing page title rules", () => {
    show("/reports", ["2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("日报档案 · 推理性能研报");
    cleanup();
    show("/reports/2026-12-28", ["2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 28 日日报 · 推理性能研报");
  });

  it.each(["/reports/latest", "/reports/latest/"])("skips empty, malformed and impossible catalog dates for %s", path => {
    show(path, ["", "not-a-date", "2026-99-99", "2026-02-30", "2026-12-29T00:00:00Z", "2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 29 日日报 · 推理性能研报");
  });

  it.each(["/reports/latest", "/reports/latest/"])("updates a populated catalog and clears stale dates on %s", path => {
    const view = show(path, ["2026-12-28"]);
    expect(document.title).toBe("12 月 28 日日报 · 推理性能研报");
    view.rerender(["", "2026-12-29", "2026-12-28"]);
    expect(document.title).toBe("12 月 29 日日报 · 推理性能研报");
    view.rerender(["", "2026-02-30", "2026-13-01"]);
    expect(document.title).toBe("推理性能研报");
  });
});
