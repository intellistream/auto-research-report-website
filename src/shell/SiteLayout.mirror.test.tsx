// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchSessionProvider } from "../pages/WorkbenchSession";
import SiteLayout from "./SiteLayout";

const mirrorLabel = "公开档案镜像提示";
const mirrorCopy = "此页为公开档案镜像。最新日报与研究工作台请访问 workbench.sage.org.ai。";
let fetcher: ReturnType<typeof vi.fn>;
function show() {
  return render(<MemoryRouter><WorkbenchSessionProvider><SiteLayout days={[]}><p>Mirror test</p></SiteLayout></WorkbenchSessionProvider></MemoryRouter>);
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.setAttribute("data-theme", "light");
  vi.stubEnv("VITE_WORKBENCH_MODE", "public");
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", "https://workbench.sage.org.ai");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ detail: { code: "authentication_required" } }), { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  cleanup(); localStorage.clear(); document.documentElement.removeAttribute("data-theme");
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
});

it.each(["public", "enabled"])("links both navigation menus to the external inference lab in %s mode", async mode => {
  vi.stubEnv("VITE_WORKBENCH_MODE", mode);
  show();
  const header = within(screen.getByRole("banner"));
  if (mode === "enabled") await header.findByRole("link", { name: "登录" });
  fireEvent.click(header.getByRole("button", { name: "展开导航菜单" }));
  for (const name of ["主导航", "移动端主导航"]) {
    const nav = within(header.getByRole("navigation", { name }));
    const link = nav.getByRole("link", { name: /推理实验室/ });
    expect(nav.getAllByRole("link").at(-1)).toBe(link);
    expect(link.getAttribute("href")).toBe("https://ws.sage.org.ai/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(nav.getByRole("link", { name: "研究助手" }).getAttribute("href")).toBe("/research");
  }
});

it.each(["public", "enabled"])("keeps one contributors link under the ecosystem heading in %s mode", async mode => {
  vi.stubEnv("VITE_WORKBENCH_MODE", mode);
  show();
  const header = within(screen.getByRole("banner"));
  if (mode === "enabled") await header.findByRole("link", { name: "登录" });
  fireEvent.click(header.getByRole("button", { name: "展开导航菜单" }));
  const footer = within(screen.getByRole("contentinfo"));
  const ecosystem = footer.getByRole("heading", { name: "生态与源码" }).parentElement!;
  const link = within(ecosystem).getByRole("link", { name: "贡献者" });
  expect(link.getAttribute("href")).toBe("/contributors");
  expect(document.querySelectorAll('a[href="/contributors"]')).toHaveLength(1);
});

describe.each(["light", "dark"])("public mirror banner in %s theme", theme => {
  it.each(["public", ""])("shows the exact archive notice without requests in public mode %j", async mode => {
    vi.stubEnv("VITE_WORKBENCH_MODE", mode);
    document.documentElement.setAttribute("data-theme", theme);
    const location = window.location.href;
    show();
    await act(async () => { fireEvent(window, new Event("focus")); fireEvent(window, new Event("pageshow")); });
    const banner = screen.getByRole("note", { name: mirrorLabel });
    const header = screen.getByRole("banner");
    expect(banner.tagName).toBe("DIV");
    expect(banner.className).toBe("site-mirror-banner");
    expect(banner.textContent).toBe(mirrorCopy);
    expect(banner.nextElementSibling).toBe(header);
    expect(header.contains(banner)).toBe(false);
    expect(screen.getAllByRole("banner")).toHaveLength(1);
    const link = within(banner).getByRole("link", { name: "workbench.sage.org.ai" });
    expect(link.className).toBe("site-mirror-link");
    expect(link.getAttribute("href")).toBe("https://workbench.sage.org.ai/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(link.hasAttribute("onclick")).toBe(false);
    expect(banner.querySelector("script")).toBeNull();
    expect(document.documentElement.getAttribute("data-theme")).toBe(theme);
    expect(window.location.href).toBe(location);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it.each(["", "https://workbench.sage.org.ai"])("never shows a mirror notice in private workbench mode with origin %j", async origin => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", origin);
  show();
  await within(screen.getByRole("banner")).findByRole("link", { name: "登录" });
  expect(screen.queryByRole("note", { name: mirrorLabel })).toBeNull();
  expect(screen.getAllByRole("banner")).toHaveLength(1);
});

describe.each(["public", ""])("invalid mirror origins in public mode %j", mode => {
  it.each(["", "http://workbench.sage.org.ai", "https://user:pass@workbench.sage.org.ai", "https://workbench.sage.org.ai/path", "https://workbench.sage.org.ai/?q=1", "https://abc.trycloudflare.com"])("hides the banner and sends no requests for %j", origin => {
    vi.stubEnv("VITE_WORKBENCH_MODE", mode);
    vi.stubEnv("VITE_WORKBENCH_ORIGIN", origin);
    show();
    expect(screen.queryByRole("note", { name: mirrorLabel })).toBeNull();
    expect(screen.getByRole("banner")).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
