import rules from "../../server/src/research_workbench/daily_text_rules.json" with { type: "json" };
// Shared by the reader and the Node publication gate. v1 keeps its old parser.
const roles = [
  ["problem", "问题：", "问题", "problem"],
  ["method", "优化方法：", "方法", "method"],
  ["effect_and_boundary", "效果与边界：", "边界", "effect"],
];
const kinds = new Set(["paper_title", "authors", "affiliations", "attribution_note", "beginner_guide", "experiment_setup"]);
function inRanges(character, name) {
  const point = character.codePointAt(0), ranges = rules[name];
  let lo = 0, hi = ranges.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (ranges[mid][0] <= point) lo = mid + 1; else hi = mid; }
  return lo > 0 && point <= ranges[lo - 1][1];
}
function strip(value, characters) {
  const chars = [...value];
  while (chars.length && characters.includes(chars[0])) chars.shift();
  while (chars.length && characters.includes(chars.at(-1))) chars.pop();
  return chars.join("");
}
function sourceUrl(value, at) {
  require(typeof value === "string" && ![...value].some(c => c === "\\" || inRanges(c, "urlForbiddenRanges")), at, "不安全的来源链接");
  const match = /^https?:\/\/([^/?#]+)/iu.exec(value);
  require(match && !/[%@]/u.test(match[1]), at, "不安全的来源链接");
  const url = new URL(value), authority = match[1];
  require(url.hostname && !url.username && !url.password, at, "不安全的来源链接");
  if (!authority.startsWith("[")) {
    const host = authority.split(":")[0].normalize("NFKC").replaceAll("。", ".").replaceAll("｡", ".");
    require(!/[#/:<>?@\[\]\\^|%]/u.test(host), at, "不安全的来源主机");
    if (/(?:^|\.)(?:[0-9]+|0x[0-9a-f]+)$/iu.test(host)) {
      const parts = host.split(".");
      require(parts.length === 4 && parts.every(part => /^(?:0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255), at, "IPv4 须使用规范四段十进制");
    }
  }
}
function require(ok, at, message) {
  if (!ok) throw Error(`${at}: ${message}`);
}
function exact(value, required, at, optional = []) {
  require(value && typeof value === "object" && !Array.isArray(value), at, "须为对象");
  require(required.every(key => Object.hasOwn(value, key)), at, "缺少必填字段");
  require(Object.keys(value).every(key => [...required, ...optional].includes(key)), at, "禁止未知字段");
}
function single(value, at, role = false) {
  require(typeof value === "string" && [...value].some(c => inRanges(c, "visibleRanges")), at, "须含可见基字符");
  require(![...value].some(c => rules.lineSeparators.includes(c)), at, "须为单段，禁止换行");
  if (role) {
    let normalized = [...value.normalize("NFKC")].filter(c => !inRanges(c, "ignoredRanges")).join("");
    while (normalized && rules.listDecoration.includes(normalized[0])) normalized = normalized.slice(1);
    const candidate = normalized.split(/[:∶꞉︓]/u), heading = strip(candidate[0], rules.decoration);
    const pair = rules.pairs[normalized[0]], end = pair ? normalized.indexOf(pair, 1) : -1;
    const paired = end > 0 && rules.roles.includes(strip(normalized.slice(1, end), rules.decoration));
    require(!((candidate.length > 1 && rules.roles.includes(heading)) || paired), at, "禁止手写角色前缀");
  }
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
    sourceUrl(link.url, location);
  });
  require(equal(entry.paragraphs, paragraphs(entry)), `${at}.paragraphs`, "只读派生视图与 structured/supplements/source_links 不一致");
}
export function validateDailyStructure(report) {
  checkStructure(report);
}

// Build rows while validation already has the entry in hand. Callers get a
// complete result only after the report-wide checks (including counts) pass.
export function structuredRows(report) {
  const results = new Map();
  checkStructure(report, results);
  return results;
}

function checkStructure(report, results) {
  const version = Object.hasOwn(report, "schemaVersion") ? report.schemaVersion : 1;
  require(version === 1 || version === 2, "schemaVersion", "不支持的日报版本");
  if (version === 2) {
    const keys = ["summary", "flow", "startup", "scheduling", "prefill", "pd_transfer", "decode", "speculative", "output_return", "resource_reclaim", "papers"];
    require(Array.isArray(report.sections), "sections", "须为数组");
    let previous = -1;
    report.sections.forEach(section => {
      const index = keys.indexOf(section.key);
      require(index > previous, "sections", "章节 key 必须属于受控枚举、唯一且有序");
      previous = index;
      if (Object.hasOwn(section, "intro")) require(typeof section.intro === "string", section.key, "intro 须为字符串");
      require(!["summary", "flow"].includes(section.key) || !section.intro, section.key, "摘要/流程章节禁止章节导语");
      const allowed = section.key === "summary" ? ["paragraph"] : section.key === "flow" ? [] : section.key === "papers" ? ["paragraph", "entry"] : ["paragraph", "group", "entry"];
      require(Array.isArray(section.blocks) && (!Object.hasOwn(section, "figure") || section.key === "flow"), section.key, "无效章节 blocks 或 figure");
      const intros = [];
      section.blocks.forEach((block, b) => {
        require(allowed.includes(block.kind), section.key, "章节包含不允许的 block 类型");
        if (block.kind === "paragraph") {
          exact(block, ["kind", "parts"], section.key, ["chapterIntro"]);
          require(Array.isArray(block.parts) && block.parts.length, section.key, "段落不能为空");
          block.parts.forEach(part => { exact(part, ["text"], section.key, ["url"]); require(typeof part.text === "string", section.key, "段落文本无效"); });
          if (Object.hasOwn(block, "chapterIntro")) require(typeof block.chapterIntro === "boolean", section.key, "导语标记须为布尔值");
          if (block.chapterIntro) {
            require(!["summary", "flow"].includes(section.key), section.key, "摘要/流程章节禁止导语标记");
            intros.push([b, block.parts.map(p => p.text).join("")]);
          }
        } else if (block.kind === "group") { exact(block, ["kind", "title"], section.key); single(block.title, section.key); }
      });
      if (intros.length || section.intro) require(intros.length === 1 && intros[0][0] === 0 && typeof section.intro === "string" && intros[0][1] === section.intro, section.key, "导语必须唯一、位于首段并与 intro 原文相等");
    });
  }
  const numbers = new Set(), works = new Set(), counts = { ascend: 0, upstream: 0, papers: 0 };
  report.sections.forEach((section, s) => section.blocks.forEach((entry, b) => {
    if (entry.kind !== "entry") return;
    const at = `${report.day}.sections[${s}].blocks[${b}](${entry.number})`;
    if (version === 2) {
      validateV2Entry(entry, at);
      results?.set(entry, v2EntryRows(entry));
      require(!numbers.has(entry.number) && !works.has(entry.workId), at, "重复编号或 workId");
      numbers.add(entry.number); works.add(entry.workId);
      require(/^[AVP][1-9][0-9]*$/.test(entry.number), at, "编号无效");
      const prefix = entry.number[0], key = { A: "ascend", V: "upstream", P: "papers" }[prefix];
      counts[key]++;
      require(entry.number === `${prefix}${counts[key]}` && (prefix === "P") === (section.key === "papers"), at, "编号顺序或来源章节不一致");
    }
    else require(!["structured", "supplements", "source_links"].some(key => Object.hasOwn(entry, key)), at, "v2 字段不能伪降为 schemaVersion 1");
  }));
  if (version === 2) require(equal(report.counts, counts), "counts", "来源计数与正文不一致");
}
function v2EntryRows(entry) {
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
