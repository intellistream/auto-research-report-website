// @vitest-environment node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright-core";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { openReader } from "../../scripts/tests/reader-fixture.mjs";
import { privateResearchCardFixture, privateAttemptFixture } from "./workbench-private-research-fixtures";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";
import { researchArtifactsFixture, skillRunCompletedFixture, skillRunArtifactFixture } from "./workbench-skill-runs-fixtures";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("private research / sealed Chromium", () => {
  let browser: Browser, base: string, close: () => Promise<void>;
  const results: unknown[] = [];
  const evidenceDir = process.env.PRIVATE_RESEARCH_EVIDENCE_DIR!;
  beforeAll(async () => { ({ browser, base, close } = await openReader()); await mkdir(evidenceDir, { recursive: true }); }, 30000);
  afterAll(async () => { await writeFile(path.join(evidenceDir, "results.json"), JSON.stringify({ browser: browser?.version(), results }, null, 2)); await close?.(); });
  it.each([{ width: 1440, mode: "valid" }, { width: 390, mode: "valid" }, { width: 1440, mode: "reverse" },
    { width: 1440, mode: "revoked" }, { width: 390, mode: "cancel" }, { width: 1440, mode: "disabled" }])("runs problem card through $mode at $width px", async ({ width, mode }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: width === 390 ? "dark" : "light", bypassCSP: false });
    const page = await context.newPage(); page.setDefaultTimeout(10000);
    const stamp = "2026-12-10T00:00:00Z";
    const session = { sessionId: "s1", studyId: "p1", title: "合成测试会话", memoryMode: "confirm_first", createdAt: stamp };
    const project = { id: "p1", name: "合成测试项目", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
    const run = { ...skillRunCompletedFixture, id: "problem-run", workflowVersion: "research-v2", skillKey: "problem_definition", artifacts: [{ id: "problem-artifact", revision: 2, kind: "route_card", state: "ready" }] };
    const artifact = { ...skillRunArtifactFixture, id: "problem-artifact", runId: run.id, revision: 2, kind: "route_card", state: "ready", evidenceIds: ["e1"], judgmentIds: [], markdown: "# 合成问题卡\nPRIVATE_PROBLEM_PROSE_MUST_NOT_ENTER_QUERY" };
    const source = { ...researchArtifactsFixture.evidence[2], id: "e1", sourceKey: "local_file:f1", displayName: "同名.pdf", pinnedRevision: "parse-v1", locator: privateResearchCardFixture.materials[0].locator };
    let issued: typeof privateResearchCardFixture | undefined, revoked = false, confirms = 0, manifests = 0, publicDrafts = 0, cancelled = false;
    const requests: { path: string; method: string; body: unknown }[] = [], errors: string[] = [], unexpected: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/api/**", async route => {
      const request = route.request(), p = new URL(request.url()).pathname, method = request.method(), body = request.postData() ? request.postDataJSON() : undefined;
      requests.push({ path: p, method, body }); const json = (value: unknown, status = 200) => route.fulfill({ status, json: value, headers: { "Cache-Control": "no-store" } });
      if (p === "/api/session") return json({ authenticated: true, csrf_token: "offline", expires_at: "2099-01-01T00:00:00Z", member: {
        user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null, is_admin: false,
        status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2 } });
      if (p === "/api/agent/workspace") return json({ projects: [project], sessions: [session], nextCursor: null });
      if (p === "/api/research/studies") return json({ studies: [project], total: 1, offset: 0, limit: 20 });
      if (p.endsWith("/jobs")) return json({ jobs: [], total: 0, offset: 0, limit: 20 });
      if (p === "/api/agent/sessions") return json({ sessions: [session], total: 1, hasMore: false });
      if (p === "/api/agent/sessions/s1") return json({ ...session, messages: [], turns: [] });
      if (p.endsWith("/materials")) return json({ studyId: "p1", references: [], pending: false });
      if (p.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
      if (p.endsWith("/research-cards")) return json({ sessionId: "s1", cards: [] });
      if (p.endsWith("/research-turns")) return json({ items: [{ ...run, runId: run.id, artifactRefs: run.artifacts, createdAt: 1, summary: "合成问题卡", nextAction: "read" }], cursor: null, writable: true });
      if (p === "/api/agent/local-files") return json({ files: [], total: 0, offset: 0, limit: 100 });
      if (p.endsWith("/limits")) return json({ maxFiles: 10, maxFileBytes: 1000000 });
      if (p.endsWith("/usage")) return json({ track1: { dailyGenerationLimit: 10, charged: 0, active: 0, activeJobLimit: 2 }, track2: {} });
      if (p.endsWith("/evidence")) return json({ items: [source], nextCursor: null });
      if (p.endsWith("/judgments")) return json({ items: [], nextCursor: null });
      if (p.endsWith("/mechanism-matrix")) return json({ projectId: "p1", items: [], nextCursor: null, evidenceSections: {} });
      if (p === "/api/notes/v1/items") return json({ items: [], hasMore: false, nextCursor: null });
      if (p.includes("/verification")) return json(null);
      if (p.endsWith("/export")) return route.fulfill({ contentType: "text/markdown", body: artifact.markdown, headers: { "X-Markdown-Bytes": String(Buffer.byteLength(artifact.markdown)) } });
      if (p.includes("/artifacts/")) return json(artifact);
      if (p.includes("/skill-runs/")) return json(run);
      if (p.endsWith("/material-manifests") && method === "POST") {
        manifests++; const current = { ...privateResearchCardFixture, query: body.query };
        return json({ ...materialManifestFixture, id: current.manifestId, manifest: { ...materialManifestFixture.manifest!, id: current.manifestId, query: body.query,
          materials: current.materials, receipts: current.receipts }, receipts: current.receipts, unsupported: [] }, 201);
      }
      if (p.endsWith("/private-research/cards")) {
        if (method === "GET") return json({ cards: issued ? [issued] : [] });
        if (mode === "disabled") return json({ detail: { code: "private_research_disabled" } }, 503);
        expect(body.parent).toEqual({ artifactId: artifact.id, revision: 2 });
        issued = { ...structuredClone(privateResearchCardFixture), query: "公开可检索题目", actionId: body.actionId };
        return json(issued, 201);
      }
      if (p.endsWith("/private-research/cards/private-card-1/confirm")) {
        confirms++; expect(body).toEqual({ challenge: issued!.challenge, confirmationHash: issued!.confirmationHash });
        issued = { ...issued!, runId: "private-run-1", attemptId: "private-attempt-1" };
        return json({ runId: issued.runId, attemptId: issued.attemptId, status: "approved" }, 202);
      }
      if (p.endsWith("/private-research/runs/private-run-1/cancel")) {
        cancelled = true; return json({ runId: "private-run-1", attemptId: "private-attempt-1", status: "cancelled", feeStatus: "pending_verification" });
      }
      if (p.endsWith("/private-research/runs/private-run-1/attempts/private-attempt-1")) {
        if (revoked) return json({ detail: { code: "private_research_unavailable" } }, 404);
        const result = privateAttemptFixture(issued!);
        if (mode === "reverse") { result.receipts[0] = { ...result.receipts[0], status: "failed", consumedDigest: null, consumerStage: null, reason: "response_invalid" }; result.findings = []; }
        if (mode === "cancel") return json({ runId: "private-run-1", attemptId: "private-attempt-1", status: cancelled ? "cancelled" : "running", feeStatus: "pending_verification", receipts: [], findings: [], sources: [] });
        return json(result);
      }
      if (p.endsWith("/research-drafts")) { publicDrafts++; return json({ detail: { code: "private_confirmation_conflict" } }, 409); }
      unexpected.push(p); return json({ detail: { code: "not_found" } }, 404);
    });
    try {
      await page.goto(base + "/research?project=p1&session=s1");
      await page.getByRole("button", { name: "查看成果", exact: true }).last().click();
      await page.getByRole("button", { name: "转深研草稿" }).click();
      const preview = page.getByRole("region", { name: "深度研究确认", exact: true });
      await preview.getByLabel("问题卡转深研预览").waitFor();
      expect(await preview.getByRole("textbox", { name: "研究问题" }).inputValue()).toBe("");
      await preview.getByRole("textbox", { name: "研究问题" }).fill("公开可检索题目");
      await preview.getByRole("checkbox", { name: "我已核对题目可以用于公开检索" }).check();
      await preview.getByRole("checkbox", { name: /同名.pdf/ }).check();
      await preview.getByRole("button", { name: "核对材料并生成确认卡" }).click();
      if (mode === "disabled") {
        await preview.getByRole("alert").filter({ hasText: "私有研究尚未启用" }).waitFor();
        expect(confirms).toBe(0); expect(publicDrafts).toBe(0);
        await preview.getByRole("radio", { name: /仅公开检索/ }).check();
        await preview.getByRole("button", { name: "核对材料并生成确认卡" }).click();
        await expect.poll(() => publicDrafts).toBe(1); expect(manifests).toBe(2);
      } else {
        const privateCard = page.getByRole("region", { name: "私有深研卡", exact: true }); await privateCard.waitFor();
        expect(await privateCard.getByRole("button", { name: "批准私有研究" }).isDisabled()).toBe(true);
        await privateCard.getByRole("checkbox").check();
        await privateCard.getByRole("button", { name: "批准私有研究" }).evaluate((node: HTMLButtonElement) => { node.click(); node.click(); });
        await expect.poll(() => confirms).toBe(1);
        if (mode === "cancel") {
          await privateCard.getByText("私有研究进行中").waitFor(); await privateCard.getByRole("button", { name: "取消私有研究" }).click();
          await privateCard.getByText("已取消", { exact: true }).waitFor(); expect(await privateCard.textContent()).not.toContain("已退款");
        } else {
          await privateCard.getByText("私有研究已封存（只读）").waitFor();
          expect(await privateCard.getByLabel("私有研究逐项回执").locator("li").count()).toBe(2);
          expect(await privateCard.getByRole("article").count()).toBe(mode === "reverse" ? 0 : 1);
          await page.reload(); await page.getByRole("region", { name: "私有深研卡" }).getByText("私有研究已封存（只读）").waitFor();
          expect(confirms).toBe(1);
          if (mode === "revoked") { revoked = true; await page.getByRole("button", { name: "刷新私有回执" }).click(); await page.getByText(/当前无法读取/).waitFor(); expect(await page.getByRole("region", { name: "私有深研卡" }).getByRole("article").count()).toBe(0); }
        }
        expect(publicDrafts).toBe(0);
      }
      expect(requests.filter(r => r.method === "POST" && /material-manifests|private-research/.test(r.path)).some(r => JSON.stringify(r.body).includes("PRIVATE_PROBLEM_PROSE"))).toBe(false);
      expect(unexpected).toEqual([]); expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(evidenceDir, `${width}-${mode}.png`), fullPage: true });
      results.push({ width, mode, manifests, confirms, publicDrafts, modelCalls: 0, errors: 0 });
    } finally { await context.close(); }
  }, 45000);
});
