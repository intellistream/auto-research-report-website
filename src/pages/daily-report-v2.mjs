// Shared by the reader and the Node publication gate. v1 keeps its old parser.
const roles = [
  ["problem", "问题：", "问题", "problem"],
  ["method", "优化方法：", "方法", "method"],
  ["effect_and_boundary", "效果与边界：", "边界", "effect"],
];
const kinds = new Set(["paper_title", "authors", "affiliations", "attribution_note", "beginner_guide", "experiment_setup"]);
// Python str.strip/regex whitespace is different from ECMAScript trim/\s.
// Match the upstream validator exactly; never trim the projected text itself.
const pythonSpace = String.raw`\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const ws = `[${pythonSpace}]`;
const trimPython = value => value.replace(new RegExp(`^${ws}+|${ws}+$`, "gu"), "");
const roleHeading = new RegExp(`(?:^[${pythonSpace}#*>_【\\[]*|[。;；!?！？]${ws}*|${ws})(?:问题(?:与背景)?|背景与问题|优化方法|优化|方法|核心方法|核心做法|改动与机制|效果(?:与适用边界|与边界|及边界)?|效果和边界|实验与边界)${ws}*:`, "u");
const unsafeUrl = new RegExp(`[\\\\${pythonSpace}\\u0000-\\u001f\\u007f]`, "u");
function require(ok, at, message) {
  if (!ok) throw Error(`${at}: ${message}`);
}
function exact(value, required, at, optional = []) {
  require(value && typeof value === "object" && !Array.isArray(value), at, "须为对象");
  require(required.every(key => Object.hasOwn(value, key)), at, "缺少必填字段");
  require(Object.keys(value).every(key => [...required, ...optional].includes(key)), at, "禁止未知字段");
}
function single(value, at, role = false) {
  require(typeof value === "string" && trimPython(value) && !/[\r\n\u2028\u2029]/u.test(value), at, "须为非空单段字符串");
  if (role) require(!roleHeading.test(trimPython(value.normalize("NFKC"))), at, "禁止手写角色前缀");
}
function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}
function sourceParts(entry) {
  const parts = [{ text: "来源：（" }];
  entry.source_links.forEach((link, i) => {
    if (i) parts.push({ text: "；" });
    parts.push({ text: link.label, url: link.url });
  });
  return [...parts, { text: "）" }];
}
function paragraphs(entry) {
  return [
    ...entry.supplements.filter(s => s.position === "before").map(s => [{ text: s.text }]),
    ...roles.map(([key, prefix]) => [{ text: prefix + entry.structured[key] }]),
    ...entry.supplements.filter(s => s.position === "after").map(s => [{ text: s.text }]),
    sourceParts(entry),
  ];
}
export function validateV2Entry(entry, at = "entry") {
  exact(entry, ["kind", "number", "title", "workId", "structured", "supplements", "source_links", "paragraphs"], at,
    ["needsReview", "provisionalLocation", "titlePending", "brief", "sourceReview"]);
  require(entry.kind === "entry", at, "kind 无效");
  for (const key of ["number", "title", "workId"]) single(entry[key], `${at}.${key}`);
  exact(entry.structured, roles.map(([key]) => key), `${at}.structured`);
  for (const [key] of roles) single(entry.structured[key], `${at}.structured.${key}`, true);
  require(Array.isArray(entry.supplements), `${at}.supplements`, "须为数组");
  entry.supplements.forEach((s, i) => {
    const location = `${at}.supplements[${i}]`;
    exact(s, ["kind", "text", "position"], location);
    require(kinds.has(s.kind) && ["before", "after"].includes(s.position), location, "kind 或 position 无效");
    single(s.text, `${location}.text`);
  });
  require(Array.isArray(entry.source_links) && entry.source_links.length, `${at}.source_links`, "缺少来源");
  entry.source_links.forEach((link, i) => {
    const location = `${at}.source_links[${i}]`;
    exact(link, ["label", "url"], location);
    single(link.label, `${location}.label`);
    require(typeof link.url === "string" && !unsafeUrl.test(link.url), location, "不安全的来源链接");
    const url = new URL(link.url);
    require(["https:", "http:"].includes(url.protocol) && url.hostname && !url.username && !url.password, location, "不安全的来源链接");
  });
  require(equal(entry.paragraphs, paragraphs(entry)), `${at}.paragraphs`, "只读派生视图与 structured/supplements/source_links 不一致");
}
export function validateDailyStructure(report) {
  const version = Object.hasOwn(report, "schemaVersion") ? report.schemaVersion : 1;
  require(version === 1 || version === 2, "schemaVersion", "不支持的日报版本");
  report.sections.forEach((section, s) => section.blocks.forEach((entry, b) => {
    if (entry.kind !== "entry") return;
    const at = `${report.day}.sections[${s}].blocks[${b}](${entry.number})`;
    if (version === 2) validateV2Entry(entry, at);
    else require(!["structured", "supplements", "source_links"].some(key => Object.hasOwn(entry, key)), at, "v2 字段不能伪降为 schemaVersion 1");
  }));
}
export function v2EntryRows(entry) {
  validateV2Entry(entry);
  const rows = [];
  const plain = item => rows.push({ kind: "plain", parts: [{ text: item.text }], paragraphIndex: rows.length });
  entry.supplements.filter(s => s.position === "before").forEach(plain);
  for (const [key, , tag, tone] of roles) {
    rows.push({ kind: "labeled", tag, tone, parts: [{ text: entry.structured[key] }], paragraphIndex: rows.length });
  }
  entry.supplements.filter(s => s.position === "after").forEach(plain);
  rows.push({ kind: "source", parts: [{ text: "（" }, ...sourceParts(entry).slice(1)], paragraphIndex: rows.length });
  return rows;
}
