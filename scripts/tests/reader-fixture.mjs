// All browser suites use the production static service, including its digest-bound
// inline bootstrap and CSP. Only explicitly supplied synthetic APIs are local fakes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";

function withApi(reader, csp, api) {
  return createServer((req, res) => {
    const pathname = new URL(req.url, reader).pathname;
    if (pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if ((pathname.startsWith("/api/") && !pathname.startsWith("/api/reader/"))
      || pathname.startsWith("/auth/") || pathname.startsWith("/__csp_probe")) {
      res.setHeader("Content-Security-Policy", csp);
      api(req, res, pathname).catch(error => res.destroy(error));
      return;
    }
    // Keep the mock's streaming, backpressure and cookies same-origin. Forward
    // public assets only to the loopback process we just started.
    const headers = { ...req.headers, host: reader.host };
    if (headers.origin) headers.origin = reader.origin;
    const upstream = request({ hostname: reader.hostname, port: reader.port,
      path: req.url, method: req.method, headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on("error", error => res.destroy(error));
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
}

export async function openReader(web = process.env.WORKBENCH_OUT, api) {
  assert.ok(web, "Set WORKBENCH_OUT to a sealed workbench build");
  const child = spawn(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["scripts/serve_reader_fixture.py"],
    { env: { ...process.env, WORKBENCH_OUT: web }, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "close");
  let browser, server;
  async function close() {
    try { await browser?.close(); } finally {
      if (server?.listening) {
        server.close();
        server.closeAllConnections();
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
    }
  }
  try {
    const lines = createInterface({ input: child.stdout });
    const { value: address } = await Promise.race([lines[Symbol.asyncIterator]().next(), exited]);
    assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(address + "/research", { method: "HEAD" });
    assert.equal(response.status, 200);
    const csp = response.headers.get("content-security-policy");
    assert.match(csp, /script-src 'self' 'sha256-/);
    assert.ok(!csp.includes("'unsafe-eval'"));
    let base = address;
    if (api) {
      server = withApi(new URL(address), csp, api);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      base = "http://127.0.0.1:" + server.address().port;
    }
    const executablePath = process.env.FEEDBACK_CHROMIUM ||
      ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => existsSync(path));
    browser = await chromium.launch(executablePath ? { executablePath } :
      process.platform === "win32" ? { channel: "msedge" } : {});
    return { browser, base, csp, close };
  } catch (error) {
    await close();
    throw error;
  }
}
