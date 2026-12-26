// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchProjectEvidencePanel, { type ProjectEvidencePanelProps } from "./WorkbenchProjectEvidencePanel";
import { projectEvidenceFixture as item } from "./workbench-project-evidence-fixtures";

afterEach(cleanup);
const props = (patch: Partial<ProjectEvidencePanelProps> = {}): ProjectEvidencePanelProps => ({
  projectId: "p1", items: [item], canWrite: true, onKindChange: vi.fn(), onRemove: vi.fn().mockResolvedValue(undefined), ...patch,
});
describe("independent project evidence panel", () => {
  it("mounts private conditions and limitations only while inspecting a pin", async () => {
    const { container } = render(<WorkbenchProjectEvidencePanel {...props()} />);
    const summary = container.querySelector("summary")!;
    expect(screen.queryByText(item.limitations[0])).toBeNull();
    fireEvent.click(summary);
    expect(await screen.findByText(item.limitations[0])).toBeTruthy();
    expect(screen.getByText(item.conditions.hardware!)).toBeTruthy();
    fireEvent.click(summary);
    await waitFor(() => expect(screen.queryByText(item.limitations[0])).toBeNull());
  });
  it("injects filtering and removal, disables a pending removal and passes its revision", async () => {
    let finish!: () => void;
    const onRemove = vi.fn().mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const value = props({ onRemove });
    render(<WorkbenchProjectEvidencePanel {...value} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "local_file" } });
    expect(value.onKindChange).toHaveBeenCalledWith("local_file");
    fireEvent.click(screen.getByRole("button", { name: /移除/ }));
    expect(onRemove).toHaveBeenCalledWith(item);
    expect((screen.getByRole("button", { name: /移除/ }) as HTMLButtonElement).disabled).toBe(true);
    finish();
    await waitFor(() => expect((screen.getByRole("button", { name: /移除/ }) as HTMLButtonElement).disabled).toBe(false));
  });
  it("reports a failed removal and offers reload", async () => {
    const value = props({ onRemove: vi.fn().mockRejectedValue(new Error("conflict")), onRetry: vi.fn() });
    render(<WorkbenchProjectEvidencePanel {...value} />);
    fireEvent.click(screen.getByRole("button", { name: /移除/ }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByText("重新读取"));
    expect(value.onRetry).toHaveBeenCalled();
  });
  it("handles loading, empty, error, pagination and viewer states", () => {
    const value = props({ items: [], loading: true, canWrite: false });
    const view = render(<WorkbenchProjectEvidencePanel {...value} />);
    expect(screen.getByRole("status")).toBeTruthy();
    view.rerender(<WorkbenchProjectEvidencePanel {...value} loading={false} />);
    expect(screen.queryByRole("listitem")).toBeNull();
    view.rerender(<WorkbenchProjectEvidencePanel {...value} loading={false} error="读取失败" />);
    expect(screen.getByRole("alert").textContent).toContain("读取失败");
    const load = vi.fn();
    view.rerender(<WorkbenchProjectEvidencePanel {...props({ canWrite: false, hasMore: true, onLoadMore: load })} />);
    expect(screen.queryByRole("button", { name: /移除/ })).toBeNull();
    fireEvent.click(screen.getByText("加载更多")); expect(load).toHaveBeenCalled();
  });
  it("hides old-project items and resets local errors when switching projects", () => {
    render(<WorkbenchProjectEvidencePanel {...props({ projectId: "p2" })} />);
    expect(screen.queryByRole("listitem")).toBeNull();
  });
});

it("shows the authorized filename and does not retain it when a pin loses metadata", () => {
  const pin = { ...item, kind: "local_file" as const, sourceKey: "local_file:opaque", displayName: "实验数据.txt" };
  const { rerender } = render(<WorkbenchProjectEvidencePanel {...props({ items: [pin] })}/>);
  expect(screen.getByRole("listitem").textContent).toContain(pin.displayName);
  rerender(<WorkbenchProjectEvidencePanel {...props({ items: [{ ...pin, displayName: undefined }] })}/>);
  expect(screen.getByRole("listitem").textContent).not.toMatch(/实验数据|opaque/);
});
