// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WorkbenchPublicCardPicker from "./WorkbenchPublicCardPicker";
import type { PublicCardEvidence } from "../features/reader/public-card-evidence";

const mocks = vi.hoisted(() => ({ load: vi.fn(), prepare: vi.fn() }));
vi.mock("./workbench-public-card-search", async importOriginal => ({
  ...await importOriginal<typeof import("./workbench-public-card-search")>(), loadPublicCardCatalog: mocks.load,
}));
vi.mock("./public-project-evidence", () => ({ preparePublicEvidence: mocks.prepare }));

const identity = { baseSha: null, headSha: null, checkedAt: null };
const paper: PublicCardEvidence = {
  sourceKey: "card:aclgraph:p1:paper-freetoken2026", title: "FreeToken", url: "https://arxiv.org/abs/2608.16157v1",
  to: "/topics/aclgraph?view=analysis&problem=p1&card=paper-freetoken2026",
  paperIdentity: { arxivId: "2608.16157", version: 1, prKey: null, ...identity },
  readDepth: "sections", conditions: { unknownFields: [] }, limitations: ["CUDA only"], references: [],
  content: { scope: "editorial_card", paragraphs: ["带宽自适应专家缓存"], excerpts: [] },
};
const pr: PublicCardEvidence = {
  sourceKey: "card:aclgraph:p1:pr-vllm-66523", title: "提前归还预取 KV 页", url: "https://github.com/vllm-project/vllm/pull/66523",
  to: "/topics/aclgraph?view=analysis&problem=p1&card=pr-vllm-66523",
  paperIdentity: { arxivId: null, version: null, prKey: "vllm-project/vllm#66523", ...identity },
  readDepth: "metadata", conditions: { unknownFields: [] }, limitations: [], references: [],
};
const unfixed: PublicCardEvidence = {
  ...paper, sourceKey: "card:aclgraph:p1:paper-unfixed", title: "Unfixed Paper",
  paperIdentity: { arxivId: "2501.00001", version: null, prKey: null, ...identity },
};
const catalog = { version: "a".repeat(64), cards: [paper, pr, unfixed] };
const input = (card: PublicCardEvidence) => ({ sourceKey: card.sourceKey, pinnedRevision: catalog.version,
  locator: { page: null, section: null, locationId: null, parseVersion: null } });

beforeEach(() => {
  mocks.load.mockReset(); mocks.prepare.mockReset();
  mocks.load.mockResolvedValue(catalog);
  mocks.prepare.mockImplementation(async ({ card }: { card: PublicCardEvidence }) => ({ input: input(card), references: [] }));
});
afterEach(() => { cleanup(); });
function renderPicker(onAdd = vi.fn().mockResolvedValue(undefined), disabled = false) {
  const view = render(<WorkbenchPublicCardPicker disabled={disabled} onAdd={onAdd} />);
  return { view, onAdd };
}
async function ready() {
  const picker = screen.getByRole("group", { name: "公开论文与 PR 卡" });
  await within(picker).findByRole("checkbox", { name: /FreeToken/ });
  return picker;
}

describe("public card picker in the evidence basket", () => {
  it("searches paper and PR cards, disables unfixed arXiv papers and pins the chosen card", async () => {
    const { onAdd } = renderPicker();
    const picker = await ready();
    const search = within(picker).getByRole("searchbox", { name: "搜索公开论文或 PR 卡" });
    expect((within(picker).getByRole("checkbox", { name: /Unfixed Paper/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(search, { target: { value: "66523" } });
    expect(within(picker).getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "vllm-project/vllm" } });
    fireEvent.click(within(picker).getByRole("checkbox", { name: /提前归还预取 KV 页/ }));
    fireEvent.change(search, { target: { value: "freetoken" } });
    expect(within(picker).getByRole("checkbox", { name: /FreeToken/ })).toBeTruthy();
    fireEvent.click(within(picker).getByRole("checkbox", { name: /FreeToken/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "加入证据（2）" }));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(2));
    expect(mocks.prepare.mock.calls.map(call => call[0])).toEqual([
      { kind: "topic", card: paper }, { kind: "topic", card: pr },
    ]);
    expect(onAdd.mock.calls.map(call => call[0])).toEqual([input(paper), input(pr)]);
    await within(picker).findByText("已加入 2 项，版本已固定");
    expect((within(picker).getByRole("checkbox", { name: /FreeToken/ }) as HTMLInputElement).checked).toBe(false);
  });
  it("keeps the selection and reports the concrete error when a card cannot be added", async () => {
    const onAdd = vi.fn().mockRejectedValue(new Error("version_conflict"));
    renderPicker(onAdd);
    const picker = await ready();
    fireEvent.click(within(picker).getByRole("checkbox", { name: /FreeToken/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "加入证据（1）" }));
    expect((await within(picker).findByRole("alert")).textContent).toContain("加入未完成：version_conflict");
    expect(within(picker).queryByText(/已加入/)).toBeNull();
    expect((within(picker).getByRole("checkbox", { name: /FreeToken/ }) as HTMLInputElement).checked).toBe(true);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });
  it("shows a retryable catalog failure and blocks selection while disabled", async () => {
    mocks.load.mockRejectedValueOnce(new Error("公开论文目录暂不可用"));
    mocks.load.mockResolvedValueOnce(catalog);
    const { onAdd } = renderPicker();
    const picker = screen.getByRole("group", { name: "公开论文与 PR 卡" });
    fireEvent.click(await within(picker).findByRole("button", { name: "重新读取" }));
    await ready();
    expect((within(picker).getByRole("checkbox", { name: /FreeToken/ }) as HTMLInputElement).disabled).toBe(false);
    cleanup();
    renderPicker(onAdd, true);
    const disabled = await ready();
    expect((within(disabled).getByRole("checkbox", { name: /FreeToken/ }) as HTMLInputElement).disabled).toBe(true);
    expect((within(disabled).getByRole("button", { name: /加入证据/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
