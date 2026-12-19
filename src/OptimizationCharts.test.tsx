// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DirectionPie, DirectionTrend } from "./OptimizationCharts";
import { directionDefinitions, optimizationStatistics, type DirectionKey } from "./optimization";

function fixture() {
  const stats = optimizationStatistics([]);
  stats.total = 5;
  stats.directions = stats.directions.map(direction => {
    const count = direction.key === "decode" ? 3 : direction.key === "prefill" ? 2 : 0;
    return { ...direction, count, share: count / stats.total * 100 };
  });
  stats.activeDirections = stats.directions.filter(direction => direction.count > 0);
  stats.series = ["2026-11-29", "2026-11-30"].map((day, index) => ({
    day, total: index ? 5 : 1,
    counts: Object.fromEntries(directionDefinitions.map(direction => [direction.key,
      index ? stats.directions.find(row => row.key === direction.key)!.count : direction.key === "prefill" ? 1 : 0,
    ])) as Record<DirectionKey, number>,
    shares: Object.fromEntries(directionDefinitions.map(direction => [direction.key,
      index ? stats.directions.find(row => row.key === direction.key)!.share : direction.key === "prefill" ? 100 : 0,
    ])) as Record<DirectionKey, number>,
  }));
  return stats;
}

function Pie() {
  const [focus, setFocus] = useState<DirectionKey | null>(null);
  return <DirectionPie stats={fixture()} focus={focus} onFocus={setFocus} />;
}
afterEach(cleanup);

describe("legacy direction charts", () => {
  it("keeps the donut display-only and lets the right legend update and reset highlighting and center totals", () => {
    const { container } = render(<Pie />);
    const svg = container.querySelector(".direction-donut svg")!;
    const center = () => container.querySelector(".donut-label")?.textContent;
    const legend = screen.getByRole("button", { name: /Decode 常规生成/ });
    expect(svg.getAttribute("focusable")).toBe("false");
    expect(svg.hasAttribute("tabindex")).toBe(false);
    expect(svg.querySelector('[role="button"], [tabindex], [aria-pressed], [aria-label]')).toBeNull();
    const ignoreRingEvents = () => {
      const before = center();
      const pressed = legend.getAttribute("aria-pressed");
      for (const target of [svg, ...svg.querySelectorAll("circle")]) {
        fireEvent.click(target);
        fireEvent.keyDown(target, { key: "Enter" });
        fireEvent.keyDown(target, { key: " " });
        (target as SVGElement).focus();
        expect(document.activeElement).not.toBe(target);
        expect(center()).toBe(before);
        expect(legend.getAttribute("aria-pressed")).toBe(pressed);
      }
    };
    expect(center()).toBe("5累计真实 PR");
    ignoreRingEvents();
    legend.focus();
    expect(document.activeElement).toBe(legend);
    fireEvent.click(legend);
    expect(legend.getAttribute("aria-pressed")).toBe("true");
    expect(center()).toBe("60.0%3 / 5 个 PR");
    ignoreRingEvents();
    fireEvent.click(legend);
    expect(center()).toBe("5累计真实 PR");
    expect(legend.getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).toContain("点击右侧图例查看对应");
    expect(container.textContent).not.toMatch(/点击扇区|点击环图|点选扇区/);
  });

  it("keeps trend points usable by pointer, focus, Enter and Space", () => {
    const { container } = render(<DirectionTrend stats={fixture()} mode="count" onMode={() => {}} focus={null} />);
    const earlier = screen.getByRole("button", { name: "2026-11-29 Decode 常规生成 0 个 PR" });
    const later = screen.getByRole("button", { name: "2026-11-30 Decode 常规生成 3 个 PR" });
    const readout = () => container.querySelector(".trend-readout > strong")?.textContent;
    expect(earlier.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(earlier.getAttribute("tabindex")).toBe("0");
    expect(readout()).toBe("2026-11-30当日 5 个 PR");
    fireEvent.click(earlier);
    expect(readout()).toBe("2026-11-29当日 1 个 PR");
    fireEvent.keyDown(later, { key: "Enter" });
    expect(readout()).toBe("2026-11-30当日 5 个 PR");
    fireEvent.keyDown(earlier, { key: " " });
    expect(readout()).toBe("2026-11-29当日 1 个 PR");
    act(() => later.focus());
    expect(document.activeElement).toBe(later);
    expect(readout()).toBe("2026-11-30当日 5 个 PR");
  });
});
