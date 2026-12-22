// Standalone renderer, built from the sealed website. Run once per public
// release, without account state, network access or paths into report storage.
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { renderToPipeableStream } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { decodeSeed, type ReaderSeed } from "../src/features/reader/snapshot";
import { ReaderApp } from "../src/ReaderApp";
import type { Report } from "../src/pages/report-preview-data";

async function render(seed: ReaderSeed, pages: { path: string; report?: Report }[]) {
  const publication = decodeSeed(seed);
  for (const { path, report } of pages) {
    const html = await new Promise<string>((resolve, reject) => {
      const stream = new PassThrough();
      const chunks: Buffer[] = [];
      stream.on("data", chunk => chunks.push(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      const result = renderToPipeableStream(
        <StaticRouter location={path}><ReaderApp publication={publication} report={report} /></StaticRouter>,
        { onAllReady() { result.pipe(stream); }, onError: reject },
      );
    });
    process.stdout.write(JSON.stringify({ path, html }) + "\n");
  }
}

const { seed, pages } = JSON.parse(readFileSync(Number(process.argv[2] ?? 0), "utf8"));
render(seed, pages).catch(error => { console.error(error); process.exitCode = 1; });
