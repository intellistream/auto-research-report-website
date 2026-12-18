// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ControlPlaneArchitecture from "./pages/ControlPlaneArchitecture";

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: string, encoding: "utf8") => string;
}>("node:fs");
const legacyCss = readFileSync("src/style.css", "utf8");
const distributionCss = readFileSync("src/pages/direction-distribution.css", "utf8");
const groupModsCss = readFileSync("src/features/group-mods/group-mods.css", "utf8");

function rules(css: string) {
  const style = document.createElement("style");
  style.textContent = css.replace(/^@import .+$/gm, "");
  document.head.append(style);
  const result = [...style.sheet!.cssRules].filter((rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE);
  style.remove();
  return result;
}
function rule(css: string, selector: string) {
  const result = rules(css).filter(row => row.selectorText.split(",").map(part => part.trim()).includes(selector)).at(-1);
  expect(result, `Missing CSS rule: ${selector}`).toBeTruthy();
  return result!.style;
}
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("SVG navigation and pointer behavior", () => {
  it.each([
    ["homepage", distributionCss, ".direction-distribution .distribution-ring svg"],
    ["MOD stages", groupModsCss, ".gm-stage-ring svg"],
    ["legacy directions", legacyCss, ".direction-donut svg"],
  ])("disables pointer targets on the entire %s donut and every descendant", (_, css, selector) => {
    for (const target of [selector, selector + " *"]) {
      expect(rule(css, target).getPropertyValue("pointer-events")).toBe("none");
    }
    expect(css).not.toMatch(/(?:distribution-slice|gm-stage-slice):(?:hover|focus)/);
  });

  it("keeps architecture SVG links keyboard navigable", () => {
    const { container } = render(<MemoryRouter><ControlPlaneArchitecture /></MemoryRouter>);
    const links = container.querySelectorAll<SVGAElement>("svg a.cp-arch-link");
    expect(links).toHaveLength(3);
    expect([...links].map(link => link.getAttribute("href"))).toEqual(["/?view=scheduling", "/?view=kv", "/?view=instances"]);
    for (const link of links) {
      expect(link.getAttribute("aria-label")).toMatch(/^进入.+专题$/);
      expect(link.getAttribute("tabindex")).not.toBe("-1");
    }
    expect(container.innerHTML).not.toMatch(/<script\b|\son(?:click|keydown|focus)=/i);
  });
});
