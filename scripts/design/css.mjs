import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import postcss from "postcss";

const dimension = /^(?:(?:margin|padding)(?:-[a-z-]+)?|(?:row-|column-)?gap|font-size|border(?:-[a-z-]+)?-radius|(?:min-|max-)?(?:width|height|inline-size|block-size))$/i;
const literal = /(?:^|[^\w.])(?:\d*\.)?\d+(?:px|r?em)\b/i;

// Match declarations, including their selector and media context, across reformatting.
function entries(css) {
  const result = [];
  postcss.parse(css).walkDecls(decl => {
    if (!dimension.test(decl.prop) || !literal.test(decl.value)) return;
    const scope = [];
    for (let p = decl.parent; p.type !== "root"; p = p.parent) {
      scope.unshift(p.selector ?? "@" + p.name + " " + p.params);
    }
    const key = JSON.stringify([...scope, decl.prop, decl.value, decl.important]);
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
  const changed = git("diff", "--name-only", "--diff-filter=ACMT", "--no-renames", "-z", base, "--", "src");
  const untracked = git("ls-files", "-o", "--exclude-standard", "-z", "--", "src");
  const files = (changed + untracked).split("\0").filter(f => f.endsWith(".css"));
  for (const file of files) {
    const old = git("ls-tree", "--name-only", base, "--", file) ? git("show", base + ":" + file) : "";
    for (const hit of additions(old, readFileSync(file, "utf8"))) {
      console.error(file + ":" + hit.line, "Use a design token for", hit.declaration);
      process.exitCode = 1;
    }
  }
  console.log("Design CSS:", files.length, "changed stylesheets against", base.slice(0, 8));
}
