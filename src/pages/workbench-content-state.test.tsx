// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchContentState, { contentFailure } from "./WorkbenchContentState";
import WorkbenchReportPanel from "./WorkbenchReportPanel";
import { WorkbenchApi, WorkbenchError } from "./workbench-api";

afterEach(cleanup);
describe("content read failures use actual status without inferring resource ownership", () => {
  it("offers login for an expired session", () => {
    render(<WorkbenchContentState failure={contentFailure(new WorkbenchError("private diagnostic", "session_expired", 401))} onRetry={vi.fn()} />);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("link", { name: "重新登录" }).getAttribute("href")).toContain("/login");
    expect(screen.queryByRole("button")).toBeNull(); expect(document.body.textContent).not.toContain("private diagnostic");
  });
  it("does not disclose ownership or deletion through 404s", () => {
    const missing = contentFailure({ status: 404 });
    expect(missing.kind).toBe("missing");
    for (const code of ["not_found", "unknown_owner", "report_deleted"]) {
      expect(contentFailure(new WorkbenchError("private diagnostic", code, 404))).toEqual(missing);
    }
    render(<WorkbenchContentState failure={missing} onRetry={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain(missing.message);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("keeps archived reports distinct from missing content", () => {
    const archived = contentFailure({ status: 410 });
    expect(archived.kind).toBe("archived");
    for (const code of ["source_deleted", "report_archived", "source_archived"]) {
      expect(contentFailure({ code })).toEqual(archived);
    }
    render(<WorkbenchContentState failure={archived} onRetry={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain(archived.message);
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("allows retrying transient reads", () => {
    const retry = vi.fn();
    const failure = contentFailure(new TypeError("Failed to fetch"));
    expect(failure.kind).toBe("retry");
    expect(contentFailure({ status: 503 })).toEqual(failure);
    render(<WorkbenchContentState failure={failure} onRetry={retry} />);
    expect(screen.getByRole("alert").textContent).not.toContain("Failed to fetch");
    fireEvent.click(screen.getByRole("button", { name: "重新读取记录" }));
    expect(retry).toHaveBeenCalledOnce();
  });
  it.each([404, 410, 401, 500])("keeps report-panel retry actions consistent for HTTP %s", status => {
    render(<WorkbenchReportPanel api={new WorkbenchApi()} available jobId="demo-report" context="演示" error={contentFailure({ status })} onClose={vi.fn()} onRetry={vi.fn()} />);
    expect(!!screen.queryByRole("button", { name: "重新读取记录" })).toBe(status === 500);
  });
});
