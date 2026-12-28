import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import { ACLGRAPH_PROBLEMS } from "../src/pages/aclgraph-problems";
import { pdProblems } from "../src/pages/pd-disaggregation-data";
import { publicCardCatalog } from "../src/features/reader/public-card-evidence";

export function publicCardEvidenceAssets(): Plugin {
  const document = JSON.stringify(publicCardCatalog({ aclgraph: ACLGRAPH_PROBLEMS, "pd-disaggregation": pdProblems }));
  const version = createHash("sha256").update(document).digest("hex");
  const sourceKeys = JSON.parse(document).cards.map((card: { sourceKey: string }) => card.sourceKey);
  const assets = { "card-evidence/index.json": JSON.stringify({ version, sourceKeys }), [`card-evidence/${version}.json`]: document };
  let build = false;
  return { name: "public-card-evidence", configResolved(config) { build = config.command === "build"; }, buildStart() {
    if (!build) return;
    for (const [fileName, source] of Object.entries(assets)) this.emitFile({ type: "asset", fileName, source });
  }, configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = request.url?.split("?")[0].replace(/^\//, "");
      if (!path || !Object.hasOwn(assets, path)) return next();
      response.setHeader("Content-Type", "application/json");
      response.end(assets[path as keyof typeof assets]);
    });
  } };
}
