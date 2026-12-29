import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dedicatedCards } from "../src/pages/topic-directory-model";
import type { TopicIndex } from "../src/pages/TopicPages";
import type { CommandTerms } from "../src/features/reader/command-terms";
import type { Plugin } from "vite";
import { readerRoutes, readerVariants } from "./reader-routes";
import labels from "../src/inference-stages.json";
import problems from "../src/pages/distributed-parallel-data/problems.json";

const config = { labels, related: problems.flatMap(problem => problem.prs.map(pr => pr.prId)), paper_lookup: true };

// Public Pages has no API. Publish search data separately so opening a reader
// never transfers the offline dataset. The workbench serves a query API instead.
export function readerPublication(terms: CommandTerms, renderer?: () => Promise<string>): Plugin {
  let seed: string;
  let settings: string;
  return {
    name: "reader-publication",
    apply: "build",
    async buildStart() {
      const raw = readFileSync("public/word-reports/topics.json", "utf8");
      const batch = createHash("sha256").update(raw).digest("hex");
      const input = JSON.stringify({
        ...config, terms, dedicated: [...dedicatedCards],
        built_topics: batch,
      });
      const data = JSON.parse(execFileSync("python3", ["-I", "scripts/compile_reader.py"], {
        input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      }));
      // The seed carries the batch. Do not bake a second copy into the
      // shared JS runtime or a data update will invalidate unrelated routes.
      if (data.seed.topicBatch !== batch) this.error("Topic batch changed during publication");
      const full: TopicIndex = JSON.parse(raw);
      const seen = new Set<string>();
      for (const topic of full.topics) {
        if (typeof topic.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(topic.id) || seen.has(topic.id)) {
          this.error("Invalid or duplicate topic ID: " + topic.id);
        }
        seen.add(topic.id);
        this.emitFile({
          type: "asset", fileName: `word-reports/topic-index/${batch}/${topic.id}.json`,
          source: JSON.stringify({ schemaVersion: full.schemaVersion, topics: [topic] }),
        });
      }
      seed = JSON.stringify(data.seed).replaceAll("<", "\\u003c");
      if (renderer) {
        settings = input;
        this.emitFile({ type: "asset", fileName: "reader/render.cjs", source: await renderer() });
        return;
      }
      for (const [group, table] of Object.entries(terms)) {
        this.emitFile({ type: "asset", fileName: `reader/${data.seed.key}/${group}.json`, source: JSON.stringify(table) });
      }
      for (const part of ["recent", "observations", "chapters", "papers"]) {
        this.emitFile({ type: "asset", fileName: `reader/${data.seed.key}/${part}.json`, source: JSON.stringify(data[part]) });
      }
    },
    // Vite removes empty style-only chunks during generation. Collect the
    // same final dependency graph that the browser will resolve.
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        if (renderer) this.emitFile({ type: "asset", fileName: "reader/config.json",
          source: JSON.stringify({ ...JSON.parse(settings), variants: readerVariants(bundle) }) });
      },
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (ctx.path !== "/index.html") return html;
        html = html.replaceAll('<link rel="stylesheet" crossorigin ', '<link rel="stylesheet" data-site-style crossorigin ');
        if (renderer && ctx.bundle) {
          const routes = JSON.stringify(readerRoutes(ctx.bundle)).replaceAll("<", "\\u003c");
          const bootstrap = [
            readFileSync("public/theme-init.js", "utf8"),
            readFileSync("scripts/reader-bootstrap.js", "utf8"),
            'startReader(JSON.parse(document.getElementById("reader-routes").textContent));',
          ].join("\n");
          if (/<\/script/i.test(bootstrap)) throw Error("Unsafe bootstrap content");
          // Discover the common runtime before queuing route assets. The module
          // executes only after parsing. Keep the theme ahead of the first CSS.
          html = html.replace(/<script src="\/theme-init\.js"\s*><\/script>/, "")
            .replace('<link rel="stylesheet" data-site-style', marker =>
              '<script type="application/json" id="reader-routes">' + routes + '</script>\n' +
              '<script id="reader-start">' + bootstrap + '</script>\n' + marker);
          if (!html.includes('id="reader-start"')) throw Error("Missing reader bootstrap");
        }
        return html.replace("</head>", '<script type="application/json" id="reader-seed">' + seed + '</script>\n</head>');
      },
    },
  };
}
