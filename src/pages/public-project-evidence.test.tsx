// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublicProjectEvidenceEntry from "./PublicProjectEvidenceEntry";
import type { WorkbenchSessionState } from "./WorkbenchSession";

const mocks = vi.hoisted(() => ({ state: null as WorkbenchSessionState | null, add: vi.fn(), prepare: vi.fn() }));
vi.mock("./WorkbenchSession", () => ({ useWorkbenchSession: () => mocks.state }));
vi.mock("./workbench-project-evidence-api", () => ({ WorkbenchProjectEvidenceApi: class { add = mocks.add; } }));
vi.mock("./public-project-evidence", () => ({ preparePublicEvidence: mocks.prepare }));
const target = { kind: "daily" as const, day: "2026-12-29", version: "a".repeat(64), number: "P1" };
const input = { sourceKey: "card:aclgraph:p1:paper", pinnedRevision: "a".repeat(64), locator: { page: null, section: null, locationId: null, parseVersion: null } };
const projects = [{ id: "p1", name: "Project 1" }, { id: "p2", name: "Project 2" }];
let clear: () => void;
function mount() { return render(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>); }
beforeEach(() => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"); mocks.add.mockReset(); mocks.prepare.mockReset();
  mocks.prepare.mockResolvedValue({ input, references: [{ refId: "r1", section: "§3.3 / §4.1" }] });
  mocks.state = { api: { studies: vi.fn().mockResolvedValue({ items: projects, offset: 0, total: 2 }), study: vi.fn() },
    session: { member: { user_id: "owner", authz_version: 1, role: "researcher" }, expires_at: "2099-01-01T00:00:00Z" },
    sessionValidation: { loginGeneration: 1 }, research: { path: "/research?project=p2" },
    onClearMemory: (listener: () => void) => { clear = listener; return () => {}; },
  } as unknown as WorkbenchSessionState;
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });
async function open() { fireEvent.click(screen.getByRole("button", { name: "加入研究项目" })); await screen.findByRole("option", { name: "Project 2" }); }
function confirm() { fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: "确认加入" })); }

describe("public card to project authorization", () => {
  it("retains the current project, requires explicit consent and pins the chosen reference once", async () => {
    let finish!: (value: unknown) => void;
    mocks.add.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    mount(); expect(mocks.prepare).not.toHaveBeenCalled(); await open();
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p2");
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.change(screen.getByLabelText("页段定位"), { target: { value: "r1" } });
    confirm(); expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.add.mock.calls[0].slice(0, 2)).toEqual(["p1", { ...input, locator: { page: null, section: "§3.3 / §4.1", locationId: "r1", parseVersion: input.pinnedRevision } }]);
    await act(async () => finish({ projectId: "p1", id: "e1", revision: 1 }));
    expect(screen.getByRole("status").textContent).toContain("Project 1");
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
  });
  it.each([401, 403, 404, 409, 422, 503])("does not report success or retry a rejected write (%s)", async status => {
    mocks.add.mockRejectedValue(Object.assign(new Error("Rejected"), { status }));
    mount(); await open(); confirm();
    expect((await screen.findByRole("alert")).textContent).toContain("加入未确认");
    expect(screen.queryByRole("status")).toBeNull(); expect(mocks.add).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p2");
  });
  it("aborts and discards a late success after source/account access is cleared", async () => {
    let finish!: (value: unknown) => void;
    mocks.add.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    mount(); await open(); confirm(); const signal = mocks.add.mock.calls[0][2] as AbortSignal;
    act(() => clear()); expect(signal.aborted).toBe(true);
    await act(async () => finish({ projectId: "p2" }));
    expect(screen.queryByRole("status")).toBeNull(); expect(screen.queryByRole("checkbox")).toBeNull();
    await open();
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
  });
  it("keeps the project selection when it is outside the first page", async () => {
    vi.mocked(mocks.state!.api.studies).mockResolvedValue({ items: [projects[0]], offset: 0, total: 21 } as never);
    vi.mocked(mocks.state!.api.study).mockResolvedValue(projects[1] as never);
    mount(); await open();
    expect(mocks.state!.api.study).toHaveBeenCalledWith("p2", expect.any(AbortSignal));
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p2");
  });
  it("lets the user choose a valid project when the previous project was removed", async () => {
    vi.mocked(mocks.state!.api.studies).mockResolvedValue({ items: [projects[0]], offset: 0, total: 1 } as never);
    vi.mocked(mocks.state!.api.study).mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
    mocks.add.mockResolvedValue({ projectId: "p1" });
    mount(); fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("option", { name: "Project 1" });
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect(mocks.add).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p1" } });
    confirm(); await screen.findByRole("status");
    expect(mocks.add.mock.calls[0][0]).toBe("p1");
  });
  it("does not expose a write on the static site, to a guest or to a viewer", () => {
    vi.stubEnv("VITE_WORKBENCH_MODE", "disabled"); const view = mount(); expect(view.container.innerHTML).toBe("");
    vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"); mocks.state = null;
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>);
    expect(screen.getByRole("link").textContent).toContain("登录");
    mocks.state = { session: { member: { role: "viewer" } } } as WorkbenchSessionState;
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>);
    expect(screen.queryByRole("button")).toBeNull(); expect(mocks.add).not.toHaveBeenCalled(); expect(mocks.prepare).not.toHaveBeenCalled();
  });
  it("does not submit when source preparation or project loading failed", async () => {
    mocks.prepare.mockRejectedValue(new Error("版本已变化")); mount();
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("alert");
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).not.toHaveBeenCalled();
  });
});
