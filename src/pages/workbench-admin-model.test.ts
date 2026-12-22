import { describe, expect, it } from "vitest";
import {
  auditActions, auditAction, auditActor, auditResult, auditTarget, auditFilterValues,
  emptyAuditFilters, beijingDay, durationText, identityText, queueOrder, systemEvent,
} from "./workbench-admin-model";

describe("audit identity and outcomes", () => {
  it("separates the authenticated actor from the target for both login providers", () => {
    const local = { action: "auth.local.login", actorUserId: "a", actorUsername: "Alice.dev_1",
      targetUserId: "b", targetUsername: "Bob.dev_2" };
    expect(auditActor(local)).toBe(local.actorUsername);
    expect(auditTarget(local).member).toBe(local.targetUsername);
    expect(auditFilterValues({ ...emptyAuditFilters, actor: local.actorUsername, target: local.targetUsername }))
      .toMatchObject({ actor: local.actorUsername, target: local.targetUsername });
    const member = { ...local, action: "member.update", actorGithubLogin: "admin", targetGithubLogin: "target" };
    expect(auditActor(member)).toBe("@admin");
    expect(auditTarget(member).member).toBe("@target");
    expect(auditTarget({ action: "member.update", userId: "admin" }).member).toBeUndefined();
    expect(identityText(undefined, "unbound-name")).toBe(identityText());
    expect(identityText("stable-id")).toContain("stable-id");
    expect(() => auditFilterValues({ ...emptyAuditFilters, actor: "bad/name" })).toThrow();
  });

  it("round-trips supported actions and rejects unknown filters without echoing raw input", () => {
    const unknown = auditAction({ action: "untrusted" });
    const local = ["auth.local.register", "auth.local.login", "local.login", "local_admin.provision",
      "local_admin.bootstrap", "local_admin.rotate_password", "local_admin.disable"];
    const labels = local.map(action => auditAction({ action }));
    expect(new Set(labels).size).toBe(local.length);
    expect(labels).not.toContain(unknown);
    for (const action of Object.keys(auditActions)) {
      expect(auditFilterValues({ ...emptyAuditFilters, action }).action).toBe(action);
    }
    for (const action of ["auth.local.admin_bootstrap", "local.register", "constructor", "toString", "__proto__"]) {
      expect(() => auditFilterValues({ ...emptyAuditFilters, action })).toThrow();
      expect(auditAction({ action })).toBe(unknown);
      expect(auditResult({ action, result: action })).toBe(auditResult({ action, result: "unknown" }));
    }
    expect(auditResult({ action: "login", result: "traceback/private" })).not.toContain("traceback/private");
  });

  it("distinguishes authentication failures, registration and login across result aliases", () => {
    const outcome = (result: string, action = "auth.local.login") => auditResult({ action, result });
    const results = ["invalid_credentials", "account_locked", "username_taken", "rate_limited",
      "local_disabled", "admin_required", "ok", "unknown"];
    expect(new Set(results.map(result => outcome(result))).size).toBe(results.length);
    expect(outcome("ok", "auth.local.register")).not.toBe(outcome("ok"));
    for (const action of ["login", "auth.local.login", "local.login"]) {
      for (const success of ["ok", "accepted", "success", "saved", "complete"]) {
        expect(outcome(success, action)).toBe(outcome("ok"));
      }
    }
  });

  it("prefers recorded actors to legacy system defaults and keeps worker outcome separate from audit success", () => {
    for (const action of ["administrator.bootstrap", "local_admin.provision", "local_admin.bootstrap",
      "local_admin.rotate_password", "local_admin.disable", "job.complete", "job.fail"]) {
      expect(systemEvent({ action })).toBe(true);
      expect(systemEvent({ action, actorType: "member" })).toBe(false);
      expect(systemEvent({ action, actorType: "unknown" })).toBe(false);
    }
    expect(systemEvent({ action: "auth.local.login", actorType: "system" })).toBe(true);
    expect(systemEvent({ action: "auth.local.register" })).toBe(false);
    const event = { action: "job.fail", userId: "owner", result: "ok", jobId: "job", studyId: "study" };
    expect(auditTarget(event)).toEqual({ member: identityText("owner"), studyId: "study", jobId: "job" });
    expect(auditActor(event)).not.toBe(auditTarget(event).member);
    expect(auditResult(event)).toBe(auditResult({ action: "job.submit", result: "failed" }));
    expect(auditResult(event)).not.toBe(auditResult({ ...event, action: "job.complete" }));
  });
});

describe("queue records", () => {
  it("uses the Beijing acceptance day across a UTC date boundary", () => {
    expect(beijingDay(Date.parse("2026-11-28T15:59:59Z"))).toBe("2026-11-28");
    expect(beijingDay(Date.parse("2026-11-28T16:00:00Z"))).toBe("2026-11-29");
  });

  it("keeps missing time distinct from zero and breaks ties without reordering its input", () => {
    for (const value of [undefined, null, -1, NaN]) expect(durationText(value)).not.toBe(durationText(0));
    const base = { studyId: "s", ownerUserId: "u", status: "queued", createdAt: "2026-11-29T00:00:00Z" };
    const rows = [{ ...base, id: "b" }, { ...base, id: "missing", createdAt: undefined },
      { ...base, id: "a" }, { ...base, id: "first", createdAt: "2026-11-28T00:00:00Z" }];
    const original = structuredClone(rows);
    expect(queueOrder(rows).map(item => item.id)).toEqual(["first", "a", "b", "missing"]);
    expect(rows).toEqual(original);
  });
});
