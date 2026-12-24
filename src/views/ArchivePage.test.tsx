// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import ArchivePage from "./ArchivePage";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function Location() {
  const { pathname, search, hash } = useLocation();
  return <span data-testid="location">{pathname}{search}{hash}</span>;
}

function archive(entry = "/reports?repo=ascend", mode = "enabled", lookup = vi.fn()) {
  vi.stubEnv("VITE_WORKBENCH_MODE", mode);
  vi.stubGlobal("fetch", vi.fn(async (url, init) => url === "/api/reader/lookup"
    ? lookup(JSON.parse(init.body), init) : Response.json({ entries: [] })));
  render(<MemoryRouter initialEntries={[entry]}>
    <ArchivePage catalog={{ schemaVersion: 1, days: {} }} days={[]} />
    <Location />
  </MemoryRouter>);
  return lookup;
}
const address = () => screen.getByTestId("location").textContent;
const toggle = () => screen.getByRole("button", { name: "MCP 接入" });
const tab = (name: string) => screen.getByRole("tab", { name });

it("keeps the public mirror independent of the workbench lookup service", () => {
  archive("/reports#mcp", "public");
  expect(screen.queryByRole("button", { name: "MCP 接入" })).toBeNull();
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.getByRole("button", { name: "筛选" })).toBeTruthy();
});

it("opens inside the directory without dropping query or filters, then restores focus on Escape", async () => {
  const lookup = archive("/reports?repo=ascend&q=prefill");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle());
  await screen.findByRole("region", { name: "MCP 接入" });
  expect(address()).toBe("/reports?repo=ascend&q=prefill#mcp");
  expect((screen.getByLabelText("搜索日报") as HTMLInputElement).value).toBe("prefill");
  fireEvent.keyDown(tab("接入指南"), { key: "ArrowRight" });
  await waitFor(() => expect(address()).toBe("/reports?repo=ascend&q=prefill#lookup"));
  expect(document.activeElement).toBe(tab("在线试用"));
  fireEvent.click(screen.getByRole("button", { name: "移除vLLM Ascend" }));
  await waitFor(() => expect(address()).toBe("/reports?q=prefill#lookup"));
  fireEvent.keyDown(tab("在线试用"), { key: "Escape" });
  await waitFor(() => expect(toggle().getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggle());
  expect(address()).toBe("/reports?q=prefill");
  expect(lookup).not.toHaveBeenCalled();
});

it("opens deep links, downloads the script and copies matching client settings", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
  archive("/reports#mcp");
  const link = screen.getByRole("link", { name: "下载脚本" });
  expect(link.getAttribute("href")).toBe("/api/reader/lookup/stdio");
  const script = link.getAttribute("download");
  fireEvent.click(screen.getByRole("button", { name: "复制配置" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  expect(JSON.parse(writeText.mock.calls[0][0]).mcpServers["sage-daily"]).toEqual({
    command: "uv", args: ["run", "--no-project", "--script", "/absolute/path/" + script],
  });
  fireEvent.click(tab("调用参数"));
  const call = await screen.findByLabelText("MCP 调用参数");
  expect(JSON.parse(call.textContent!)).toEqual({
    name: "sage_lookup", arguments: { keywords: "chunked prefill", scope: "ascend", limit: 1 },
  });
  fireEvent.click(screen.getByRole("button", { name: "收起 MCP 接入" }));
  await waitFor(() => expect(address()).toBe("/reports"));
});

it("keeps previews explicit, treats excerpts as data and preserves input after an error", async () => {
  const lookup = vi.fn()
    .mockResolvedValueOnce(Response.json({}, { status: 422 }))
    .mockResolvedValueOnce(Response.json({ latest_report_day: "2026-12-20", partial: false, sources: [{
      report_day: "2026-12-18", id: "paper:2601.01234", url: "javascript:alert(1)",
      title: "<script>bad()</script>", excerpts: ["<img src=x>"],
    }] }));
  archive("/reports?repo=ascend#lookup", "enabled", lookup);
  const search = within(screen.getByRole("search", { name: "试用日报检索" }));
  const input = search.getByRole("searchbox") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "kv cache" } });
  fireEvent.change(search.getByRole("combobox"), { target: { value: "papers" } });
  expect(lookup).not.toHaveBeenCalled();
  fireEvent.submit(input.form!);
  await screen.findByText(/1–8 个关键词/);
  expect(input.value).toBe("kv cache");
  fireEvent.submit(input.form!);
  fireEvent.click(await screen.findByText("<script>bad()</script>"));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls[1][0]).toEqual({ keywords: "kv cache", scope: "papers", limit: 3 });
  expect(lookup.mock.calls[1][1]).toMatchObject({ method: "POST", credentials: "omit" });
  expect(screen.getByText("<img src=x>")).toBeTruthy();
  expect(document.querySelector(".mcp-result :is(script, img), .mcp-result a[href^='javascript:']")).toBeNull();
  expect(screen.getByRole("link", { name: "2026-12-18 日报" }).getAttribute("href")).toBe("/reports/2026-12-18");
  expect(address()).toBe("/reports?repo=ascend#lookup");
});
