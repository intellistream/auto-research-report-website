"""Offline publisher tests: real Git objects, publication journals and leased files."""

import contextlib
import errno
import gzip
import hashlib
import importlib.util
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from test_static_cache_and_live_reports import (
    DAILY,
    DAY,
    VERSION,
    activate,
    feedback_data,
    json_bytes,
    snapshot_build,
    web_build,
)

from research_workbench.report_release import (
    REPORTS_V1,
    REPORTS_V2,
    LiveReportsManager,
)

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/sync_live_reports.py"
spec = importlib.util.spec_from_file_location("workbench_sync_tested", SCRIPT)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


@contextlib.contextmanager
def health_endpoint(respond):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, dict(self.headers)))
            try:
                respond(self)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # Expected when a bounded client aborts a stream.

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/healthz", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def health_response(handler, raw, *, status=200):
    handler.send_response(status)
    handler.send_header("Content-Length", str(len(raw)))
    if status in (301, 302):
        handler.send_header("Location", "/redirect-target")
    handler.end_headers()
    handler.wfile.write(raw)


def healthy_payload(commit, snapshot_id=None):
    return {
        "status": "ok",
        "service": "private-research-workbench",
        "webSourceCommit": commit,
        "backendSourceCommit": commit,
        "liveReports": {"activeSnapshotId": snapshot_id, "degraded": False},
    }


@contextlib.contextmanager
def health_server(commit, backend_commit=None):
    value = healthy_payload(commit)
    value["backendSourceCommit"] = backend_commit or commit
    with health_endpoint(lambda handler: health_response(handler, json_bytes(value))) as (url, _):
        yield url


@pytest.fixture
def curl_processes(monkeypatch):
    assert shutil.which("curl"), "Real curl is required for the offline transport regressions"
    start = subprocess.Popen
    processes = []

    def tracked(argv, *args, **kwargs):
        process = start(argv, *args, **kwargs)
        if Path(argv[0]).stem == "curl":
            processes.append((process, argv, kwargs))
        return process

    monkeypatch.setattr(sync.subprocess, "Popen", tracked)
    yield processes
    assert processes
    for process, argv, kwargs in processes:
        assert process.poll() is not None
        assert process.stdout.closed and process.stderr.closed
        assert Path(argv[0]).is_absolute() and Path(argv[0]).is_file()
        assert argv[1:7] == ["-q", "-sS", "--noproxy", "*", "--proto", "=http,https"]
        assert argv[-2] == "--" and kwargs["shell"] is False
        assert argv[argv.index("--max-redirs") + 1] == "0"
        assert argv[argv.index("--connect-timeout") + 1] == argv[argv.index("--max-time") + 1]
        assert not {"-L", "--location", "-k", "--insecure", "-b", "-c", "-u", "-H"} & set(argv)
        assert {key.upper() for key in kwargs["env"]} <= {
            "LANG",
            "LC_ALL",
            "SYSTEMROOT",
            "WINDIR",
            "SYSTEMDRIVE",
        }
    assert not any(thread.name.startswith("healthz-curl-") for thread in threading.enumerate())


class Repository:
    def __init__(self, root):
        self.root = root
        self.repo = root / "upstream"
        self.repo.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Offline Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "core.autocrlf", "false")
        _, seed = snapshot_build(root / "seed")
        shutil.copytree(seed / "word-reports", self.repo / "public/word-reports")
        self.feedback("initial")
        self.write("index.html", b"deployed app")
        self.write("scripts/sync_live_reports.py", SCRIPT.read_bytes())
        self.first = self.commit()
        self.options = sync.parse_args(
            [
                "--once",
                "--reports-dir",
                str(root / "reports"),
                "--state-dir",
                str(root / "state"),
                "--repo-url",
                str(self.repo),
                "--allow-local-repo",
                "--no-privilege-drop",
                "--proxy",
                "",
                "--gc-keep-count",
                "3",
                "--gc-min-age-seconds",
                "0",
            ]
        )
        self.publisher = sync.Publisher(self.options)
        self.confirm(self.first)

    def git(self, *args):
        return (
            subprocess.check_output(
                ["git", "-C", str(self.repo), *args], stderr=subprocess.PIPE, timeout=30
            )
            .decode()
            .strip()
        )

    def write(self, name, raw):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)

    def feedback(self, text):
        for name, raw in feedback_data(text=text).items():
            self.write("public/" + name, raw)

    def daily(self):
        """A complete next issue, preserving old immutable report/feedback URLs."""
        day, version = "2026-12-02", "b" * 64
        path = f"{day}/{version}/report.json"
        report = json.loads((self.repo / "public" / DAILY).read_bytes())
        report.update(day=day, sha256=version, title="Next daily issue")
        self.write("public/word-reports/" + path, json_bytes(report))
        catalog = json.loads((self.repo / "public/word-reports/catalog.json").read_bytes())
        catalog["days"][day] = dict(
            current=version,
            versions=[dict(sha256=version, path=path, counts=report["counts"])],
        )
        self.write("public/word-reports/catalog.json", json_bytes(catalog))
        index = json.loads((self.repo / "public/feedback-pages/index.json").read_bytes())
        for name, raw in feedback_data(text="Next daily issue").items():
            if not name.startswith("feedback-pages/documents/"):
                continue
            document = json.loads(raw)
            document["page"] = f"reports-{day}"
            document["route"] = document["route"].replace(DAY, day).replace(VERSION, version)
            raw = json_bytes(document)
            sha = hashlib.sha256(raw).hexdigest()
            self.write(f"public/feedback-pages/documents/{sha}.json", raw)
            index[document["route"]] = sha
        index["/reports/latest"] = index[f"/reports/{day}"]
        raw = json_bytes(index)
        self.write("public/feedback-pages/index.json", raw)
        self.write(
            "public/feedback-pages/release.json",
            json_bytes(dict(inputs="c" * 64, index=hashlib.sha256(raw).hexdigest())),
        )
        return "public/word-reports/" + path

    def commit(self):
        self.git("add", "--all")
        self.git("commit", "-qm", "offline fixture")
        return self.git("rev-parse", "HEAD")

    def confirm(self, commit, *, health_commit=None, backend_commit=None):
        web = self.root / ("deployed-" + commit)
        web_build(web)
        receipt = json.loads((web / "workbench-release.json").read_bytes())
        receipt["sourceCommit"] = commit
        (web / "workbench-release.json").write_bytes(json_bytes(receipt))
        self.options.deployed_web_dir = web
        with health_server(health_commit or commit, backend_commit) as url:
            self.options.healthz_url = url
            result = self.publisher.execute("confirm_app_baseline", commit)
        self.options.healthz_url = ""
        return result

    def once(self):
        result = self.publisher.execute("once")
        assert result["status"] != "error", result
        return result


@pytest.fixture
def repository(tmp_path):
    return Repository(tmp_path)


@pytest.fixture
def git_subprocess(monkeypatch):
    """Substitute real, offline children while exercising pipes/timers/cleanup."""
    start = subprocess.Popen
    children = []

    def tracked(argv, *args, **kwargs):
        child = start(argv, *args, **kwargs)
        if argv[:2] == [sys.executable, "-c"]:
            children.append((child, kwargs))
        return child

    monkeypatch.setattr(sync.subprocess, "Popen", tracked)

    def substitute(git, source):
        monkeypatch.setattr(git, "command", lambda _: [sys.executable, "-c", source])
        return children

    yield substitute
    assert children
    for child, _ in children:
        assert child.poll() is not None
        assert child.stdout.closed and child.stderr.closed
        assert child.stdin is None or child.stdin.closed
    assert not any(thread.name == "report-sync-git-stderr" for thread in threading.enumerate())


def standalone_git(tmp_path, *arguments):
    options = sync.parse_args(
        ["--once", "--state-dir", str(tmp_path / "state"), "--no-privilege-drop", *arguments]
    )
    git = sync.Git(options, threading.Event())
    git.home.mkdir(parents=True)
    return git


@pytest.mark.parametrize("proxy", ["", "http://127.0.0.1:19283/explicit-proxy-location"])
def test_git_default_is_direct_and_explicit_proxy_is_not_inherited(
    tmp_path, monkeypatch, git_subprocess, proxy
):
    inherited = "http://inherited-proxy-secret.invalid:1234"
    for key in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "Http_Proxy",
    ):
        monkeypatch.setenv(key, inherited)
    git = standalone_git(tmp_path, *(["--proxy", proxy] if proxy else []))
    assert git.options.proxy == proxy
    children = git_subprocess(git, "import sys; sys.exit(128)")
    with pytest.raises(sync.GitError) as caught:
        git.local("fetch", "https://alice:topsecret@github.com/secret-repo?token=secret-query")
    assert len(children) == 1  # A failure must not silently switch network paths.
    proxy_env = {
        key: value for key, value in children[0][1]["env"].items() if "proxy" in key.lower()
    }
    assert proxy_env == (
        {
            "HTTP_PROXY": proxy,
            "HTTPS_PROXY": proxy,
            "http_proxy": proxy,
            "https_proxy": proxy,
            "NO_PROXY": "127.0.0.1,localhost",
        }
        if proxy
        else {}
    )
    assert git.env["GIT_ALLOW_PROTOCOL"] == "https"
    assert "transfer.fsckObjects=true" in git.security
    assert "fetch.fsckObjects=true" in git.security
    assert caught.value.diagnostics["git_proxy_enabled"] is bool(proxy)
    rendered = str(caught.value) + repr(caught.value.diagnostics)
    for secret in (
        inherited,
        proxy or inherited,
        "alice",
        "topsecret",
        "secret-repo",
        "secret-query",
    ):
        assert secret not in rendered


@pytest.mark.parametrize(
    "proxy",
    [
        "http://alice:topsecret@localhost:18080",
        "http://localhost:18080?token=secret",
        "file:///tmp/proxy",
    ],
)
def test_git_proxy_validation_still_rejects_credentials_and_non_http(proxy):
    with pytest.raises(sync.SyncError, match="^url_invalid$"):
        sync.parse_args(["--once", "--proxy", proxy])


@pytest.mark.parametrize(
    "stderr,category",
    [
        (
            "fatal: unable to access 'https://alice:topsecret@github.com/repo?token=query-secret': "
            "OpenSSL/3.0.12: error:0A00010B:SSL routines::wrong version number",
            "tls_protocol",
        ),
        ("SSL routines: certificate verify failed", "tls_certificate"),
        ("SSL certificate problem: unable to get local issuer certificate", "tls_certificate"),
        ("Received HTTP code 407 from proxy after CONNECT", "proxy_connect"),
        ("CONNECT tunnel failed, response 502", "proxy_connect"),
        ("cannot connect proxy", "proxy_connect"),
        ("Failed to connect to proxy", "proxy_connect"),
        ("Could not resolve proxy: proxy-secret-999", "proxy_connect"),
        ("HTTP 407", "proxy_connect"),
        ("HTTP/1.1 407 Proxy Authentication Required", "proxy_connect"),
        ("HTTP/2 407", "proxy_connect"),
        ("The requested URL returned error: 407", "proxy_connect"),
        ("fatal: cannot open /private/reports/407/result", "unclassified"),
        ("Failed to connect to remote.invalid port 407: Connection refused", "unclassified"),
        ("HTTP 4070", "unclassified"),
        ("Operation timed out", "network_timeout"),
        ("Could not resolve host: private-host.invalid", "dns_error"),
        ("Recv failure: Connection reset by peer", "connection_reset"),
        ("The requested URL returned error: 503", "http_error"),
        ("Permission denied: /private/secret-path", "permission"),
        ("fatal: not a git repository", "repository_error"),
        ("arbitrary remote diagnostic", "unclassified"),
    ],
)
def test_git_failure_categories_are_fixed_and_do_not_echo_stderr(
    tmp_path, git_subprocess, stderr, category
):
    git = standalone_git(tmp_path)
    git_subprocess(git, f"import sys; sys.stderr.write({stderr!r}); sys.exit(128)")
    with pytest.raises(sync.GitError, match="^git_failed$") as caught:
        git.local("fetch", "untrusted-argument-secret")
    diagnostic = caught.value.diagnostics
    assert diagnostic == {
        "git_op": "fetch",
        "git_exit_code": 128,
        "git_error_class": category,
        "git_timed_out": False,
        "git_proxy_enabled": False,
        "git_duration_seconds": diagnostic["git_duration_seconds"],
    }
    assert isinstance(diagnostic["git_duration_seconds"], float)
    assert diagnostic["git_duration_seconds"] >= 0
    assert round(diagnostic["git_duration_seconds"], 3) == diagnostic["git_duration_seconds"]
    assert stderr not in str(caught.value) + repr(diagnostic)
    assert "untrusted-argument-secret" not in repr(diagnostic)


@pytest.mark.parametrize(
    "proxy,stderr,category",
    [
        (
            "http://127.0.0.1:18080",
            "Failed to connect to 127.0.0.1 port 18080: Connection refused",
            "proxy_connect",
        ),
        (
            "http://127.0.0.1:18080",
            "Failed to connect to 127.0.0.1 port 180800: Connection refused",
            "unclassified",
        ),
        (
            "http://127.0.0.1:18080",
            "Failed to connect to remote.invalid port 443: Connection refused",
            "unclassified",
        ),
        (
            "",
            "Failed to connect to 127.0.0.1 port 18080: Connection refused",
            "unclassified",
        ),
        ("http://127.0.0.1:18080", "Connection refused by proxy", "proxy_connect"),
        ("", "couldn't connect to proxy", "proxy_connect"),
    ],
)
def test_git_proxy_refusal_requires_an_explicit_proxy_or_the_configured_endpoint(
    tmp_path, git_subprocess, proxy, stderr, category
):
    git = standalone_git(tmp_path, "--proxy", proxy)
    git_subprocess(git, f"import sys; sys.stderr.write({stderr!r}); sys.exit(128)")
    with pytest.raises(sync.GitError, match="^git_failed$") as caught:
        git.run("fetch")
    assert caught.value.diagnostics["git_error_class"] == category
    assert caught.value.diagnostics["git_proxy_enabled"] is bool(proxy)
    rendered = str(caught.value) + json.dumps(caught.value.diagnostics)
    for secret in (stderr, "127.0.0.1", "18080", "remote.invalid"):
        assert secret not in rendered


@pytest.mark.parametrize("operation", [*sorted(sync.GIT_OPERATIONS), "untrusted-command-secret"])
def test_git_operation_is_an_allowlisted_subcommand(tmp_path, git_subprocess, operation):
    git = standalone_git(tmp_path)
    git_subprocess(git, "import sys; sys.exit(1)")
    with pytest.raises(sync.GitError) as caught:
        git.run(operation, "fetch")
    assert caught.value.diagnostics["git_op"] == (
        operation if operation in sync.GIT_OPERATIONS else "unknown"
    )


@pytest.mark.parametrize("batch", [False, True])
def test_git_timer_has_priority_over_failed_exit_and_batch_pipe_errors(
    tmp_path, git_subprocess, batch
):
    git = standalone_git(tmp_path)
    children = git_subprocess(
        git, "import sys, time; sys.stderr.write('wrong version number'); time.sleep(30)"
    )
    with pytest.raises(sync.GitError, match="^git_timeout$") as caught:
        with git.process(["fetch"], batch=batch, timeout_seconds=0.1) as child:
            assert child.stdout.read() == b""
            # Both failed-exit and batch parsing errors used to hide the timeout.
            sync.require(False, "git_blob" if batch else "git_failed")
    diagnostic = caught.value.diagnostics
    assert diagnostic["git_op"] == "fetch"
    assert diagnostic["git_timed_out"] is True
    assert diagnostic["git_error_class"] == "network_timeout"
    assert diagnostic["git_exit_code"] == children[0][0].returncode != 0
    assert diagnostic["git_duration_seconds"] >= 0


def test_git_real_batch_broken_pipe_preserves_timeout_and_closes_all_streams(
    tmp_path, git_subprocess
):
    git = standalone_git(tmp_path)
    children = git_subprocess(git, "import time; time.sleep(30)")
    with pytest.raises(sync.GitError, match="^git_timeout$") as caught:
        with git.process(["cat-file", "--batch"], batch=True, timeout_seconds=0.1) as child:
            assert child.stdout.read() == b""  # The timer has killed the child.
            child.stdin.write(b"a" * 40 + b"\n")  # A real buffered object request.
            child.stdin.flush()  # Real EPIPE, including a second flush on close.
    diagnostic = caught.value.diagnostics
    assert diagnostic["git_error_class"] == "network_timeout"
    assert diagnostic["git_timed_out"] is True
    child = children[0][0]
    assert child.returncode != 0
    assert child.stdin.closed and child.stdout.closed and child.stderr.closed


@pytest.mark.parametrize("original_error", ["git_failed", "git_blob"])
def test_git_batch_close_does_not_replace_an_original_failure(
    tmp_path, git_subprocess, original_error
):
    git = standalone_git(tmp_path)
    git_subprocess(git, "import sys; sys.exit(128)")
    error_type = sync.GitError if original_error == "git_failed" else sync.SyncError
    with pytest.raises(error_type, match=f"^{original_error}$"):
        with git.process(["cat-file", "--batch"], batch=True, timeout_seconds=5) as child:
            assert child.stdout.read() == b""
            child.stdin.write(b"b" * 40 + b"\n")
            sync.require(False, original_error)


def test_git_success_and_accepted_nonzero_exit_remain_compatible(tmp_path, git_subprocess):
    git = standalone_git(tmp_path)
    children = git_subprocess(git, "import sys; sys.stdout.write('object'); sys.exit(1)")
    assert git.run("rev-parse", accepted=(1,)) == (b"object", 1)
    assert len(children) == 1  # No implicit alternate proxy/direct retry.


@pytest.mark.skipif(os.name != "posix", reason="Git helper process groups require POSIX")
def test_git_timeout_kills_helpers_holding_the_pipes_open(tmp_path, git_subprocess):
    git = standalone_git(tmp_path)
    git_subprocess(
        git, "import os, time; pid = os.fork(); os._exit(128) if pid else time.sleep(30)"
    )
    with pytest.raises(sync.GitError, match="^git_timeout$") as caught:
        git.run("fetch", timeout_seconds=0.2)
    assert caught.value.diagnostics["git_timed_out"] is True
    assert caught.value.diagnostics["git_duration_seconds"] < 5


@pytest.mark.skipif(os.name != "posix", reason="Detached pipe holders require POSIX")
@pytest.mark.parametrize("operation", ["timeout", "success", "failed"])
def test_git_stderr_detached_holder_does_not_outlive_the_shared_deadline(
    tmp_path, git_subprocess, operation
):
    git = standalone_git(tmp_path)
    pid_file = tmp_path / "stderr-holder.pid"
    # The grandchild inherits ONLY stderr and escapes the Git process group.
    # Its finite lifetime also bounds the test when cleanup itself regresses.
    git_subprocess(
        git,
        "import os, pathlib, subprocess, sys, time; "
        "holder = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(2)'], "
        "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, start_new_session=True); "
        f"pathlib.Path({str(pid_file)!r}).write_text(str(holder.pid)); "
        "sys.stdout.buffer.write(b'object'); sys.stdout.flush(); "
        + (
            "time.sleep(30)"
            if operation == "timeout"
            else f"os._exit({128 if operation == 'failed' else 0})"
        ),
    )
    started = time.monotonic()
    try:
        if operation == "success":
            assert git.run("fetch", timeout_seconds=0.2) == (b"object", 0)
        else:
            with pytest.raises(
                sync.GitError, match="^git_timeout$" if operation == "timeout" else "^git_failed$"
            ) as caught:
                git.run("fetch", timeout_seconds=0.2)
            assert caught.value.diagnostics["git_timed_out"] is (operation == "timeout")
        assert time.monotonic() - started < 0.6
        assert not any(thread.name == "report-sync-git-stderr" for thread in threading.enumerate())
    finally:
        if pid_file.exists():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(int(pid_file.read_text()), signal.SIGKILL)


def test_git_stderr_is_drained_but_capture_remains_bounded(tmp_path, monkeypatch, git_subprocess):
    git = standalone_git(tmp_path)
    sizes = []
    classify = sync.git_error_class

    def measured(stderr, **kwargs):
        sizes.append(len(stderr))
        return classify(stderr, **kwargs)

    monkeypatch.setattr(sync, "git_error_class", measured)
    git_subprocess(
        git,
        "import sys; sys.stderr.buffer.write(b'wrong version number\\n' + b'x' * (4 * 1024 * 1024)); "
        "sys.stderr.flush(); sys.exit(128)",
    )
    with pytest.raises(sync.GitError) as caught:
        git.run("fetch", timeout_seconds=5)
    assert sizes == [sync.GIT_STDERR_BYTES] == [16 * 1024]
    assert caught.value.diagnostics["git_error_class"] == "tls_protocol"
    assert caught.value.diagnostics["git_timed_out"] is False


def test_git_output_limit_still_reaps_child_and_drains_stderr(tmp_path, git_subprocess):
    git = standalone_git(tmp_path)
    git_subprocess(
        git,
        "import sys; sys.stderr.buffer.write(b'x' * (2 * 1024 * 1024)); "
        "sys.stdout.buffer.write(b'y' * (2 * 1024 * 1024)); sys.stdout.flush()",
    )
    with pytest.raises(sync.SyncError, match="^git_output_limit$"):
        git.run("cat-file", limit=32, timeout_seconds=5)


@pytest.mark.parametrize("timed_out", [False, True])
@pytest.mark.parametrize("proxy_refused", [False, True])
def test_git_error_json_and_state_never_include_credentials(
    repository, monkeypatch, git_subprocess, capsys, timed_out, proxy_refused
):
    r = repository
    r.options.proxy = "http://127.0.0.1:18080/explicit-proxy-location"
    git = r.publisher.git = sync.Git(r.options, r.publisher.stop)
    if timed_out:
        timer = threading.Timer

        def quick_timer(interval, callback):
            assert interval == 120  # Production keeps the existing timeout.
            return timer(0.1, callback)

        monkeypatch.setattr(sync.threading, "Timer", quick_timer)
    stderr = (
        "Authorization: Bearer super-secret-token\n"
        "https://alice:topsecret@github.com/private-repo?token=secret-query\n"
        "http://proxy-secret-999.invalid:18080\n"
        + (
            "Failed to connect to 127.0.0.1 port 18080: Connection refused"
            if proxy_refused
            else "SSL routines::wrong version number"
        )
    )
    git_subprocess(
        git,
        f"import sys, time; sys.stderr.write({stderr!r}); sys.stderr.flush(); "
        + ("time.sleep(30)" if timed_out else "sys.exit(128)"),
    )
    with pytest.raises(sync.GitError) as caught:
        git.local("fetch")
    # Exercise the real Publisher.execute -> main -> emit JSON-line boundary.
    monkeypatch.setattr(sync, "Publisher", lambda *_: r.publisher)
    assert sync.main(["--once"]) == 1
    output = capsys.readouterr()
    result = json.loads(output.out)
    assert set(result) == {
        "status",
        "stage",
        "reason",
        "git_op",
        "git_exit_code",
        "git_error_class",
        "git_timed_out",
        "git_proxy_enabled",
        "git_duration_seconds",
    }
    assert result["status"] == "error" and result["stage"] == "git"
    assert result["reason"] == ("git_timeout" if timed_out else "git_failed")
    assert result["git_op"] == "fetch"
    assert result["git_exit_code"] == (
        -9 if timed_out and os.name == "posix" else 1 if timed_out else 128
    )
    assert result["git_error_class"] == (
        "network_timeout" if timed_out else "proxy_connect" if proxy_refused else "tls_protocol"
    )
    assert result["git_proxy_enabled"] is True and result["git_timed_out"] is timed_out
    state_json = (r.publisher.state_dir / "state.json").read_text()
    assert json.loads(state_json)["sync_failure_total"]["git"] == 1
    # State schema stays unchanged; each JSON error line carries diagnostics.
    assert not any(key.startswith("git_") for key in json.loads(state_json))
    rendered = (
        output.out + output.err + state_json + str(caught.value) + repr(caught.value.diagnostics)
    )
    for secret in (
        "Authorization",
        "Bearer",
        "super-secret-token",
        "alice",
        "topsecret",
        "private-repo",
        "secret-query",
        "proxy-secret-999",
        "127.0.0.1",
        "18080",
        "explicit-proxy-location",
        "wrong version number",
        "https://",
        "http://",
    ):
        assert secret not in rendered


def test_topic_shards_follow_the_published_index(repository):
    r = repository
    assert r.once()["status"] == "published"
    path = "public/word-reports/topics.json"
    index = json.loads((r.repo / path).read_bytes())
    index["topics"].append(dict(index["topics"][0], id="second", title="第二个专题"))
    raw = json_bytes(index)
    r.write(path, raw)
    r.commit()
    assert r.once()["status"] == "published"
    with r.publisher.active() as snapshot:
        prefix = "word-reports/topic-index/" + hashlib.sha256(raw).hexdigest() + "/"
        shards = {name for name in snapshot.files if name.startswith("word-reports/topic-index/")}
        assert shards == {prefix + "example.json", prefix + "second.json"}
        for topic in index["topics"]:
            name = prefix + topic["id"] + ".json"
            data = snapshot.root.read(name, size=snapshot.files[name]["size"])
            assert json.loads(data) == {"schemaVersion": index["schemaVersion"], "topics": [topic]}


def test_topic_shards_cannot_be_supplied_by_the_content_tree(repository):
    r = repository
    first = r.once()
    r.write("public/word-reports/topic-index/fake/example.json", b"{}")
    r.commit()
    result = r.publisher.execute("once")
    assert result["status"] == "error" and result["reason"] == "topic_shard"
    with r.publisher.active() as snapshot:
        assert snapshot.snapshot_id == first["active_snapshot_id"]


@pytest.mark.parametrize("kind", ["word", "feedback", "both"])
def test_one_commit_two_trees_and_full_archive(repository, kind):
    r = repository
    first = r.once()
    assert first["status"] == "published"
    assert first["active_format"] == REPORTS_V2
    r.write("README.md", b"release notes")
    r.write("src/pages/workbench.test.tsx", b"test")
    if kind in {"word", "both"}:
        r.write("public/word-reports/live.json", b"new word bytes")
    if kind in {"feedback", "both"}:
        r.feedback("new feedback")
    commit = r.commit()
    second = r.once()
    assert second["status"] == "published"
    assert second["active_source_commit"] == commit
    assert second["active_snapshot_id"] != first["active_snapshot_id"]
    assert not second["pending_app_release"]
    assert second["active_reports_tree_oid"] == r.git("rev-parse", "HEAD:public/word-reports")
    assert second["active_feedback_tree_oid"] == r.git("rev-parse", "HEAD:public/feedback-pages")
    with r.publisher.active() as snapshot:
        assert len(
            [name for name in snapshot.files if name.startswith("feedback-pages/documents/")]
        ) == (4 if kind != "word" else 2)
    assert r.once()["status"] == "noop"


def test_contract_revert_rechecks_pending_changes_without_republishing(repository):
    r = repository
    initial = r.once()
    r.write(".github/workflows/pages.yml", b"ci")
    r.write("server/scripts/ci_backend_shard.py", b"shard")
    r.write("docs/architecture/live-reports-v1.md", b"docs")
    r.write("server/tests/test_live_reports_sync.py", b"test")
    source = SCRIPT.read_bytes()
    r.write("scripts/sync_live_reports.py", bytes([source[0] ^ 1]) + source[1:])
    r.commit()
    waiting = r.once()
    assert waiting["status"] == "waiting_app_release"
    assert waiting["pending_app_changed_files_count"] == 1

    r.write("scripts/sync_live_reports.py", source)
    head = r.commit()
    result = r.once()
    assert result["status"] == "noop"
    assert not result["pending_app_release"] and result["pending_app_changed_files_count"] == 0
    assert result["app_baseline_commit"] == result["active_source_commit"] == r.first
    assert result["last_accepted_commit"] == head
    assert r.publisher.pointer() == initial["active_snapshot_id"]


@pytest.mark.parametrize(
    "source,target",
    [
        ("index.html", "public/word-reports/moved-app.html"),
        ("public/word-reports/catalog.json", "moved-catalog.json"),
    ],
)
def test_renames_across_the_static_boundary_require_an_app_release(repository, source, target):
    r = repository
    initial = r.once()
    r.git("mv", source, target)
    commit = r.commit()
    assert r.git("diff", "--name-status", "--find-renames", r.first, commit).startswith("R100")
    result = r.once()
    assert result["status"] == "waiting_app_release" and result["pending_app_release"]
    assert result["last_accepted_commit"] == r.first
    assert r.publisher.pointer() == initial["active_snapshot_id"]


@pytest.mark.parametrize(
    "name",
    [
        *sorted(path.decode() for path in sync.CONTRACT_FILES),
        "src/features/reader/snapshot.ts",
        "src/features/reader/new-protocol.ts",
    ],
)
def test_mixed_changes_wait_for_explicit_deployed_app_confirmation(repository, name):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    r.feedback("new reader")
    r.write(name, b"application change")
    commit = r.commit()
    pending = r.once()
    assert pending["status"] == "waiting_app_release"
    assert pending["pending_app_release"]
    assert pending["contract_change_count"] == pending["pending_app_changed_files_count"] == 1
    assert pending["blocking_reason"] == pending["last_error_code"] == "render_contract_changed"
    assert pending["last_accepted_commit"] == r.first
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    rejected = r.confirm(r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "unreleased_app_changes"
    rejected = r.confirm(commit, health_commit=r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "deployed_health_commit"
    rejected = r.confirm(commit, backend_commit=r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "deployed_backend_commit"
    confirmed = r.confirm(commit)
    assert confirmed["status"] == "app_baseline_confirmed"
    assert not confirmed["pending_app_release"]
    assert all(confirmed[key] == value for key, value in sync.GUARD_DEFAULTS.items())
    assert confirmed["app_baseline_receipt_sha256"]
    assert confirmed["app_baseline_confirmed_at"]
    assert r.once()["status"] == "published"
    r.feedback("pure static after deployment")
    r.commit()
    assert not r.once()["pending_app_release"]
    assert initial["active_snapshot_id"] != r.publisher.pointer()


@pytest.mark.parametrize(
    "name",
    [
        "src/pages/WorkbenchAgentWorkspace.tsx",
        "src/pages/workbench-agent-skills.ts",
        "src/pages/workbench-material-manifest-api.ts",
        "src/pages/WorkbenchProjectJudgments.tsx",
        "server/src/research_workbench/agent_runtime/chat.py",
        "server/src/research_workbench/agent_skills/material_manifest.py",
        "server/src/research_workbench/project_judgments/api.py",
        "server/src/research_workbench/research/jobs.py",
        "engine/src/research_execution/app.py",
        "docs/architecture/live-reports-v1.md",
        "server/tests/test_live_reports_sync.py",
        "src/features/reader/snapshot.test.ts",
        "src/features/reader/__fixtures__/snapshot.ts",
        "src/pages/daily-report-v2.test.tsx",
        ".github/workflows/pages.yml",
        "package.json",
        "public/feedback-pages-evil/a.json",
        "public/word-reports-old/a.json",
        "config/site.json",
        "new-business-module.py",
    ],
)
def test_ordinary_changes_publish_a_complete_new_issue_and_keep_baseline(repository, name):
    r = repository
    initial = r.once()
    report_path = r.daily()
    r.write(name, b"ordinary change")
    commit = r.commit()
    result = r.once()
    assert result["status"] == "published" and not result["pending_app_release"]
    assert result["app_change_count"] == result["non_blocking_app_change_count"]
    assert result["contract_change_count"] == result["pending_app_changed_files_count"] == 0
    assert result["blocking_reason"] is result["last_error_code"] is None
    assert result["app_baseline_commit"] == r.first
    assert result["active_source_commit"] == result["last_accepted_commit"] == commit
    assert result["active_snapshot_id"] != initial["active_snapshot_id"]
    with r.publisher.active() as snapshot:
        assert (
            snapshot.root.read(report_path.removeprefix("public/"))
            == (r.repo / report_path).read_bytes()
        )
        catalog = json.loads(snapshot.root.read("word-reports/catalog.json"))
        assert max(catalog["days"]) == "2026-12-02"
    # Use the real activation consumer too; the complete issue must load cleanly.
    manager = LiveReportsManager(r.publisher.reports)
    try:
        manager.initialize()
        assert manager.summary()["activeSourceCommit"] == commit
        assert manager.summary()["degraded"] is False
    finally:
        manager.close()
    noop = r.once()
    assert noop["status"] == "noop" and not noop["pending_app_release"]
    # Ordinary newer commits must not prevent Stage B confirming the deployed baseline.
    assert r.confirm(r.first)["status"] == "app_baseline_confirmed"


def test_business_diagnostics_count_without_turning_into_a_release_gate(repository):
    r = repository
    r.once()
    r.daily()
    for name in ("server/business.py", "engine/worker.py", "src/pages/WorkbenchChat.tsx"):
        r.write(name, b"ordinary")
    r.commit()
    published = r.once()
    assert published["app_change_count"] == published["non_blocking_app_change_count"] == 3
    assert published["contract_change_count"] == 0
    assert r.publisher.status()["non_blocking_app_change_count"] == 3
    r.write("src/features/reader/snapshot.ts", b"new contract")
    r.commit()
    blocked = r.once()
    assert blocked["app_change_count"] == 4 and blocked["contract_change_count"] == 1
    assert blocked["non_blocking_app_change_count"] == 3
    assert blocked["active_source_commit"] == published["active_source_commit"]


@pytest.mark.parametrize(
    "case,code",
    [
        ("catalog_future", "snapshot_catalog_schema_unsupported"),
        ("catalog_bool", "snapshot_catalog_schema_unsupported"),
        ("catalog_missing_version", "snapshot_catalog_schema_unsupported"),
        ("report_future", "snapshot_report_schema_unsupported"),
        ("report_bool", "snapshot_report_schema_unsupported"),
        ("report_missing_version", "snapshot_report_schema_unsupported"),
        ("historical_future", "snapshot_report_schema_unsupported"),
        ("flow_future", "snapshot_flow_index_schema_unsupported"),
        ("topics_future", "snapshot_topics_schema_unsupported"),
        ("catalog_view", "snapshot_view_unsupported"),
        ("report_view", "snapshot_view_unsupported"),
        ("report_view_null", "snapshot_view_unsupported"),
        ("report_view_number", "snapshot_view_unsupported"),
        ("report_wrong_view", "snapshot_view_unsupported"),
        ("record_view", "snapshot_view_unsupported"),
        ("record_schema", "snapshot_catalog_report_schema_mismatch"),
        ("catalog_current", "catalog_current"),
        ("catalog_counts", "report_counts"),
        ("catalog_reference", "reference"),
        ("catalog_missing", "snapshot_missing_index"),
        ("catalog_duplicate", "json_duplicate_key"),
        ("report_identity", "report_identity"),
        ("report_counts", "daily_structure"),
        ("report_json", "json_invalid"),
        ("feedback_release", "json_nonfinite"),
        ("feedback_index", "feedback_document_missing"),
    ],
)
def test_incompatible_or_damaged_new_snapshot_waits_without_touching_active(repository, case, code):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    report_path = r.daily()
    catalog_path = "public/word-reports/catalog.json"
    catalog = json.loads((r.repo / catalog_path).read_bytes())
    report = json.loads((r.repo / report_path).read_bytes())
    record = catalog["days"]["2026-12-02"]["versions"][0]
    if case == "catalog_future":
        catalog["schemaVersion"] = 99
    elif case == "catalog_bool":
        catalog["schemaVersion"] = True
    elif case == "catalog_missing_version":
        del catalog["schemaVersion"]
    elif case in ("report_future", "report_bool"):
        report["schemaVersion"] = 99 if case.endswith("future") else True
    elif case == "report_missing_version":
        del report["schemaVersion"]
    elif case == "historical_future":
        old = json.loads((r.repo / "public" / DAILY).read_bytes())
        old["schemaVersion"] = 99
        r.write("public/" + DAILY, json_bytes(old))
    elif case in ("flow_future", "topics_future"):
        path = (
            "public/word-reports/"
            + ("flow-index" if case.startswith("flow") else "topics")
            + ".json"
        )
        document = json.loads((r.repo / path).read_bytes())
        document["schemaVersion"] = 99
        r.write(path, json_bytes(document))
    elif case == "catalog_view":
        catalog["viewVersion"] = "pipeline-report-view/6"
    elif case.startswith("report_view") or case == "report_wrong_view":
        report["viewVersion"] = {
            "report_view": "pipeline-report-view/6",
            "report_view_null": None,
            "report_view_number": 5,
            "report_wrong_view": "pipeline-report-view/4",
        }[case]
    elif case == "record_view":
        record["viewVersion"] = "pipeline-report-view/6"
    elif case == "record_schema":
        record["schemaVersion"] = 1
    elif case == "catalog_current":
        catalog["days"]["2026-12-02"]["current"] = "f" * 64
    elif case == "catalog_counts":
        record["counts"]["upstream"] = 99
    elif case == "catalog_reference":
        record["path"] = "2026-12-02/" + "b" * 64 + "/missing.json"
    elif case == "report_identity":
        report["day"] = "2026-12-03"
    elif case == "report_counts":
        report["counts"]["upstream"] = 1
    elif case == "feedback_release":
        r.write("public/feedback-pages/release.json", b'{"inputs":NaN}')
    elif case == "feedback_index":
        index_path = "public/feedback-pages/index.json"
        index = json.loads((r.repo / index_path).read_bytes())
        index["/reports/latest"] = "f" * 64
        raw = json_bytes(index)
        r.write(index_path, raw)
        r.write(
            "public/feedback-pages/release.json",
            json_bytes(dict(inputs="c" * 64, index=hashlib.sha256(raw).hexdigest())),
        )
    r.write(report_path, b"{" if case == "report_json" else json_bytes(report))
    r.write(catalog_path, json_bytes(catalog))
    if case == "catalog_missing":
        (r.repo / catalog_path).unlink()
    elif case == "catalog_duplicate":
        r.write(catalog_path, b'{"schemaVersion":1,"schemaVersion":1,"days":{}}')
    commit = r.commit()
    result = r.once()
    assert result["status"] == "waiting_app_release"
    assert result["pending_app_release"] and result["blocking_reason"] == "snapshot_incompatible"
    assert result["last_error_code"] == code
    assert result["contract_change_count"] == result["non_blocking_app_change_count"] == 0
    assert result["upstream_commit"] == commit
    assert result["last_accepted_commit"] == result["active_source_commit"] == r.first
    assert result["active_snapshot_id"] == initial["active_snapshot_id"]
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    assert not list(r.publisher.staging.iterdir())
    status = sync.Publisher(r.options).status()
    assert status["last_error_code"] == code and status["pending_app_release"]


@pytest.mark.parametrize(
    "counts,code",
    [
        pytest.param(
            {"total": 1, "byRepository": {}}, "snapshot_topic_counts_mismatch", id="astra"
        ),
        pytest.param(
            {"total": 5, "byRepository": {"vllm": 2, "ascend": 2}},
            "snapshot_topic_counts_mismatch",
            id="nonempty-mismatch",
        ),
        *(
            pytest.param(value, "schema", id=f"counts-{label}")
            for label, value in (
                ("null", None),
                ("list", []),
                ("bool", True),
                ("int", 0),
                ("str", "counts"),
            )
        ),
        *(
            pytest.param({"total": value, "byRepository": {}}, "schema", id=f"total-{label}")
            for label, value in (
                ("bool", True),
                ("null", None),
                ("float", 1.0),
                ("str", "1"),
                ("negative", -1),
            )
        ),
        *(
            pytest.param({"total": 0, "byRepository": value}, "schema", id=f"repositories-{label}")
            for label, value in (
                ("null", None),
                ("list", []),
                ("bool", True),
                ("int", 0),
                ("str", "vllm"),
            )
        ),
        *(
            pytest.param(
                {"total": 1, "byRepository": {"vllm": value}},
                "schema",
                id=f"repository-count-{label}",
            )
            for label, value in (
                ("bool", True),
                ("null", None),
                ("float", 1.0),
                ("str", "1"),
                ("negative", -1),
            )
        ),
        pytest.param({"byRepository": {}}, "schema", id="missing-total"),
        pytest.param({"total": 0}, "schema", id="missing-repositories"),
    ],
)
def test_topic_counts_are_fail_closed_and_repairable(repository, monkeypatch, capsys, counts, code):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    path = "public/word-reports/topics.json"
    document = json.loads((r.repo / path).read_bytes())
    assert document["topics"][0]["counts"] == {"total": 0, "byRepository": {}}
    document["topics"][0]["counts"] = counts
    r.write(path, json_bytes(document))
    commit = r.commit()
    monkeypatch.setattr(sync, "Publisher", lambda *_: r.publisher)
    assert sync.main(["--once"]) == 0
    blocked = json.loads(capsys.readouterr().out)
    assert blocked["status"] == "waiting_app_release"
    assert blocked["pending_app_release"] and blocked["blocking_reason"] == "snapshot_incompatible"
    assert blocked["last_error_code"] == code
    assert blocked["upstream_commit"] == commit
    assert blocked["active_snapshot_id"] == initial["active_snapshot_id"]
    assert blocked["active_source_commit"] == initial["active_source_commit"]
    assert blocked["last_accepted_commit"] == initial["last_accepted_commit"]
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    assert not list(r.publisher.staging.iterdir())
    document["topics"][0]["counts"] = {"total": 1, "byRepository": {"vllm": 1}}
    r.write(path, json_bytes(document))
    repaired_commit = r.commit()
    repaired = r.once()
    assert repaired["status"] == "published" and not repaired["pending_app_release"]
    assert repaired["active_source_commit"] == repaired["last_accepted_commit"] == repaired_commit
    assert repaired["blocking_reason"] is repaired["last_error_code"] is None
    assert r.once()["status"] == "noop"


def test_topic_summary_counts_allow_selected_entries_and_independent_coverage(repository):
    r = repository
    r.once()
    path = "public/word-reports/topics.json"
    document = json.loads((r.repo / path).read_bytes())
    topic = document["topics"][0]
    topic["counts"] = {"total": 3, "byRepository": {"vllm": 2, "ascend": 1}}
    topic["entries"] = [
        dict(
            day=DAY,
            version=VERSION,
            workId="github:vllm-project/vllm#1",
            title="Selected entry",
            repository="vllm",
            url="https://github.com/vllm-project/vllm/pull/1",
            number="V1",
            label="Selected",
            reason="Example",
            method="manual",
            summary="Example",
        )
    ]
    topic["coverage"]["prs"] = 23
    assert topic["counts"]["total"] != len(topic["entries"]) != topic["coverage"]["prs"]
    r.write(path, json_bytes(document))
    commit = r.commit()
    published = r.once()
    assert published["status"] == "published" and not published["pending_app_release"]
    assert published["active_source_commit"] == published["last_accepted_commit"] == commit
    with r.publisher.active() as snapshot:
        assert json.loads(snapshot.root.read("word-reports/topics.json")) == document


@pytest.mark.parametrize("schema_version", [3, None, "2"], ids=["next-future", "null", "string"])
@pytest.mark.parametrize("name", ["catalog", "flow-index", "topics", "report"])
def test_exact_schema_boundaries_preserve_active(repository, name, schema_version):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    report_path = r.daily()
    path = report_path if name == "report" else f"public/word-reports/{name}.json"
    document = json.loads((r.repo / path).read_bytes())
    document["schemaVersion"] = schema_version
    r.write(path, json_bytes(document))
    r.commit()
    blocked = r.once()
    assert blocked["status"] == "waiting_app_release" and blocked["pending_app_release"]
    assert blocked["blocking_reason"] == "snapshot_incompatible"
    assert blocked["last_error_code"] == f"snapshot_{name.replace('-', '_')}_schema_unsupported"
    assert blocked["active_source_commit"] == initial["active_source_commit"]
    assert blocked["last_accepted_commit"] == initial["last_accepted_commit"]
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer


@pytest.mark.parametrize("field", sync.VIEW_FIELDS)
@pytest.mark.parametrize(
    "schema_version,view", [(1, "pipeline-report-view/5"), (2, "pipeline-report-view/4")]
)
def test_all_view_aliases_reject_cross_schema_contracts(repository, field, schema_version, view):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    path = r.daily()
    document = json.loads((r.repo / path).read_bytes())
    document.update(schemaVersion=schema_version, **{field: view})
    r.write(path, json_bytes(document))
    r.commit()
    blocked = r.once()
    assert blocked["status"] == "waiting_app_release" and blocked["pending_app_release"]
    assert blocked["blocking_reason"] == "snapshot_incompatible"
    assert blocked["last_error_code"] == "snapshot_view_unsupported"
    assert blocked["active_source_commit"] == initial["active_source_commit"]
    assert blocked["last_accepted_commit"] == initial["last_accepted_commit"]
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer


@pytest.mark.parametrize("field", [None, *sync.VIEW_FIELDS])
def test_supported_or_implicit_view_contract_keeps_pure_report_sync_compatible(repository, field):
    r = repository
    initial = r.once()
    path = r.daily()
    if field:
        report = json.loads((r.repo / path).read_bytes())
        report[field] = "pipeline-report-view/5"
        r.write(path, json_bytes(report))
    commit = r.commit()
    published = r.once()
    assert published["status"] == "published"
    assert published["active_source_commit"] == commit
    assert published["active_snapshot_id"] != initial["active_snapshot_id"]
    assert not published["pending_app_release"]
    assert all(published[key] == value for key, value in sync.GUARD_DEFAULTS.items())
    assert r.once()["status"] == "noop"


def test_repaired_snapshot_clears_wait_and_confirmation_cannot_bypass_schema(repository):
    r = repository
    r.once()
    path = r.daily()
    report = json.loads((r.repo / path).read_bytes())
    r.write(path, json_bytes({**report, "schemaVersion": 99}))
    commit = r.commit()
    assert r.once()["status"] == "waiting_app_release"
    assert r.confirm(commit)["status"] == "app_baseline_confirmed"
    assert r.once()["last_error_code"] == "snapshot_report_schema_unsupported"
    r.write(path, json_bytes(report))
    repaired = r.commit()
    result = r.once()
    assert result["status"] == "published" and result["active_source_commit"] == repaired
    assert result["last_error_code"] is result["blocking_reason"] is None
    assert not result["pending_app_release"]


def test_existing_v2_state_migrates_additive_diagnostics_without_resetting_old_fields():
    old = {
        key: value for key, value in sync.default_state().items() if key not in sync.GUARD_DEFAULTS
    }
    old.update(pending_app_release=True, pending_app_changed_files_count=26)
    migrated = sync.validate_state(old)
    assert all(migrated[key] == value for key, value in old.items())
    assert all(migrated[key] == value for key, value in sync.GUARD_DEFAULTS.items())
    assert sync.validate_state(migrated) == migrated


def test_new_installation_still_requires_explicit_baseline_confirmation(repository):
    r = repository
    with r.publisher.lock():
        r.publisher.state = sync.default_state()
        r.publisher.save_state()
    blocked = r.once()
    assert blocked["status"] == "waiting_app_release" and blocked["pending_app_release"]
    assert blocked["blocking_reason"] == "app_baseline_unconfirmed"
    assert blocked["last_accepted_commit"] is blocked["active_source_commit"] is None
    assert r.publisher.pointer() is None
    assert r.confirm(r.first)["status"] == "app_baseline_confirmed"
    assert r.once()["status"] == "published"


def test_status_once_cli_and_lock_contention_preserve_state(repository, monkeypatch, capsys):
    r = repository
    monkeypatch.setattr(sync, "Publisher", lambda *_: r.publisher)
    assert sync.main(["--once"]) == 0
    published = json.loads(capsys.readouterr().out)
    assert published["status"] == "published"
    assert sync.main(["--status"]) == 0
    status = json.loads(capsys.readouterr().out)
    assert status["status"] == "ok" and status["active_source_commit"] == r.first
    state = (r.publisher.state_dir / "state.json").read_bytes()
    with r.publisher.lock():
        busy = r.publisher.execute("once")
    assert busy == {"status": "error", "stage": "lock", "reason": "lock_busy"}
    assert (r.publisher.state_dir / "state.json").read_bytes() == state
    assert sync.main(["--once"]) == 0
    assert json.loads(capsys.readouterr().out)["status"] == "noop"


def test_same_head_legacy_state_and_v1_force_v2_rebuild(repository):
    r = repository
    r.once()
    sid, root = snapshot_build(r.root / "legacy")
    # Re-sign the fixture as the exact already accepted commit, as legacy production does.
    manifest = json.loads((root / "word-reports-release.json").read_bytes())
    manifest["sourceCommit"] = r.first
    raw = json_bytes(manifest)
    sid = hashlib.sha256(raw).hexdigest()
    (root / "word-reports-release.json").write_bytes(raw)
    root.rename(r.publisher.snapshots / sid)
    activate(r.publisher.reports, sid)
    state = r.publisher.load_state()
    for key in (
        "active_feedback_tree_oid",
        "active_format",
        "app_baseline_commit",
        "app_baseline_checked_head",
        "app_baseline_confirmed_at",
        "app_baseline_receipt_sha256",
    ):
        del state[key]
    state.update(
        version=1,
        active_snapshot_id=sid,
        active_source_commit=r.first,
        pending_app_release=True,
        pending_app_changed_files_count=26,
    )
    with r.publisher.lock():
        sync.atomic_json(r.publisher.state_dir, "state.json", state)
    first = r.publisher.load_state()
    second = sync.validate_state(first)
    assert first == second and first["version"] == 2
    assert first["pending_app_release"]
    result = r.once()
    assert result["status"] == "published"
    assert result["active_format"] == REPORTS_V2
    assert result["pending_app_release"] and result["pending_app_changed_files_count"] == 26
    assert r.once()["status"] == "noop"
    # A stale feedback tree marker also forces a complete rebuild at the same head.
    with r.publisher.lock():
        r.publisher.state = r.publisher.load_state()
        r.publisher.state["active_feedback_tree_oid"] = "0" * 40
        r.publisher.save_state()
    assert r.once()["status"] == "published"


@pytest.mark.parametrize(
    "fault", ["before_seal", "after_seal", "after_journal", "before_active", "after_active"]
)
def test_publication_crash_recovery_obeys_active_commit_point(repository, monkeypatch, fault):
    r = repository
    initial = r.once()
    pointer = r.publisher.pointer()
    r.feedback("next batch")
    commit = r.commit()
    name = (
        "seal"
        if "seal" in fault
        else "save_state"
        if fault == "after_journal"
        else "replace_active"
    )
    original = getattr(r.publisher, name)
    crashed = False

    def crash(*args, **kwargs):
        nonlocal crashed
        trigger = not crashed and (
            name != "save_state" or r.publisher.state["pending_publication"] is not None
        )
        if trigger and fault.startswith("before"):
            crashed = True
            raise SystemExit("simulated power loss")
        result = original(*args, **kwargs)
        if trigger:
            crashed = True
            raise SystemExit("simulated power loss")
        return result

    monkeypatch.setattr(r.publisher, name, crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("once")
    monkeypatch.setattr(r.publisher, name, original)
    assert (r.publisher.pointer() != pointer) == (fault == "after_active")
    # Recovery itself must not pretend an unpublished intent was ever visible.
    result = r.publisher.execute("resume")
    assert result["status"] == "resumed"
    assert result["pending_publication"] is None
    assert result["active_source_commit"] == (
        commit if fault == "after_active" else initial["active_source_commit"]
    )
    final = r.once()
    assert final["status"] == ("noop" if fault == "after_active" else "published")
    assert final["active_source_commit"] == commit
    assert not list(r.publisher.staging.iterdir())


def test_rollback_pairs_indexes_and_retains_hashes_while_paused(repository):
    r = repository
    first = r.once()
    with r.publisher.active() as old:
        old_pair = [
            old.root.read("feedback-pages/" + name) for name in ("index.json", "release.json")
        ]
    r.feedback("later historical archive")
    r.write("public/word-reports/live.json", b"later word")
    r.commit()
    latest = r.once()
    with r.publisher.active() as new:
        hashes = {
            name: dict(meta)
            for name, meta in new.files.items()
            if sync.is_immutable_report_path(name)
        }
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "rolled_back"
    assert result["paused"] and result["pause_reason"] == "rollback"
    assert result["active_snapshot_id"] not in {
        first["active_snapshot_id"],
        latest["active_snapshot_id"],
    }
    with r.publisher.active() as snapshot:
        assert [
            snapshot.root.read("feedback-pages/" + name) for name in ("index.json", "release.json")
        ] == old_pair
        assert all(dict(snapshot.files[name]) == metadata for name, metadata in hashes.items())
    assert r.once()["status"] == "paused"
    assert r.publisher.execute("resume")["status"] == "resumed"
    assert r.once()["status"] == "published"


@pytest.mark.parametrize("io_errno", [errno.EMFILE, errno.EIO])
def test_rollback_io_fault_in_other_valid_history_aborts_without_losing_urls(
    repository, monkeypatch, io_errno
):
    from PIL import Image
    from test_static_cache_and_live_reports import v2_snapshot_build

    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    pixels = io.BytesIO()
    with Image.new("RGB", (2, 2), "green") as image:
        image.save(pixels, format="PNG")
    raw = pixels.getvalue()
    historical_media = f"feedback-pages/media/{hashlib.sha256(raw).hexdigest()}.png"
    third, third_root = v2_snapshot_build(
        r.root / "other-history",
        text="Archive present only in the third history",
        mutate=lambda data, _manifest: data.update({historical_media: raw}),
    )
    third_root.rename(r.publisher.snapshots / third)
    third_snapshot = sync.validate_snapshot(r.publisher.snapshots / third, third)
    try:
        retained = {
            name: dict(metadata)
            for name, metadata in third_snapshot.files.items()
            if sync.is_immutable_report_path(name)
        }
    finally:
        third_snapshot.release()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    validate = sync.validate_snapshot
    faulted = False

    def transient_fault(directory, snapshot_id=None):
        nonlocal faulted
        if snapshot_id == third and not faulted:
            faulted = True
            raise OSError(io_errno, "simulated historical I/O failure")
        return validate(directory, snapshot_id)

    monkeypatch.setattr(sync, "validate_snapshot", transient_fault)
    failed = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert faulted and failed["status"] == "error"
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"
    assert state["pending_publication"] is None
    retried = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert retried["status"] == "rolled_back" and retried["paused"]
    with r.publisher.active() as snapshot:
        assert historical_media in snapshot.files
        assert all(dict(snapshot.files[name]) == metadata for name, metadata in retained.items())


@pytest.mark.parametrize(
    "error_type",
    [OSError, gzip.BadGzipFile, EOFError, zlib.error],
    ids=["io_without_errno", "bad_gzip", "truncated_gzip", "invalid_deflate"],
)
def test_rollback_classifies_third_history_gzip_failure(repository, monkeypatch, error_type):
    from test_static_cache_and_live_reports import v2_snapshot_build

    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    third, third_root = v2_snapshot_build(
        r.root / "gzip-history", text="Immutable URL unique to the third history"
    )
    third_root.rename(r.publisher.snapshots / third)
    history = sync.validate_snapshot(r.publisher.snapshots / third, third)
    try:
        assert history.encodings
        retained = {
            name: dict(metadata)
            for name, metadata in history.files.items()
            if sync.is_immutable_report_path(name)
        }
    finally:
        history.release()
    with r.publisher.active() as current:
        unique = set(retained) - set(current.files)
    assert unique
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    failure = error_type("read failed")
    if error_type is OSError:
        assert failure.errno is None
    validate = sync.validate_snapshot
    read = gzip.GzipFile.read
    checking_third, faulted = False, False
    observed = []

    def validate_history(directory, snapshot_id=None):
        nonlocal checking_third
        checking_third = snapshot_id == third
        try:
            return validate(directory, snapshot_id)
        except (OSError, sync.ReleaseValidationError) as error:
            if checking_third:
                observed.append(error)
            raise
        finally:
            checking_third = False

    def interrupted_read(compressed, *args, **kwargs):
        nonlocal faulted
        if checking_third and not faulted:
            faulted = True
            raise failure
        return read(compressed, *args, **kwargs)

    monkeypatch.setattr(sync, "validate_snapshot", validate_history)
    monkeypatch.setattr(gzip.GzipFile, "read", interrupted_read)
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert faulted and len(observed) == 1
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"
    assert state["pending_publication"] is None
    if error_type is OSError:
        assert observed[0] is failure  # The exact errno-less I/O error survives decoding.
        assert result["status"] == "error"
        assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
        retried = r.publisher.execute("rollback", first["active_snapshot_id"])
        assert retried["status"] == "rolled_back" and retried["paused"]
        with r.publisher.active() as snapshot:
            assert all(
                dict(snapshot.files[name]) == metadata for name, metadata in retained.items()
            )
    else:
        assert isinstance(observed[0], sync.ReleaseValidationError)
        assert observed[0].reason == "encoding_gzip" and observed[0].__cause__ is failure
        assert result["status"] == "rolled_back" and result["paused"]
        with r.publisher.active() as snapshot:
            assert not unique.intersection(snapshot.files)


def test_rollback_skips_only_proven_invalid_historical_contract(repository):
    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    invalid = r.publisher.snapshots / ("0" * 64)
    invalid.mkdir()
    (invalid / "LEASE").write_bytes(b"")
    (invalid / sync.REPORTS_MANIFEST).write_bytes(b"not a snapshot")
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "rolled_back" and result["paused"]


def test_unconfirmed_activation_retries_on_noop_with_a_rate_limit(repository, monkeypatch):
    r = repository
    now = [100.0]
    real_time = sync.time

    class Clock:
        def monotonic(self):
            return now[0]

        def __getattr__(self, name):
            return getattr(real_time, name)

    frame = {"activeSnapshotId": "not loaded yet", "degraded": False}
    calls = []

    class Health:
        def open(self, url, timeout):
            calls.append((url, timeout))
            response = io.BytesIO(json_bytes({"liveReports": dict(frame)}))
            response.status = 200
            return response

    monkeypatch.setattr(sync, "time", Clock())
    monkeypatch.setattr(sync.urllib.request, "build_opener", lambda *_: Health())
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.options.healthz_url = "http://127.0.0.1/healthz"
    first = r.once()
    snapshot_id = first["active_snapshot_id"]
    assert first["status"] == "published" and not first["activation_verified"]
    assert len(calls) == 3
    snapshots = set(r.publisher.snapshots.iterdir())
    monkeypatch.setattr(r.publisher, "seal", lambda *_: pytest.fail("A retry must not republish"))
    frame.update(activeSnapshotId=snapshot_id, degraded=False)
    early = r.once()
    assert early["status"] == "noop" and not early["activation_verified"]
    assert len(calls) == 3
    # Degraded, stale, absent and false-like values cannot confirm activation.
    for unhealthy in (
        {"activeSnapshotId": snapshot_id, "degraded": True},
        {"activeSnapshotId": "0" * 64, "degraded": False},
        {"activeSnapshotId": snapshot_id},
        {"activeSnapshotId": snapshot_id, "degraded": 0},
    ):
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        frame.clear()
        frame.update(unhealthy)
        before = len(calls)
        result = r.once()
        assert result["status"] == "noop" and not result["activation_verified"]
        assert len(calls) == before + 3
        r.once()
        assert len(calls) == before + 3  # No additional probe within the interval.
    now[0] += sync.ACTIVATION_RETRY_SECONDS
    frame.clear()
    frame.update(activeSnapshotId=snapshot_id, degraded=False)
    before = len(calls)
    confirmed = r.once()
    assert confirmed["status"] == "noop" and confirmed["activation_verified"]
    assert confirmed["active_snapshot_id"] == snapshot_id and len(calls) == before + 1
    assert r.publisher.load_state()["activation_verified"]
    assert set(r.publisher.snapshots.iterdir()) == snapshots
    now[0] += sync.ACTIVATION_RETRY_SECONDS
    r.once()
    assert len(calls) == before + 1


def test_recovery_rechecks_activation_without_republishing(repository, monkeypatch):
    r = repository
    r.once()
    r.feedback("crash after pointer replacement")
    r.commit()
    replace = r.publisher.replace_active

    def crash(snapshot_id):
        replace(snapshot_id)
        raise SystemExit("simulated crash before bookkeeping")

    monkeypatch.setattr(r.publisher, "replace_active", crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("once")
    monkeypatch.setattr(r.publisher, "replace_active", replace)
    snapshot_id = r.publisher.pointer()
    snapshots = set(r.publisher.snapshots.iterdir())
    probes = []

    class Health:
        def open(self, url, timeout):
            probes.append(url)
            response = io.BytesIO(
                json_bytes({"liveReports": {"activeSnapshotId": snapshot_id, "degraded": False}})
            )
            response.status = 200
            return response

    monkeypatch.setattr(sync.urllib.request, "build_opener", lambda *_: Health())
    monkeypatch.setattr(r.publisher, "seal", lambda *_: pytest.fail("Recovery must not republish"))
    r.options.healthz_url = "http://127.0.0.1/healthz"
    result = r.once()
    assert result["status"] == "noop" and result["activation_verified"]
    assert result["pending_publication"] is None
    assert result["active_snapshot_id"] == snapshot_id and len(probes) == 1
    assert set(r.publisher.snapshots.iterdir()) == snapshots


@pytest.mark.parametrize("mode", ["100755", "120000", "160000"])
def test_git_rejects_non_regular_feedback_modes(repository, mode):
    r = repository
    r.once()
    oid = r.git("rev-parse", "HEAD" if mode == "160000" else "HEAD:index.html")
    name = "public/feedback-pages/documents/" + "f" * 64 + ".json"
    r.git("update-index", "--add", "--cacheinfo", mode + "," + oid + "," + name)
    r.git("commit", "-qm", "hostile mode fixture")
    before = r.publisher.pointer()
    result = r.publisher.execute("once")
    assert result["status"] == "error" and result["reason"] == "git_entry"
    assert r.publisher.pointer() == before


def test_bad_candidate_does_not_publish_and_fetch_is_frozen(repository, monkeypatch):
    r = repository
    r.once()
    r.feedback("frozen commit")
    commit = r.commit()
    original = sync.Git.extract

    def moved(git, frozen, destination):
        r.feedback("remote moved after fetch")
        r.commit()
        assert frozen == commit
        return original(git, frozen, destination)

    monkeypatch.setattr(sync.Git, "extract", moved)
    assert r.once()["active_source_commit"] == commit
    monkeypatch.setattr(sync.Git, "extract", original)
    assert r.once()["active_source_commit"] == r.git("rev-parse", "HEAD")
    r.write("public/feedback-pages/release.json", b'{"inputs":NaN}')
    r.commit()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    rejected = r.once()
    assert rejected["status"] == "waiting_app_release"
    assert rejected["last_error_code"] == "json_nonfinite"
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer


@pytest.mark.skipif(os.name != "posix", reason="POSIX cross-process flock/GC contract")
def test_gc_respects_shared_snapshot_lease(repository):
    r = repository
    r.options.gc_keep_count = 1
    first = r.once()
    manager = LiveReportsManager(r.publisher.reports)
    manager.reload_if_changed()
    held = manager.acquire()
    try:
        r.feedback("next")
        r.commit()
        result = r.once()
        assert result["gc"]["skipped_leased"] == 1
        manager.reload_if_changed()
        assert (r.publisher.snapshots / first["active_snapshot_id"]).exists()
        held.release()
        held = None
        assert r.once()["gc"]["deleted"] == 1
    finally:
        if held:
            held.release()
        manager.close()


@pytest.mark.parametrize("path", ["relative", "../unsafe"])
def test_sync_path_requires_absolute_no_parent(path):
    with pytest.raises(sync.SyncError, match="unsafe_path"):
        sync.safe_path(path)


def test_legacy_pending_journal_migration_preserves_pause_and_flags():
    state = sync.default_state()
    for key in (
        "active_feedback_tree_oid",
        "active_format",
        "app_baseline_commit",
        "app_baseline_checked_head",
        "app_baseline_confirmed_at",
        "app_baseline_receipt_sha256",
    ):
        del state[key]
    state.update(
        version=1,
        pending_app_release=True,
        pending_app_changed_files_count=26,
        paused=True,
        pause_reason="rollback",
    )
    state["pending_publication"] = dict(
        snapshot_id="a" * 64,
        previous_id=None,
        source_commit="b" * 40,
        tree_oid="c" * 40,
        rollback=True,
        timestamp=1,
        at="2026-12-01T00:00:00Z",
    )
    migrated = sync.validate_state(state)
    assert migrated["paused"] and migrated["pending_app_release"]
    assert migrated["pending_publication"]["format"] == REPORTS_V1
    assert sync.validate_state(migrated) == migrated


def test_rollback_crash_after_pointer_keeps_pause_during_recovery(repository, monkeypatch):
    r = repository
    first = r.once()
    r.feedback("later batch")
    accepted = r.commit()
    r.once()
    original = r.publisher.replace_active

    def crash(snapshot_id):
        original(snapshot_id)
        raise SystemExit("simulated rollback power loss")

    monkeypatch.setattr(r.publisher, "replace_active", crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("rollback", first["active_snapshot_id"])
    monkeypatch.setattr(r.publisher, "replace_active", original)
    visible = r.publisher.pointer()
    result = r.once()
    assert result["status"] == "paused"
    assert result["pause_reason"] == "rollback"
    assert result["pending_publication"] is None
    assert result["active_snapshot_id"] == visible
    assert result["last_accepted_commit"] == accepted


def test_rollback_rejects_conflicting_immutable_union_and_stays_paused(repository):
    from test_static_cache_and_live_reports import DAILY, v2_snapshot_build

    r = repository
    first = r.once()

    def conflict(data, manifest):
        doc = json.loads(data[DAILY])
        doc["title"] = "Conflicting archive at same immutable word URL"
        data[DAILY] = json_bytes(doc)

    sid, root = v2_snapshot_build(r.root / "other", mutate=conflict)
    root.rename(r.publisher.snapshots / sid)
    before = r.publisher.pointer()
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "error" and result["reason"] == "immutable_conflict"
    assert r.publisher.pointer() == before
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"


@pytest.mark.parametrize(
    "change",
    [
        {"version": True},
        {"paused": True},
        {"pending_app_release": 1},
        {"pending_app_changed_files_count": -1},
        {"active_feedback_tree_oid": "bad"},
        {"unexpected": "field"},
        {"pending_publication": []},
    ],
)
def test_invalid_state_is_not_silently_migrated_or_reset(change):
    with pytest.raises(sync.SyncError, match="state_schema"):
        sync.validate_state(sync.default_state() | change)


def test_non_fast_forward_requires_explicit_resume_before_paired_publication(repository):
    r = repository
    r.once()
    previous = r.publisher.pointer()
    r.git("checkout", "--orphan", "rewritten")
    r.feedback("reviewed rewritten static batch")
    rewritten = r.commit()
    r.git("branch", "-M", "main")
    paused = r.once()
    assert paused["status"] == "paused_non_fast_forward"
    assert r.publisher.pointer() == previous
    assert r.publisher.execute("resume")["allow_non_fast_forward_once"]
    result = r.once()
    assert result["status"] == "published" and result["active_source_commit"] == rewritten
    assert not result["allow_non_fast_forward_once"]


def test_production_acknowledgment_rejects_a_different_sync_wheel(repository, monkeypatch):
    from research_workbench import build_provenance

    r = repository
    r.options.no_privilege_drop = False
    monkeypatch.setattr(build_provenance, "read_build_commit", lambda: "0" * 40)
    with health_server(r.first) as url:
        r.options.healthz_url = url
        with pytest.raises(sync.SyncError, match="sync_wheel_commit"):
            r.publisher.confirm_app_baseline(r.first)


def test_curl_confirms_baseline_and_activation(repository, curl_processes):
    r = repository
    r.options.healthz_transport = "curl"

    def respond(handler):
        value = healthy_payload(r.first, r.publisher.state["active_snapshot_id"])
        health_response(handler, json_bytes(value))

    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "app_baseline_confirmed"
        assert r.once()["activation_verified"]
        assert r.publisher.load_state()["activation_verified"]
        assert len(requests) == 2
    assert [argv[argv.index("--max-time") + 1] for _, argv, _ in curl_processes] == ["5", "2"]


def test_curl_delayed_activation_retries_on_noop_with_rate_limit(
    repository, monkeypatch, curl_processes
):
    r = repository
    now = [100.0]
    ready = [False]
    real_time = sync.time

    class Clock:
        def monotonic(self):
            return now[0]

        def __getattr__(self, name):
            return getattr(real_time, name)

    def respond(handler):
        snapshot_id = r.publisher.state["active_snapshot_id"] if ready[0] else "loading"
        health_response(handler, json_bytes(healthy_payload(r.first, snapshot_id)))

    monkeypatch.setattr(sync, "time", Clock())
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.options.healthz_transport = "curl"
    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        first = r.once()
        assert first["status"] == "published" and not first["activation_verified"]
        assert len(requests) == 3
        snapshots = set(r.publisher.snapshots.iterdir())
        monkeypatch.setattr(
            r.publisher, "seal", lambda *_: pytest.fail("A retry must not republish")
        )
        ready[0] = True
        assert not r.once()["activation_verified"] and len(requests) == 3
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        confirmed = r.once()
        assert confirmed["status"] == "noop" and confirmed["activation_verified"]
        assert confirmed["active_snapshot_id"] == first["active_snapshot_id"]
        assert r.publisher.load_state()["activation_verified"] and len(requests) == 4
        assert set(r.publisher.snapshots.iterdir()) == snapshots
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        r.once()
        assert len(requests) == 4


@pytest.mark.parametrize("status", [201, 301, 302, 403, 500])
def test_curl_rejects_non_200_without_following_redirects(
    repository, monkeypatch, curl_processes, status
):
    r = repository
    r.options.healthz_transport = "curl"
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.publisher.state["active_snapshot_id"] = "a" * 64
    raw = json_bytes(healthy_payload(r.first, "a" * 64))

    def respond(handler):
        health_response(handler, raw, status=200 if handler.path == "/redirect-target" else status)

    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "error" and result["reason"] == f"healthz_http_{status}"
        r.publisher.state["active_snapshot_id"] = "a" * 64
        r.publisher.verify_activation()
        assert not r.publisher.state["activation_verified"]
        assert len(requests) == 4 and all(path == "/healthz" for path, _ in requests)


@pytest.mark.parametrize(
    "case,reason",
    [
        ("invalid_json", "json_invalid"),
        ("duplicate_key", "json_duplicate_key"),
        ("non_object", "healthz_object_required"),
        ("missing_status", "deployed_health_commit"),
        ("wrong_status", "deployed_health_commit"),
        ("wrong_service", "deployed_health_commit"),
        ("wrong_web_commit", "deployed_health_commit"),
        ("missing_backend_commit", "deployed_backend_commit"),
        ("wrong_backend_commit", "deployed_backend_commit"),
    ],
)
def test_curl_baseline_enforces_strict_health_contract(repository, curl_processes, case, reason):
    r = repository
    value = healthy_payload(r.first)
    if case == "missing_status":
        del value["status"]
    elif case == "wrong_status":
        value["status"] = "error"
    elif case == "wrong_service":
        value["service"] = "other"
    elif case == "wrong_web_commit":
        value["webSourceCommit"] = "0" * 40
    elif case == "missing_backend_commit":
        del value["backendSourceCommit"]
    elif case == "wrong_backend_commit":
        value["backendSourceCommit"] = "0" * 40
    raw = {
        "invalid_json": b"not json",
        "duplicate_key": b'{"status":"ok","status":"ok"}',
        "non_object": b"[]",
    }.get(case, json_bytes(value))
    r.options.healthz_transport = "curl"
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, _):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "error" and result["reason"] == reason


@pytest.mark.parametrize(
    "raw",
    [
        b"not json",
        b'{"liveReports":{},"liveReports":{}}',
        b"[]",
        b"{}",
        json_bytes({"liveReports": []}),
        json_bytes({"liveReports": {"degraded": False}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64, "degraded": True}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64, "degraded": 0}}),
        json_bytes({"liveReports": {"activeSnapshotId": "b" * 64, "degraded": False}}),
    ],
    ids=[
        "invalid-json",
        "duplicate-key",
        "non-object",
        "missing-live",
        "non-object-live",
        "missing-snapshot",
        "missing-degraded",
        "degraded",
        "false-like",
        "wrong-snapshot",
    ],
)
def test_curl_activation_rejects_unhealthy_payload(repository, monkeypatch, curl_processes, raw):
    r = repository
    r.options.healthz_transport = "curl"
    r.publisher.state["active_snapshot_id"] = "a" * 64
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, requests):
        r.options.healthz_url = url
        r.publisher.verify_activation()
        assert not r.publisher.state["activation_verified"] and len(requests) == 3


def test_curl_accepts_exact_body_limit_without_status_bytes(curl_processes):
    raw = b'{"padding":"' + b"x" * (sync.HEALTHZ_MAX_BYTES - 15) + b'"}\n'
    assert len(raw) == sync.HEALTHZ_MAX_BYTES
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, _):
        assert sync.request_healthz(url, "curl", timeout=2) == {"padding": "x" * (len(raw) - 15)}


def test_curl_treats_url_globs_as_one_literal_path(curl_processes):
    with health_endpoint(lambda handler: health_response(handler, b"{}")) as (url, requests):
        url += "/{one,two}/[1-3]"
        options = sync.parse_args(["--once", "--healthz-transport", "curl", "--healthz-url", url])
        assert sync.request_healthz(options.healthz_url, options.healthz_transport, timeout=2) == {}
        assert [path for path, _ in requests] == ["/healthz/{one,two}/[1-3]"]


def test_curl_aborts_an_unbounded_response_after_one_excess_byte(curl_processes):
    disconnected = threading.Event()

    def respond(handler):
        handler.send_response(200)
        handler.end_headers()
        try:
            while True:
                handler.wfile.write(b"x" * 4096)
                handler.wfile.flush()
        finally:
            disconnected.set()

    with health_endpoint(respond) as (url, _):
        started = time.monotonic()
        with pytest.raises(sync.SyncError, match="^healthz_response_too_large$"):
            sync.request_healthz(url, "curl", timeout=2)
        assert time.monotonic() - started < 1.5
        assert disconnected.wait(1)


@pytest.mark.parametrize("timeout", [2, 5])
def test_curl_slow_response_times_out_and_reaps_child(curl_processes, timeout):
    release = threading.Event()
    finished = threading.Event()

    def respond(handler):
        try:
            handler.send_response(200)
            handler.end_headers()
            handler.wfile.write(b"{")
            handler.wfile.flush()
            release.wait(10)
        finally:
            finished.set()

    with health_endpoint(respond) as (url, _):
        started = time.monotonic()
        try:
            with pytest.raises(sync.SyncError, match="^healthz_curl_timeout$"):
                sync.request_healthz(url, "curl", timeout=timeout)
            assert timeout - 0.3 <= time.monotonic() - started < timeout + 1.5
        finally:
            release.set()
        assert finished.wait(1)


def test_curl_ignores_inherited_proxies_and_curl_config(tmp_path, monkeypatch, curl_processes):
    with health_endpoint(lambda handler: health_response(handler, b"proxy trap")) as (
        proxy,
        proxy_hits,
    ):
        proxy = proxy.removesuffix("/healthz")
        for key in (
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "Http_Proxy",
        ):
            monkeypatch.setenv(key, proxy)
        for key in ("NO_PROXY", "no_proxy", "No_Proxy"):
            monkeypatch.setenv(key, "")
        for key in ("HOME", "CURL_HOME", "XDG_CONFIG_HOME"):
            monkeypatch.setenv(key, str(tmp_path))
        (tmp_path / ".curlrc").write_text(
            f'proxy = "{proxy}"\nnoproxy = ""\nheader = "Authorization: fixture-secret"\n'
            'header = "Cookie: fixture-secret"\n',
            encoding="utf-8",
        )
        with health_endpoint(lambda handler: health_response(handler, b'{"direct":true}')) as (
            url,
            hits,
        ):
            assert sync.request_healthz(url, "curl", timeout=2) == {"direct": True}
            assert len(hits) == 1 and not proxy_hits
            assert not {key.lower() for key in hits[0][1]} & {"authorization", "cookie"}


@pytest.mark.parametrize(
    "code,reason",
    [
        ("import time; time.sleep(60)", "healthz_curl_timeout"),
        (
            "import os,time; os.write(2,b'fixture-secret'*1000); time.sleep(60)",
            "healthz_curl_stderr_limit",
        ),
        ("import sys; sys.stderr.write('fixture-secret'); sys.exit(7)", "healthz_curl_exit_7"),
        (
            "import os; os.write(1,b'{}'); os.write(2,b'200fixture-secret')",
            "healthz_curl_status_invalid",
        ),
    ],
    ids=["python-deadline", "bounded-stderr", "sanitized-exit", "invalid-status"],
)
def test_curl_subprocess_guards_cleanup_and_sanitize_errors(monkeypatch, code, reason):
    start = subprocess.Popen
    children = []

    def substitute(_argv, **kwargs):
        # Deliberately ignore curl's own timeout to test the Python-side guard.
        process = start([sys.executable, "-c", code], **kwargs)
        children.append(process)
        return process

    monkeypatch.setattr(sync.subprocess, "Popen", substitute)
    started = time.monotonic()
    with pytest.raises(sync.SyncError, match="^" + reason + "$"):
        sync.request_healthz("http://127.0.0.1/healthz", "curl", timeout=0.3)
    assert time.monotonic() - started < 1.5
    assert len(children) == 1 and children[0].poll() is not None
    assert children[0].stdout.closed and children[0].stderr.closed
    assert not any(thread.name.startswith("healthz-curl-") for thread in threading.enumerate())


def test_healthz_transport_defaults_to_urllib_and_rejects_invalid_choice():
    assert sync.parse_args(["--once"]).healthz_transport == "urllib"
    assert sync.parse_args(["--once", "--healthz-transport", "curl"]).healthz_transport == "curl"
    with pytest.raises(sync.SyncError, match="^arguments_invalid$"):
        sync.parse_args(["--once", "--healthz-transport", "wget"])


@pytest.mark.parametrize("binary", [None, "curl", "/nonexistent/offline-curl"])
def test_curl_requires_an_existing_absolute_executable(monkeypatch, binary):
    monkeypatch.setattr(sync.Path, "is_file", lambda _: False)
    monkeypatch.setattr(sync.shutil, "which", lambda _: binary)
    with pytest.raises(sync.SyncError, match="^healthz_curl_unavailable$"):
        sync.request_healthz("http://127.0.0.1/healthz", "curl", timeout=2)


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "http://127.0.0.1/healthz?q=1",
        "http://127.0.0.1/healthz#frag",
        "http://user:pass@127.0.0.1/healthz",
        "http://@127.0.0.1/healthz",
        "http://127.0.0.1/healthz\n",
        "http://127.0.0.1/healthz\x7f",
        "--next",
    ],
)
def test_curl_transport_requires_a_validated_health_url(url):
    with pytest.raises(sync.SyncError):
        sync.parse_args(["--once", "--healthz-transport", "curl", "--healthz-url", url])
