import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import postcss from "postcss";

const dimension = /^(?:(?:margin|padding)(?:-[a-z-]+)?|(?:row-|column-)?gap|font-size|border(?:-[a-z-]+)?-radius|(?:min-|max-)?(?:width|height|inline-size|block-size))$/i;
const literal = /(?<![\w.-])([+-]?(?:\d*\.)?\d+)(?:px|r?em)\b/gi;

function needsToken({ prop, value }) {
  if (!dimension.test(prop)) return false;
  // Hairline separators and visually hidden content use a 1px box.
  if (/^(width|height|inline-size|block-size)$/i.test(prop) && /^1px$/i.test(value)) return false;
  return [...value.matchAll(literal)].some(match => Number(match[1]) !== 0);
}

function normalize(text) {
  return text.trim().replace(/"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|\s*[,>+~]\s*|\s+/g,
    part => part.trim() || " ");
}

// Match declarations, including their selector and media context, across reformatting.
function entries(css) {
  const result = [];
  postcss.parse(css).walkDecls(decl => {
    if (!needsToken(decl)) return;
    const scope = [];
    for (let p = decl.parent; p.type !== "root"; p = p.parent) {
      const params = p.name === "media" ? p.params.replace(/:\s+/g, ":") : p.params;
      scope.unshift(normalize(p.selector ?? "@" + p.name + " " + params));
    }
    const key = JSON.stringify([...scope, decl.prop, normalize(decl.value), decl.important]);
    result.push({ key, line: decl.source.start.line, declaration: decl.toString() });
  });
  return result;
}

export function additions(before, after) {
  const available = new Map();
  for (const { key } of entries(before)) available.set(key, (available.get(key) ?? 0) + 1);
  return entries(after).filter(({ key }) => {
    if (!available.get(key)) return true;
    available.set(key, available.get(key) - 1);
    return false;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
  const ref = process.argv[2] || process.env.SAGE_DESIGN_BASE ||
    (git("branch", "--list", "main") ? "main" : "origin/main");
  const base = git("merge-base", "--", ref, "HEAD");
  const pattern = "src/*.css";
  const changes = git("diff", "--name-status", "--find-renames", "--diff-filter=AMRT", "-z", base, "--", pattern).split("\0");
  const files = new Map();
  for (let i = 0; changes[i];) {
    const status = changes[i++], from = changes[i++];
    const file = status.startsWith("R") ? changes[i++] : from;
    if (status !== "R100") files.set(file, status === "A" ? null : from);
  }
  for (const file of git("ls-files", "-o", "--exclude-standard", "-z", "--", pattern).split("\0")) {
    if (file) files.set(file, null);
  }
  for (const [file, from] of files) {
    const old = from ? git("show", base + ":" + from) : "";
    for (const hit of additions(old, readFileSync(file, "utf8"))) {
      console.error(file + ":" + hit.line, "Use a design token for", hit.declaration);
      process.exitCode = 1;
    }
  }
  console.log("Design CSS:", files.size, "changed stylesheets against", base.slice(0, 8));
}
