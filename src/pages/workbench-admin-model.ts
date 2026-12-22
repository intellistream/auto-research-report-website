import { catalogFilters, emptyResearchFilters } from "./workbench-catalog-model";
import type { AuditFilters, AuditItem, QueueItem } from "./workbench-api";
export const beijingDay = (time = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(time);
export const shortId = (id: string) => id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
export const identityText = (id?: string, login?: string | null, username?: string) => !id ? "未记录" : login ? `@${login}` : username || `账号 ${id}`;
export function durationText(seconds?: number | null) {
  if (seconds === null) return "—";
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "未提供";
  const whole = Math.floor(seconds), hours = Math.floor(whole / 3600), minutes = Math.floor(whole % 3600 / 60);
  return hours ? `${hours}小时${minutes}分` : minutes ? `${minutes}分${whole % 60}秒` : `${whole}秒`;
}
export function queueOrder(items: QueueItem[]) {
  return [...items].sort((a, b) => {
    const at = Date.parse(a.createdAt ?? ""), bt = Date.parse(b.createdAt ?? "");
    return (Number.isFinite(at) ? at : Infinity) - (Number.isFinite(bt) ? bt : Infinity) || a.id.localeCompare(b.id);
  });
}
export const auditActions: Record<string, string> = {
  "auth.local.register": "本地账号注册", "auth.local.login": "本地账号登录", "local.login": "本地管理员登录（历史）",
  "local_admin.provision": "创建本地管理员", "local_admin.bootstrap": "初始化本地管理员", "local_admin.rotate_password": "轮换本地管理员密码", "local_admin.disable": "停用本地管理员",
  "administrator.bootstrap": "初始化管理员", login: "账号登录", logout: "退出当前设备", logout_all: "退出所有设备", "oauth.callback": "处理登录结果",
  "member.admit": "新增用户", "member.disable": "停用成员", "member.enable": "重新启用成员", "member.limits.update": "修改上限", "member.update": "更新成员设置", "study.create": "新建研究", "study.update": "更新研究", "study.delete": "删除研究",
  "job.submit": "提交生成", "job.complete": "报告生成", "job.fail": "报告生成", "job.delete": "删除生成记录", "report.read": "读取本人报告", "job.admin_read": "管理员读取生成记录", "report.admin_read": "管理员读取报告", "report.archive": "归档报告", "report.purge": "清理报告文件", "report.delete": "删除报告",
};
export const systemEvent = (event: AuditItem) => event.actorType === "system" || (event.actorType === undefined && ["administrator.bootstrap", "local_admin.provision", "local_admin.bootstrap", "local_admin.rotate_password", "local_admin.disable", "job.complete", "job.fail"].includes(event.action));
export function auditActor(event: AuditItem) {
  return systemEvent(event) ? "系统" : event.actorType === "unknown" ? "未记录" : identityText(event.actorUserId ?? event.userId, event.actorGithubLogin, event.actorUsername);
}
export const auditAction = (event: AuditItem) => Object.hasOwn(auditActions, event.action)
  ? auditActions[event.action] : "未识别的操作";
const rejected: Record<string, string> = { invalid_credentials: "用户名或密码错误", account_locked: "账号暂时锁定", username_taken: "用户名已被使用", rate_limited: "操作过于频繁", local_disabled: "本地账号已停用", admin_required: "需要管理员权限", member_not_allowed: "未开通", member_disabled: "账号已停用", oauth_failed: "登录未完成", github_unavailable: "登录服务不可用", failed: "失败", denied: "已拒绝" };
export function auditResult(event: AuditItem) {
  // These events describe the worker outcome, not whether its audit INSERT succeeded.
  if (event.action === "job.fail") return "失败";
  if (event.result === "unchanged") return "无需更新";
  if (event.action === "job.complete") return "已生成";
  if (["ok", "accepted", "success", "saved", "complete"].includes(event.result ?? "")) {
    if (["member.update", "member.admit", "member.disable", "member.enable", "member.limits.update", "study.create", "study.update"].includes(event.action)) return "已保存";
    if (event.action === "job.submit") return "已受理";
    if (["job.delete", "study.delete", "report.delete"].includes(event.action)) return "删除已确认";
    if (event.action === "report.purge") return "已清理";
    if (event.action === "report.archive") return "已存档";
    if (["report.read", "report.admin_read", "job.admin_read"].includes(event.action)) return "已读取";
    if (["login", "auth.local.login", "local.login"].includes(event.action)) return "已登录";
    if (event.action === "auth.local.register") return "已注册";
    if (["logout", "logout_all"].includes(event.action)) return "已退出";
    return "已完成";
  }
  if (!event.result) return "未提供";
  return Object.hasOwn(rejected, event.result) ? rejected[event.result] : "结果未识别";
}
export function auditTarget(event: AuditItem) {
  const targetId = event.targetUserId ?? (systemEvent(event) ? event.userId : undefined);
  return { member: targetId ? identityText(targetId, event.targetGithubLogin, event.targetUsername) : undefined, studyId: event.studyId, jobId: event.jobId };
}

export const emptyAuditFilters = { action: "", actor: "", target: "", result: "", fromDay: "", untilDay: "" };
export function auditFilterValues(draft: typeof emptyAuditFilters): AuditFilters {
  const dates = catalogFilters({ ...emptyResearchFilters, fromDay: draft.fromDay, untilDay: draft.untilDay }, "records");
  const actor = draft.actor.trim().replace(/^@/, ""), target = draft.target.trim().replace(/^@/, "");
  if ((actor && actor !== "系统" && !/^[a-zA-Z0-9._-]{1,80}$/.test(actor)) || (target && !/^[a-zA-Z0-9._-]{1,80}$/.test(target))) throw new Error("请输入有效的用户名或成员编号，执行人也可填系统。");
  if (draft.action && draft.action !== "member" && !Object.hasOwn(auditActions, draft.action)) throw new Error("请选择有效的操作类型。");
  if (draft.result && !["success", "failed", "denied", "unchanged", "unknown"].includes(draft.result)) throw new Error("请选择有效的操作结果。");
  return { action: draft.action || undefined, actor: actor || undefined, target: target || undefined, result: draft.result as AuditFilters["result"] || undefined, from: dates.from, until: dates.until };
}
