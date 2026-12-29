"""Loopback-only acceptance host; installed producer and production channel run unchanged."""

import argparse
import os
from pathlib import Path

import httpx
import uvicorn
from research_execution.app import create_app
from research_execution.private_channel import ChannelConfig


class Loopback(httpx.HTTPTransport):
    def __init__(self, origin):
        self.origin = origin
        super().__init__(trust_env=False, retries=0)

    def handle_request(self, request):
        # Only the final network destination changes. Raw provider bytes are
        # produced, metered and witnessed by the installed production adapter.
        headers = dict(request.headers)
        headers.pop("host", None)
        headers["X-Acceptance-Original-URL"] = str(request.url)
        actual = httpx.Request(
            request.method,
            self.origin + "/wire",
            headers=headers,
            content=request.read(),
            extensions=request.extensions,
        )
        return super().handle_request(actual)


def main():
    from sage_vllm_daily.topics import query

    query.MINIMUM_INTERVAL_SECONDS = 0
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--socket", type=Path, required=True)
    parser.add_argument("--provider", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--clock", type=float, required=True)
    args = parser.parse_args()
    assert args.provider.startswith("http://127.0.0.1:")
    os.environ["OPENCODE_GO_API_KEY"] = "fixture-7sVxA03_h7"
    cfg = ChannelConfig(
        True, args.socket, os.geteuid(), os.getegid(), os.geteuid(), os.getegid(), 0o700
    )
    app = create_app(
        data_dir=args.root,
        token="controlled-token-" * 4,
        clock=lambda: args.clock,
        query=lambda *a, **kw: {},
        pdf_renderer=lambda *a: None,
        minimum_free_bytes=0,
        private_config=cfg,
        private_ports=lambda: (Loopback(args.provider), Loopback(args.provider)),
    )
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, log_level="error")


if __name__ == "__main__":
    main()
