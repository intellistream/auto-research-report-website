// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { BrowserRouter, HashRouter, StaticRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublicProjectEvidenceEntry from "./PublicProjectEvidenceEntry";

vi.mock("./WorkbenchSession", () => ({ useWorkbenchSession: () => null }));
vi.mock("./workbench-project-evidence-api", () => ({ WorkbenchProjectEvidenceApi: class {} }));
vi.mock("./public-project-evidence", () => ({ preparePublicEvidence: vi.fn() }));
const target = { kind: "daily" as const, day: "2026-12-29", version: "a".repeat(64), number: "P1" };
const entry = <PublicProjectEvidenceEntry target={target} />;
const loginHref = (next: string) => `/login?next=${encodeURIComponent(next)}`;
const linkHref = (container: ParentNode) => container.querySelector("a.public-evidence-entry")?.getAttribute("href");

beforeEach(() => { vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"); });
afterEach(() => {
  cleanup(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-reader");
  window.history.replaceState(null, "", "/");
});

describe("public project evidence login link", () => {
  it.each(["/reports/2026-12-29", "/reports/latest"])("renders the report return path during SSR for %s", path => {
    const html = renderToString(<StaticRouter location={path}>{entry}</StaticRouter>);
    expect(html).toContain(`href="${loginHref(path)}"`);
  });

  it.each(["/reports/2026-12-29", "/reports/latest"])("keeps the report return path in the server DOM and after hydration for %s", async path => {
    // The server renders without a browser document; the client then hydrates
    // the same markup with the path-mode reader flag and URL in place.
    const serverHtml = renderToString(<StaticRouter location={path}>{entry}</StaticRouter>);
    document.documentElement.setAttribute("data-reader", "");
    window.history.replaceState(null, "", path);
    const container = document.createElement("div");
    container.innerHTML = serverHtml;
    document.body.appendChild(container);
    const serverHref = linkHref(container);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let root!: Root;
    await act(async () => { root = hydrateRoot(container, <BrowserRouter>{entry}</BrowserRouter>); });
    expect(linkHref(container)).toBe(loginHref(path));
    expect(serverHref).toBe(loginHref(path));
    expect(errors.mock.calls.map(args => args.map(String).join(" ")).filter(text => /hydrat|mismatch/i.test(text))).toEqual([]);
    await act(async () => root.unmount());
  });

  it("keeps the report query in the login return path when rendered on the client", () => {
    document.documentElement.setAttribute("data-reader", "");
    window.history.replaceState(null, "", "/reports/2026-12-29?section=prefill&version=v1");
    const { container } = render(<BrowserRouter>{entry}</BrowserRouter>);
    expect(linkHref(container)).toBe(loginHref("/reports/2026-12-29?section=prefill&version=v1"));
  });

  it.each(["/reports/2026-12-29", "/reports/latest"])("restores the live query after hydrating a query-free shell for %s", async path => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(<StaticRouter location={path}>{entry}</StaticRouter>);
    document.body.appendChild(container);
    expect(linkHref(container)).toBe(loginHref(path));
    document.documentElement.setAttribute("data-reader", "");
    window.history.replaceState(null, "", path + "?section=prefill&version=v1#evidence");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let root!: Root;
    try {
      await act(async () => { root = hydrateRoot(container, <BrowserRouter>{entry}</BrowserRouter>); });
      const link = container.querySelector<HTMLAnchorElement>("a.public-evidence-entry")!;
      expect(link.getAttribute("href")).toBe(loginHref(path + "?section=prefill&version=v1"));
      expect(new URL(link.href).searchParams.get("next")).toBe(path + "?section=prefill&version=v1");
      expect(errors.mock.calls.map(args => args.map(String).join(" ")).filter(text => /hydrat|mismatch/i.test(text))).toEqual([]);
    } finally {
      await act(async () => root?.unmount());
    }
  });

  it.each(["https://outside.example/reports/latest", "//outside.example/reports/latest", "%2F%2Foutside.example"])("rejects an external next target: %s", next => {
    window.history.replaceState(null, "", "/login?" + new URLSearchParams({ next }));
    const { container } = render(<BrowserRouter>{entry}</BrowserRouter>);
    expect(linkHref(container)).toBe(loginHref("/research"));
  });

  it("keeps report queries and omits document anchors from path login returns", () => {
    window.history.replaceState(null, "", "/reports/latest?section=P1#paper");
    const { container } = render(<BrowserRouter>{entry}</BrowserRouter>);
    expect(linkHref(container)).toBe(loginHref("/reports/latest?section=P1"));
  });

  it("omits the nested anchor from legacy hash login returns", () => {
    window.location.hash = "#/reports/latest?section=P1#paper";
    const { container } = render(<HashRouter>{entry}</HashRouter>);
    expect(linkHref(container)).toBe("#" + loginHref("/reports/latest?section=P1"));
  });

  it("keeps the hash login route for legacy hash URLs", () => {
    window.location.hash = "#/reports/2026-12-29?section=prefill";
    const { container } = render(<HashRouter>{entry}</HashRouter>);
    expect(linkHref(container)).toBe("#" + loginHref("/reports/2026-12-29?section=prefill"));
  });
});
