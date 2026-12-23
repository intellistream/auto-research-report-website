import { init, parse } from "es-module-lexer";
import { posix } from "node:path";
import type { Plugin } from "vite";

// A failed module fetch can remain in the document's module map. A fragment
// changes its identity there, while requesting the SAME hashed asset over HTTP.
// Only Rollup's own literal chunk URLs get a retry. Don't re-execute a module
// that threw while evaluating, and never derive an import URL from error text.
const retry = `
function __readChunk(request, url) {
  return request.catch(error => {
    if (!(error instanceof TypeError) ||
        !/^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed)/i.test(error.message)) throw error;
    return import(url + "#retry");
  });
}`;

// Vite 6.4.6 marks a stylesheet as seen before its link loads. All callers
// must await the same result. A second reader must not render without styles.
const cssRequest = `
if (isCss) {
  return seen[dep] = new Promise((resolve, reject) => {
    const listen = (node, retry) => {
      node.onload = () => resolve();
      node.onerror = () => {
        if (!retry) return reject(new Error("Unable to preload CSS for " + dep));
        const next = node.cloneNode();
        listen(next, false);
        node.replaceWith(next);
      };
    };
    listen(link, true);
  });
}`;

export const readerImports: Plugin = {
  name: "reader-imports",
  apply: "build",
  transform(code, id) {
    if (id !== "\0vite/preload-helper.js") return;
    const lookup = "if (dep in seen) return;";
    const css = /if \(isCss\) \{\s*return new Promise\([\s\S]*?Unable to preload CSS[\s\S]*?\n\s*\}\n/;
    if (!code.includes(lookup) || !css.test(code)) {
      this.error("Vite preload helper changed. Recheck shared CSS loading and run the topic recovery tests.");
    }
    // Workbench documents already contain the initial route's exact styles.
    return code
      .replace(lookup, `if (dep in seen) return seen[dep];
        if (dep.endsWith(".css") && document.querySelector('style[data-site-href="' + dep + '"]')) return;`)
      .replace(css, cssRequest + "\n");
  },
  async renderChunk(code, chunk) {
    if (!chunk.dynamicImports.length) return;
    await init;
    const [imports] = parse(code);
    const targets = new Set(chunk.dynamicImports);
    const dir = posix.dirname(chunk.fileName);
    const parts = [];
    let before = 0;
    for (const { n: url, d, ss, se } of imports) {
      if (d < 0 || !url?.startsWith("./") || !url.endsWith(".js") || !targets.has(posix.join(dir, url))) continue;
      // Keep the literal import visible to Vite's parallel dependency preload.
      parts.push(code.slice(before, ss), "__readChunk(", code.slice(ss, se), ",", JSON.stringify(url), ")");
      before = se;
    }
    if (!before) return;
    return { code: parts.join("") + code.slice(before) + "\n" + retry, map: null };
  },
};
