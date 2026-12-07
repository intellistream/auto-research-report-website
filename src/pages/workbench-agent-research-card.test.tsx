// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResearchConfirmCard } from "./WorkbenchAgentToolCard";
import type { Study } from "./workbench-api";

const stamp = "2026-12-01T08:00:00Z";
const project: Study = { id: "p1", name: "Project A", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
const draft = { projectId: "p1", query: "确认卡可见性", days: 30 as const };

beforeEach(() => Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() }));
afterEach(() => { cleanup(); Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });

describe("research confirmation visibility", () => {
  it("scrolls the confirmation into view when it appears", () => {
    render(<ResearchConfirmCard card={draft} projects={[project]} standalone={false} onConfirm={vi.fn()} onCancel={vi.fn()} onStart={vi.fn()} />);
    expect(screen.getByRole("region", { name: "深度研究确认" })).toBeTruthy();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
  });
});
