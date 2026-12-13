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
import subprocess
import threading
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from test_static_cache_and_live_reports import (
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
def health_server(commit, backend_commit=None):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            raw = json_bytes(
                {
                    "status": "ok",
                    "service": "private-research-workbench",
                    "webSourceCommit": commit,
                    "backendSourceCommit": backend_commit or commit,
                }
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/healthz"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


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
        self.write("README.md", b"deployed app")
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


@pytest.mark.parametrize("kind", ["word", "feedback", "both"])
def test_one_commit_two_trees_and_full_archive(repository, kind):
    r = repository
    first = r.once()
    assert first["status"] == "published"
    assert first["active_format"] == REPORTS_V2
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


@pytest.mark.parametrize(
    "source,target",
    [
        ("README.md", "public/word-reports/moved-app.md"),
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
        "server/app.py",
        "public/feedback-pages-evil/a.json",
        "public/word-reports-old/a.json",
        "config/site.json",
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
    assert confirmed["app_baseline_receipt_sha256"]
    assert confirmed["app_baseline_confirmed_at"]
    assert r.once()["status"] == "published"
    r.feedback("pure static after deployment")
    r.commit()
    assert not r.once()["pending_app_release"]
    assert initial["active_snapshot_id"] != r.publisher.pointer()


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
            return io.BytesIO(json_bytes({"liveReports": dict(frame)}))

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
            return io.BytesIO(
                json_bytes({"liveReports": {"activeSnapshotId": snapshot_id, "degraded": False}})
            )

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
    oid = r.git("rev-parse", "HEAD" if mode == "160000" else "HEAD:README.md")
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
    assert r.publisher.execute("once")["status"] == "error"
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
