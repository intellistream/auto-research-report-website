// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HashRouter, Route, Routes, useLocation } from "react-router-dom";
import SiteLayout from "../shell/SiteLayout";
import AuthLoginPage from "./AuthLoginPage";
import ResearchWorkbench from "./ResearchWorkbench";
import { WorkbenchSessionProvider } from "./WorkbenchSession";
import { parseMember, WorkbenchApi, type Member, type Session } from "./workbench-api";

const member: Member = { user_id: "local-admin", auth_provider: "local", auth_kind: "local", github_id: null, github_login: null, username: "IntelliStream", display_name: "IntelliStream", is_admin: true, status: "active", daily_generation_limit: 5, active_job_limit: 1 };
const session: Session = { authenticated: true, member, csrf_token: "test-csrf", expires_at: "2099-01-01T00:00:00Z" };
const github = { ...member, auth_provider: "github", auth_kind: "github", github_id: 123, github_login: "octocat", username: "octocat", display_name: "octocat" };
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
const anonymous = () => json({ detail: { code: "authentication_required" } }, 401);
let fetcher: ReturnType<typeof vi.fn>, authenticated: boolean;
let authReply: () => Response | Promise<Response>;

beforeEach(() => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  vi.stubEnv("VITE_WORKBENCH_ORIGIN", "");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  authenticated = false;
  authReply = () => { authenticated = true; return json(session); };
  fetcher = vi.fn(async (path: string) => {
    if (path === "/api/session") return authenticated ? json(session) : anonymous();
    if (path === "/auth/local/login") return authReply();
    if (path.startsWith("/api/admin/members?")) return json({ members: [member], next_offset: null });
    if (path.startsWith("/api/research/conversations?")) return json({ conversations: [], total: 0, limit: 20, offset: 0 });
    if (path.startsWith("/api/research/studies?")) return json({ studies: [], total: 0, limit: 20, offset: 0 });
    if (path === "/api/research/usage") return json({ accepted: 0, charged: 0, refunded: 0, succeeded: 0, failed: 0, active: 0, dailyGenerationLimit: 5, activeJobLimit: 1 });
    throw new Error("Unexpected controlled endpoint: " + path);
  });
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

function Location() { const location = useLocation(); return <output data-testid="location">{location.pathname + location.search}</output>; }
function show(path = "/login?next=%2Fresearch%2Fadmin") {
  window.location.hash = "#" + path;
  return render(<HashRouter><WorkbenchSessionProvider><SiteLayout days={[]}><Location /><Routes>
    <Route path="/login" element={<AuthLoginPage />} />
    <Route path="/research" element={<ResearchWorkbench />} />
    <Route path="/research/admin" element={<ResearchWorkbench />} />
  </Routes></SiteLayout></WorkbenchSessionProvider></HashRouter>);
}
async function ready() {
  const button = await screen.findByRole("button", { name: "登录" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  return button;
}
function fill(password = "controlled-test-password") {
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: member.username } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: password } });
}

describe("unified local administrator login", () => {
  it("renders the accessible local login form and GitHub option at #/login", async () => {
    show(); await ready();
    expect(screen.getByRole("form", { name: "用户名密码登录" })).toBeTruthy();
    expect(screen.getByLabelText("用户名").getAttribute("autocomplete")).toBe("username");
    expect(screen.getByLabelText("密码").getAttribute("autocomplete")).toBe("current-password");
    expect(screen.getByLabelText("密码").getAttribute("type")).toBe("password");
    expect(screen.getByRole("link", { name: "使用 GitHub 账号登录" }).getAttribute("href")).toContain("/auth/github/login?");
    expect(screen.queryByText("管理员本地账密登录")).toBeNull();
  });

  it.each(["/research", "/research/admin"])("links %s to unified login without the legacy drawer", async path => {
    show(path);
    const login = await screen.findByRole("link", { name: "前往登录" });
    expect(login.getAttribute("href")).toBe("#/login?next=" + encodeURIComponent(path));
    expect(screen.queryByText("管理员本地账密登录")).toBeNull();
    expect(screen.queryByLabelText("管理员用户名")).toBeNull();
    expect(screen.queryByRole("form", { name: "用户名密码登录" })).toBeNull();
    fireEvent.click(login); await ready();
    expect(window.location.hash).toBe("#/login?next=" + encodeURIComponent(path));
  });

  it.each([["regular", "controlled-test-password"], ["200-character CLI", "A9_-x".repeat(40)]])("logs IntelliStream in with a %s password and opens local admin access", async (_kind, password) => {
    show(); const button = await ready();
    expect(screen.getByLabelText("密码").getAttribute("maxlength")).toBeNull();
    fill(password); fireEvent.click(button);
    await waitFor(() => expect(window.location.hash).toBe("#/research/admin"));
    const row = within(await screen.findByTestId("member-row-" + member.user_id));
    expect(row.getByText("本地账号")).toBeTruthy();
    expect(row.getByText(member.username)).toBeTruthy();
    expect(row.queryByText(/GitHub ID/)).toBeNull();
    expect(document.body.textContent).not.toContain("GitHub ID null");
    expect(document.querySelector('a[href*="null"]')).toBeNull();
    expect(screen.queryByText("管理员本地账密登录")).toBeNull();
    expect(screen.queryByRole("form", { name: "用户名密码登录" })).toBeNull();
    const requests = fetcher.mock.calls.filter(([path]) => path === "/auth/local/login");
    expect(requests).toHaveLength(1);
    expect(requests[0][1]).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error" });
    expect(requests[0][1].headers).toEqual({ "Content-Type": "application/json" });
    expect(requests[0][1].headers["X-CSRF-Token"]).toBeUndefined();
    expect(JSON.parse(requests[0][1].body)).toEqual({ username: member.username, password });
    expect(fetcher.mock.calls.every(([path]) => path.startsWith("/"))).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "返回我的研究" }));
    await screen.findByText("还没有对话");
    expect(window.location.hash).toBe("#/research");
    expect(screen.queryByText("管理员本地账密登录")).toBeNull();
  });

  it.each([
    [401, "invalid_credentials", undefined, "用户名或密码不正确，请重新输入。"],
    [429, "rate_limited", "37", "操作过于频繁，请稍后重试。 请在 37 秒后重试。"],
    [429, "rate_limited", "Sun, 29 Nov 2026 00:00:37 GMT", "操作过于频繁，请稍后重试。 请在 37 秒后重试。"],
    [429, "rate_limited", undefined, "操作过于频繁，请稍后重试。"],
    [429, "rate_limited", "tomorrow", "操作过于频繁，请稍后重试。"],
    [429, "rate_limited", "-1", "操作过于频繁，请稍后重试。"],
    [429, "rate_limited", "99999999999999999999", "操作过于频繁，请稍后重试。"],
    [503, "auth_unavailable", undefined, "登录服务尚未配置完成，请联系管理员。"],
  ] as const)("shows safe inline feedback for %s/%s with Retry-After %s", async (status, code, retry, message) => {
    authReply = () => json({ detail: { code, message: "unsafe server text token=SECRET" } }, status, retry === undefined ? {} : { "Retry-After": retry });
    show(); const button = await ready(); fill(); fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(screen.getByTestId("location").textContent).toBe("/login?next=%2Fresearch%2Fadmin");
    expect(screen.getByRole("link", { name: "使用 GitHub 账号登录" })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/unsafe server text|SECRET/);
    await ready();
  });

  it("keeps successful local admin login after an older anonymous refresh finishes", async () => {
    show(); const button = await ready(); fill();
    let finish!: (value: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(button);
    await screen.findByTestId("member-row-" + member.user_id);
    await act(async () => { finish(anonymous()); });
    expect(window.location.hash).toBe("#/research/admin");
    expect(screen.getByTestId("member-row-" + member.user_id)).toBeTruthy();
  });
});

describe("local login API and member identity boundaries", () => {
  it("accepts null GitHub fields only for a local member with a username", () => {
    expect(parseMember(member)).toMatchObject({ auth_provider: "local", auth_kind: "local", github_id: null, github_login: null, username: member.username });
  });
  it.each([1, Number.MAX_SAFE_INTEGER])("accepts positive GitHub ID %s for a GitHub member", github_id => {
    expect(parseMember({ ...github, github_id })).toMatchObject({ auth_provider: "github", auth_kind: "github", github_id });
  });
  it.each([null, 0, -1, "123", 1.5, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid GitHub member ID %s", github_id => {
    expect(() => parseMember({ ...github, github_id })).toThrowError(expect.objectContaining({ code: "invalid_response" }));
  });
  it.each([0, 1, "123", undefined])("rejects non-null GitHub ID %s on a local member", github_id => {
    expect(() => parseMember({ ...member, github_id })).toThrowError(expect.objectContaining({ code: "invalid_response" }));
  });
  it.each(["IntelliStream", "", undefined])("requires strictly null GitHub login on a local member (%s)", github_login => {
    expect(() => parseMember({ ...member, github_login })).toThrowError(expect.objectContaining({ code: "invalid_response" }));
  });
  it.each(["", undefined, "bad/name"])("rejects invalid local username %s", username => {
    expect(() => parseMember({ ...member, username })).toThrowError(expect.objectContaining({ code: "invalid_response" }));
  });
  it("infers both provider fields for a legacy GitHub identity", () => {
    const { auth_provider, auth_kind, ...legacy } = github;
    expect(parseMember(legacy)).toMatchObject({ auth_provider, auth_kind });
  });
  it("handles network errors without invalidating a session", async () => {
    fetcher.mockRejectedValue(new TypeError("controlled network failure token=SECRET"));
    const api = new WorkbenchApi(), rejected = vi.fn(); api.onSessionRejected = rejected;
    await expect(api.localLogin(member.username, "controlled-test-password")).rejects.toMatchObject({ code: "network_error", message: expect.stringMatching(/网络|连接/) });
    expect(rejected).not.toHaveBeenCalled();
  });
});
