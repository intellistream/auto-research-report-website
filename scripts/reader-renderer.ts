import { build, type PluginOption } from "vite";

// Only the public page imports can run while rendering. Keep browser-only
// features (workspace, editors, charts, uploads) out of the publisher.
export async function readerRenderer(plugins: PluginOption[]) {
  const result = await build({
    configFile: false,
    mode: "workbench",
    publicDir: false,
    logLevel: "error",
    plugins: [{
      name: "reader-renderer",
      resolveDynamicImport(id, importer) {
        if (importer.endsWith("/reader-pages.ts") || importer.endsWith("/BrowserTopicPages.tsx")) return null;
        if (importer.endsWith("/ResearchAtlas.tsx") && id === "./ResearchModDetails") return null;
        if (importer === "\0virtual:mod-loaders" && typeof id === "string" && id.startsWith("virtual:mod-detail/")) return null;
        if (typeof id === "string" && (id.startsWith(".") || id.startsWith("virtual:mod-detail/"))) return "\0browser-only";
      },
      load(id) {
        if (id === "\0browser-only") return 'export default function browserOnly() { throw new Error("Browser module requested during publication") }';
      },
    }, ...plugins],
    define: { "process.env.NODE_ENV": '"production"' },
    ssr: { noExternal: true },
    build: {
      ssr: "scripts/render-reader.tsx", write: false, minify: "esbuild",
      rollupOptions: { output: { format: "cjs", inlineDynamicImports: true } },
    },
  });
  if (Array.isArray(result) || !("output" in result)) throw Error("Unexpected renderer format");
  const chunks = result.output.filter(item => item.type === "chunk");
  if (chunks.length !== 1) throw Error("Publisher must be self-contained");
  return chunks[0].code;
}
