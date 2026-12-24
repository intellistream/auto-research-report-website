// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import archivedIndex from "../../../public/group-research/index.json";
import archivedBundle from "../../../public/group-research/versions/02168a73bd33f8eae8f307f7984c859e0ada7e9c9f32727847c8a899e5b468c7/bundle.json";
import GroupMods from "../../pages/GroupMods";

vi.mock("./data", async importOriginal => ({
  ...await importOriginal<typeof import("./data")>(),
  useGroupData: (snapshot: string | null) => ({
    bundle: snapshot === null || snapshot === archivedBundle.payloadSha256 ? archivedBundle : undefined,
    index: archivedIndex,
  }),
}));

const originalScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

beforeEach(() => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalScroll) Object.defineProperty(Element.prototype, "scrollIntoView", originalScroll);
  else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

function open(url: string) {
  const router = createMemoryRouter([{ path: "/group-mods/*", element: <GroupMods /> }], { initialEntries: [url] });
  render(<RouterProvider router={router} />);
  return router;
}

describe("research questions in the current MOD directory", () => {
  it("renders a pinned directory with its original archive navigation", async () => {
    const router = open("/group-mods?snapshot=" + archivedBundle.payloadSha256);
    await screen.findByRole("heading", { level: 1 });
    expect(document.querySelector("[data-public-reader-version]")?.getAttribute("data-public-reader-version")).toBe(archivedBundle.payloadSha256);
    expect(new URLSearchParams(router.state.location.search).get("snapshot")).toBe(archivedBundle.payloadSha256);
  });

  it("restores all active filters after following a research question to a different MOD", async () => {
    const state = new URLSearchParams({
      search: "BidKV", team: "ours", view: "research-community", comparison: "direct", category: "请求路由与调度",
    });
    const router = open("/group-mods?" + state);
    fireEvent.click(screen.getByRole("link", { name: "后续研究问题" }));
    fireEvent.click(await screen.findByRole("link", { name: "KV 缓存量化" }));
    await screen.findByRole("article");
    expect(new URLSearchParams(router.state.location.search).get("researchMod")).toBe("quantized-kv-cache-migration");
    fireEvent.click(screen.getByRole("link", { name: "返回 MOD 目录与筛选" }));
    expect(Object.fromEntries(new URLSearchParams(router.state.location.search))).toEqual(Object.fromEntries(state));
    expect(screen.getByDisplayValue("BidKV")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("shows the updated quantization question and keeps the original available in its dated snapshot", async () => {
    const router = open("/group-mods/questions?question=q-quant-profile");
    fireEvent.click(await screen.findByRole("link", { name: "查看历史问题记录" }));
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("snapshot")).toBe(archivedBundle.payloadSha256);
    expect(params.get("question")).toBe("q-quant-profile");
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(document.getElementById("q-quant-profile")).toBeTruthy());
    await waitFor(() => expect(document.activeElement?.id).toBe("q-quant-profile"));
  });
});
