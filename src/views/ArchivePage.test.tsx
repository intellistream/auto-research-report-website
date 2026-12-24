// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import ArchivePage from "./ArchivePage";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["enabled", "public"])("offers the same-origin MCP guide only on the workbench (%s)", mode => {
  vi.stubEnv("VITE_WORKBENCH_MODE", mode);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [] })));
  render(<MemoryRouter initialEntries={["/reports?repo=ascend"]}>
    <ArchivePage catalog={{ schemaVersion: 1, days: {} }} days={[]} />
  </MemoryRouter>);
  const link = screen.queryByRole("link", { name: "MCP 接入" });
  if (mode === "enabled") {
    expect(link?.getAttribute("href")).toBe("/api/reader/lookup#mcp");
  } else {
    expect(link).toBeNull();
  }
  expect(screen.getByRole("button", { name: "筛选" })).toBeTruthy();
});
