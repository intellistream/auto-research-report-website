// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
function cards(count = 2) {
  return <MemoryRouter>{["P1", "P2", "P3"].slice(0, count).map(number => <section key={number} aria-label={number}>
    <PublicProjectEvidenceEntry target={{ ...target, number }} />
  </section>)}</MemoryRouter>;
}
function mountCards(count = 2) { return render(cards(count)); }
async function openCard(number: string) {
  const card = within(screen.getByRole("region", { name: number }));
  fireEvent.click(card.getByRole("button", { name: "加入研究项目" }));
  await waitFor(() => expect((card.getByLabelText("研究项目") as HTMLSelectElement).disabled).toBe(false));
  return card;
}
beforeEach(() => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"); mocks.add.mockReset(); mocks.prepare.mockReset();
  mocks.prepare.mockResolvedValue({ input, references: [{ refId: "r1", section: "§3.3 / §4.1" }] });
  mocks.state = { api: { studies: vi.fn().mockResolvedValue({ items: projects, offset: 0, total: 2 }), study: vi.fn() },
    session: { member: { user_id: "owner", authz_version: 1, role: "researcher" }, expires_at: "2099-01-01T00:00:00Z" },
    sessionValidation: { loginGeneration: 1 }, research: { path: "/research?project=p2" },
    onClearMemory: (() => {
      const listeners = new Set<() => void>();
      clear = () => { for (const listener of listeners) listener(); };
      return (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
    })(),
  } as unknown as WorkbenchSessionState;
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });
async function open() { fireEvent.click(screen.getByRole("button", { name: "加入研究项目" })); await screen.findByRole("option", { name: "Project 2" }); }
function confirm() { fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: "确认加入" })); }

describe("project preference selection order", () => {
  it.each([201, 403, 404, 503].flatMap(status => ["p1", "p2", ""].map(newer => ({ status, newer }))))(
    "keeps the latest explicit '$newer' selection after an older p2 write returns $status in the original three-card order", async ({ status, newer }) => {
      mocks.state!.research.path = "/research";
      let succeed!: (value: unknown) => void, fail!: (reason: unknown) => void;
      mocks.add.mockImplementationOnce(() => new Promise((resolve, reject) => { succeed = resolve; fail = reject; }));
      mountCards(3); const first = await openCard("P1");
      fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p2" } });
      fireEvent.click(first.getByRole("checkbox"));
      fireEvent.click(first.getByRole("button", { name: "确认加入" }));
      const second = await openCard("P2");
      if (newer === "p2") fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p1" } });
      fireEvent.change(second.getByLabelText("研究项目"), { target: { value: newer } });
      fireEvent.click(second.getByRole("checkbox"));
      const third = await openCard("P3");
      expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(newer);
      expect((third.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      fireEvent.click(third.getByRole("button", { name: "加入研究项目" }));
      await act(async () => status === 201 ? succeed({ projectId: "p2" }) : fail(Object.assign(new Error("rejected"), { status })));
      if (status === 201) expect(first.getByRole("status").textContent).toContain("Project 2");
      else expect(first.getByRole("alert")).toBeTruthy();
      expect((first.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      expect((second.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(newer);
      expect((second.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
      await openCard("P3");
      expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(newer);
      expect((third.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      expect((third.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(second.getByRole("button", { name: "加入研究项目" }));
      await openCard("P2");
      expect((second.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      expect(mocks.add).toHaveBeenCalledTimes(1);
    },
  );
  it.each([200, 403, 404, 503].flatMap(status => ["p1", "p2", ""].map(newer => ({ status, newer }))))(
    "keeps the latest explicit '$newer' selection after an older p2 refresh returns $status", async ({ status, newer }) => {
      mocks.state!.research.path = "/research";
      mountCards(3); const first = await openCard("P1");
      fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p2" } });
      fireEvent.click(first.getByRole("checkbox"));
      fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
      vi.mocked(mocks.state!.api.studies).mockResolvedValueOnce({ items: [projects[0]], offset: 0, total: 1 } as never);
      let succeed!: () => void, fail!: (reason: unknown) => void;
      vi.mocked(mocks.state!.api.study).mockImplementationOnce(() => new Promise((resolve, reject) => { succeed = () => resolve(projects[1] as never); fail = reject; }));
      fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
      await waitFor(() => expect(mocks.state!.api.study).toHaveBeenCalledTimes(1));
      const second = await openCard("P2");
      if (newer === "p2") fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p1" } });
      fireEvent.change(second.getByLabelText("研究项目"), { target: { value: newer } });
      const third = await openCard("P3");
      expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(newer);
      fireEvent.click(third.getByRole("button", { name: "加入研究项目" }));
      await act(async () => status === 200 ? succeed() : fail(Object.assign(new Error("unavailable"), { status })));
      expect((first.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      await openCard("P3");
      expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(newer);
      expect((third.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      expect(mocks.add).not.toHaveBeenCalled();
    },
  );
  it("does not let an older explicit choice clear a newer same-project choice even when its refresh starts later", async () => {
    mountCards(3); const first = await openCard("P1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
    const second = await openCard("P2");
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p2" } });
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p1" } });
    vi.mocked(mocks.state!.api.studies).mockResolvedValueOnce({ items: [projects[1]], offset: 0, total: 1 } as never);
    vi.mocked(mocks.state!.api.study).mockRejectedValueOnce(Object.assign(new Error("old lookup"), { status: 404 }));
    fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
    await first.findByRole("alert");
    expect((first.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    const third = await openCard("P3");
    expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it.each([201, 503])("does not publish an old account's delayed %s result into another account's newer selection", async status => {
    let succeed!: (value: unknown) => void, fail!: (reason: unknown) => void;
    mocks.add.mockImplementationOnce(() => new Promise((resolve, reject) => { succeed = resolve; fail = reject; }));
    const view = mountCards(3), first = await openCard("P1");
    fireEvent.click(first.getByRole("checkbox"));
    fireEvent.click(first.getByRole("button", { name: "确认加入" }));
    const signal = mocks.add.mock.calls[0][2] as AbortSignal;
    mocks.state!.session!.member.user_id = "other";
    view.rerender(cards(3)); expect(signal.aborted).toBe(true);
    const second = await openCard("P2");
    expect((second.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p1" } });
    const third = await openCard("P3");
    fireEvent.click(third.getByRole("button", { name: "加入研究项目" }));
    await act(async () => status === 201 ? succeed({ projectId: "p2" }) : fail(new Error("old account failure")));
    await openCard("P3");
    expect((third.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    expect((third.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(first.queryByRole("status")).toBeNull();
    expect(first.queryByRole("alert")).toBeNull();
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });
});

describe("public card to project authorization", () => {
  it("uses the latest project when another already mounted card is first opened, without sharing consent or writing", async () => {
    mocks.state!.research.path = "/research";
    mocks.add.mockResolvedValue({ projectId: "p1" });
    mountCards(); const first = await openCard("P1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(first.getByRole("checkbox"));
    fireEvent.click(first.getByRole("button", { name: "确认加入" }));
    await first.findByRole("status");
    const second = await openCard("P2");
    expect((second.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    expect((second.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect((second.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });
  it("preserves this card's explicit project when another card changes the preference, but clears consent on collapse", async () => {
    mountCards(); const first = await openCard("P1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(first.getByRole("checkbox"));
    fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
    const second = await openCard("P2");
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p2" } });
    await openCard("P1");
    expect((first.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    expect((first.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect((first.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("follows the latest preference on reopening an unchosen card and honors an explicit empty choice", async () => {
    mountCards(); const first = await openCard("P1");
    fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
    const second = await openCard("P2");
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p1" } });
    await openCard("P1");
    expect((first.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "" } });
    fireEvent.click(first.getByRole("button", { name: "加入研究项目" }));
    fireEvent.change(second.getByLabelText("研究项目"), { target: { value: "p2" } });
    await openCard("P1");
    expect((first.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it.each(["account", "authorization", "login"])("does not reuse a project preference or consent after %s changes on the same API", async change => {
    const view = mount(); await open();
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("checkbox"));
    if (change === "account") mocks.state!.session!.member.user_id = "other";
    else if (change === "authorization") mocks.state!.session!.member.authz_version = 2;
    else mocks.state!.sessionValidation.loginGeneration = 2;
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>);
    await open();
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it.each([403, 404])("drops an unavailable inherited project (%s) without reviving it from the research URL", async status => {
    const view = mount(); await open();
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p2" } });
    view.unmount();
    vi.mocked(mocks.state!.api.studies).mockResolvedValue({ items: [projects[0]], offset: 0, total: 1 } as never);
    vi.mocked(mocks.state!.api.study).mockRejectedValue(Object.assign(new Error("unavailable"), { status }));
    const next = mount(); fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("alert");
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    next.unmount(); mount();
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("option", { name: "Project 1" });
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect(mocks.state!.api.study).toHaveBeenCalledTimes(1);
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("clears consent on project and reference changes, and requires a new confirmation after blocked access", async () => {
    const view = mount(); await open();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p1" } });
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("页段定位"), { target: { value: "r1" } });
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    mocks.state!.checkError = "Access check failed";
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>);
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    mocks.state!.checkError = "";
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={target} /></MemoryRouter>);
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it.each([403, 404])("revalidates an explicit project on reopening after its access is revoked (%s)", async status => {
    mount(); await open();
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    vi.mocked(mocks.state!.api.studies).mockResolvedValue({ items: [projects[1]], offset: 0, total: 1 } as never);
    vi.mocked(mocks.state!.api.study).mockRejectedValue(Object.assign(new Error("revoked"), { status }));
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("alert");
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    fireEvent.change(screen.getByLabelText("研究项目"), { target: { value: "p2" } });
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it.each(["account", "source"])("aborts a pending write and ignores its late success after the %s changes", async change => {
    let finish!: (value: unknown) => void;
    mocks.add.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const view = mount(); await open(); confirm();
    const signal = mocks.add.mock.calls[0][2] as AbortSignal;
    if (change === "account") mocks.state!.session!.member.user_id = "other";
    view.rerender(<MemoryRouter><PublicProjectEvidenceEntry target={change === "source" ? { ...target, number: "P2" } : target} /></MemoryRouter>);
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ projectId: "p2" }));
    expect(screen.queryByRole("status")).toBeNull();
    await open();
    expect((screen.getByLabelText("研究项目") as HTMLSelectElement).value).toBe(change === "account" ? "" : "p2");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });
  it("clears every mounted card on access invalidation, aborting pending reads and discarding their late results", async () => {
    mountCards(); const first = await openCard("P1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p1" } });
    fireEvent.click(first.getByRole("checkbox"));
    let finish!: () => void;
    vi.mocked(mocks.state!.api.studies).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ items: projects, offset: 0, total: 2 } as never); }));
    const second = within(screen.getByRole("region", { name: "P2" }));
    fireEvent.click(second.getByRole("button", { name: "加入研究项目" }));
    const signal = vi.mocked(mocks.state!.api.studies).mock.calls[1][2] as AbortSignal;
    act(() => clear()); expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(screen.queryByRole("checkbox")).toBeNull();
    await openCard("P1"); await openCard("P2");
    for (const card of [first, second]) {
      expect((card.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
      expect((card.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    }
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("keeps a newer valid preference when another card's older project lookup fails", async () => {
    mountCards(); const first = await openCard("P1");
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p2" } });
    vi.mocked(mocks.state!.api.studies).mockResolvedValueOnce({ items: [projects[0]], offset: 0, total: 1 } as never);
    let fail!: (reason: unknown) => void;
    vi.mocked(mocks.state!.api.study).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const second = within(screen.getByRole("region", { name: "P2" }));
    fireEvent.click(second.getByRole("button", { name: "加入研究项目" }));
    await waitFor(() => expect(mocks.state!.api.study).toHaveBeenCalledTimes(1));
    fireEvent.change(first.getByLabelText("研究项目"), { target: { value: "p1" } });
    await act(async () => fail(Object.assign(new Error("removed"), { status: 404 })));
    expect((second.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("");
    fireEvent.click(second.getByRole("button", { name: "加入研究项目" }));
    await openCard("P2");
    expect((second.getByLabelText("研究项目") as HTMLSelectElement).value).toBe("p1");
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("does not authorize a stale project list after reopening fails", async () => {
    mount(); await open();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    vi.mocked(mocks.state!.api.studies).mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "加入研究项目" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("checkbox"));
    expect((screen.getByRole("button", { name: "确认加入" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.add).not.toHaveBeenCalled();
  });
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
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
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
