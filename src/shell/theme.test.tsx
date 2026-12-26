// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";
import themeInit from "../../public/theme-init.js?raw";
import SiteLayout from "./SiteLayout";
import { WorkbenchSessionProvider } from "../pages/WorkbenchSession";
beforeEach(() => {
  localStorage.clear(); document.documentElement.setAttribute("data-theme", "light");
  vi.stubEnv("VITE_WORKBENCH_MODE", "disabled");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); localStorage.clear(); document.documentElement.removeAttribute("data-theme"); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function mount() { return render(<MemoryRouter><WorkbenchSessionProvider><SiteLayout days={[]}><p>主题测试</p></SiteLayout></WorkbenchSessionProvider></MemoryRouter>); }
describe("external CSP theme initialization", () => {
  it("loads only external scripts, with a base-aware theme initializer", () => {
    const html = new DOMParser().parseFromString(indexHtml, "text/html");
    expect(html.querySelector('script[src="%BASE_URL%theme-init.js"]')).toBeTruthy();
    expect([...html.scripts].every(script => !!script.getAttribute("src") && !script.textContent?.trim())).toBe(true);
  });
  it.each(["dark", "light"])("restores a saved %s theme before React mounts", theme => {
    localStorage.setItem("sage-research-theme", theme);
    new Function("document", "localStorage", themeInit)(document, localStorage);
    expect(document.documentElement.getAttribute("data-theme")).toBe(theme);
  });
  it("ignores unavailable storage in the initializer", () => {
    expect(() => new Function("document", "localStorage", themeInit)(document, { getItem() { throw new Error("denied"); } })).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
  it("adopts and syncs saved dark mode even when the initializer did not run", () => {
    localStorage.setItem("sage-research-theme", "dark"); const view = mount();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark"); expect(screen.getByRole("button", { name: "切换至浅色模式" })).toBeTruthy();
    view.unmount(); document.documentElement.setAttribute("data-theme", "light"); mount();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });
  it("uses the document theme if storage throws", () => {
    document.documentElement.setAttribute("data-theme", "dark"); vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    mount(); expect(screen.getByRole("button", { name: "切换至浅色模式" })).toBeTruthy(); expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });
});
