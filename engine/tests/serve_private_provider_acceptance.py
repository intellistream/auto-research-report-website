"""Local HTTP provider with original-byte evidence; never contacts external services."""

import argparse
import base64
import hashlib
import html
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from frozen_research_http import FrozenResearchHTTP


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--journal", required=True, type=Path)
    parser.add_argument("--invalid", required=True, type=Path)
    args = parser.parse_args()
    frozen = FrozenResearchHTTP()
    args.journal.touch(mode=0o600)

    class Handler(BaseHTTPRequestHandler):
        def handle_wire(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            target = self.headers["X-Acceptance-Original-URL"]
            request = httpx.Request(self.command, target, content=raw)
            with args.journal.open("a") as log:
                log.write(
                    json.dumps(
                        dict(method=self.command, url=target, raw=base64.b64encode(raw).decode())
                    )
                    + "\n"
                )
            if self.command == "POST":
                body = json.loads(raw)
                private = None
                if len(body["messages"]) == 2:
                    try:
                        private = json.loads(
                            html.unescape(
                                "\n".join(body["messages"][1]["content"].split("\n")[1:-1])
                            )
                        )
                    except ValueError:
                        pass
                if isinstance(private, dict) and "materials" in private:
                    hold = args.invalid.with_name("provider-hold")
                    hold.with_name("provider-entered").touch()
                    deadline = time.monotonic() + 30
                    while hold.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    refs = [r["id"] for r in private["public"]["references"]][:1]
                    findings = [
                        dict(
                            evidenceId=r["evidenceId"],
                            analysis="Observed UTF-8 digest "
                            + hashlib.sha256(r["text"].encode()).hexdigest(),
                            sourceIds=refs,
                        )
                        for r in private["materials"]
                    ]
                    response = frozen.reply({"findings": [] if args.invalid.exists() else findings})
                else:
                    response = frozen.model(request)
            else:
                response = frozen.source(request)
            self.send_response(response.status_code)
            self.send_header(
                "Content-Type", response.headers.get("content-type", "application/json")
            )
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

        do_GET = do_POST = handle_wire

        def log_message(self, *args):
            pass

    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
