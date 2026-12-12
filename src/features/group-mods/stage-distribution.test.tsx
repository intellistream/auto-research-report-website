// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import actualIndex from "../../../public/group-research/index.json";
import { GroupModContent } from "../../pages/GroupMods";
import { inferenceStageNames, stageMappingVersion } from "./stages";
import type { Bundle, GroupIndex } from "./types";

const index = actualIndex as unknown as GroupIndex;
const snapshot = index.snapshots.find(row => row.snapshotId === index.currentSnapshotId)!;
const frozen = import.meta.glob<string>("../../../public/group-research/versions/*/bundle.json", { eager: true, query: "?raw", import: "default" });
const raw = Object.entries(frozen).find(([path]) => path.endsWith(snapshot.bundlePath!))![1];
function fixture() {
  const data = JSON.parse(raw) as Bundle;
  const base = data.payload.mods[0];
  data.payload.stageMappingVersion = stageMappingVersion;
  data.payload.stages = inferenceStageNames;
  data.payload.mods = ["prefill", "decode"].map(stage => ({ ...base, id: "mod:fixture:" + stage, componentId: "fixture-" + stage,
    displayName: stage + " fixture", stages: [stage], stageMapping: { version: stageMappingVersion, status: "mapped", basis: "隔离测试的明确作用位置", unmappedReason: null, sourcePhases: [stage], sourceRefs: [] } }));
  return data;
}
function Location() { return <output data-testid="query">{useLocation().search}</output>; }
afterEach(cleanup);

describe("MOD donut stage filtering", () => {
  it("keeps the ring display-only while stage buttons, center, dropdown, URL and MOD cards stay in sync", () => {
    const { container } = render(<MemoryRouter initialEntries={["/group-mods"]}><GroupModContent bundle={fixture()} index={index} /><Location /></MemoryRouter>);
    const cards = () => [...container.querySelectorAll(".gm-grid .gm-card")].map(card => card.textContent);
    const slice = (stage: string) => container.querySelector<SVGElement>(`.gm-stage-slice[data-stage="${stage}"]`)!;
    const legend = within(screen.getByRole("group", { name: "按推理环节筛选 MOD" }));
    const button = legend.getByRole("button", { name: /输入处理/ });
    const center = () => container.querySelector(".gm-stage-ring-label")?.textContent;
    const svg = container.querySelector(".gm-stage-ring svg")!;
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("focusable")).toBe("false");
    expect(svg.hasAttribute("tabindex")).toBe(false);
    expect(svg.querySelector('[role="button"], [tabindex], [aria-pressed], [aria-label]')).toBeNull();
    const ignoreRingEvents = () => {
      const before = { center: center(), cards: cards(), query: screen.getByTestId("query").textContent };
      for (const target of [svg, ...svg.querySelectorAll("circle, path")]) {
        fireEvent.click(target);
        fireEvent.keyDown(target, { key: "Enter" });
        fireEvent.keyDown(target, { key: " " });
        (target as SVGElement).focus();
        expect(document.activeElement).not.toBe(target);
        expect({ center: center(), cards: cards(), query: screen.getByTestId("query").textContent }).toEqual(before);
      }
    };
    expect(cards()).toHaveLength(3);
    expect(center()).toBe("2环节关联");
    ignoreRingEvents();
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain("prefill fixture");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(slice("prefill").getAttribute("stroke-width")).toBe("26");
    expect(slice("decode").getAttribute("opacity")).toBe("0.3");
    expect((screen.getByRole("combobox", { name: "推理环节" }) as HTMLSelectElement).value).toBe("prefill");
    expect(screen.getByTestId("query").textContent).toBe("?stage=prefill");
    expect(center()).toBe("50.0%1 个 MOD / 2 次关联");
    ignoreRingEvents();
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(cards()).toHaveLength(3);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(slice("prefill").getAttribute("stroke-width")).toBe("22");
    expect(slice("decode").getAttribute("opacity")).toBe("1");
    expect(center()).toBe("2环节关联");
    expect(screen.getByTestId("query").textContent).toBe("");
    fireEvent.click(button);
    expect(cards()).toHaveLength(1);
    fireEvent.click(legend.getByRole("button", { name: /循环生成/ }));
    expect(cards()).toHaveLength(2);
    expect(cards()[0]).toContain("decode fixture");
    expect(cards()[1]).toContain("SwarmEvolve");
    expect(slice("decode").getAttribute("stroke-width")).toBe("26");
    expect(slice("prefill").getAttribute("opacity")).toBe("0.3");
    expect(center()).toBe("50.0%1 个 MOD / 2 次关联");
    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    expect(cards()).toHaveLength(3);
    expect(center()).toBe("2环节关联");
    expect(screen.getByTestId("query").textContent).toBe("");
    expect(legend.getByRole("button", { name: /循环生成/ }).getAttribute("aria-pressed")).toBe("false");
    expect(slice("prefill").getAttribute("opacity")).toBe("1");
    expect(slice("decode").getAttribute("stroke-width")).toBe("22");
    expect(screen.getByText(/点击右侧阶段按钮筛选，再次点击取消/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/点击扇区|点击环图|点选扇区/);
  });
});
