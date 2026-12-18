// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ControlPlaneArchitecture from "./pages/ControlPlaneArchitecture";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("SVG navigation", () => {
  it("keeps architecture SVG links keyboard navigable", () => {
    const { container } = render(<MemoryRouter><ControlPlaneArchitecture /></MemoryRouter>);
    const links = container.querySelectorAll<SVGAElement>("svg a[href]");
    expect(links).toHaveLength(3);
    expect([...links].map(link => link.getAttribute("href"))).toEqual(["/?view=scheduling", "/?view=kv", "/?view=instances"]);
    for (const link of links) {
      expect(link.getAttribute("aria-label")).toMatch(/^进入.+专题$/);
      expect(link.getAttribute("tabindex")).not.toBe("-1");
    }
    expect(container.innerHTML).not.toMatch(/<script\b|\son(?:click|keydown|focus)=/i);
  });
});
