"""Transactional admission, private originals, bindings and versioned publication."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from contextlib import contextmanager
from pathlib import Path
from time import time
from uuid import UUID, uuid4

from ..interactive_writes import fenced
from . import manuscript as originals
from .catalog import ORIGINALS_EXCLUDED, bindings_by_file, stale_bindings
from .content import pdf_segments, segment, text_position
from .errors import fail
from .policy import LIVE_FILES, allowed, visible_scope

DEFAULT_LIMITS = dict(
    singleFileBytes=dict(pdf=20 * 1048576, txt=2 * 1048576, md=2 * 1048576, html=2 * 1048576),
    accountBytes=200 * 1048576,
    accountFiles=100,
)
MIMES = {
    "pdf": {"application/pdf"},
    "txt": {"text/plain"},
    "md": {"text/markdown", "text/x-markdown", "text/plain"},
    "html": {"text/html", "application/xhtml+xml"},
}


def uuid_value(value):
    try:
        result = str(UUID(value))
        if result != value.lower():
            raise ValueError()
        return result
    except (ValueError, TypeError, AttributeError):
        raise fail("invalid_request") from None


def checked_limits(value):
    if type(value) is not dict or set(value) != set(DEFAULT_LIMITS):
        raise fail("invalid_request")
    sizes = value["singleFileBytes"]
    if type(sizes) is not dict or set(sizes) != set(MIMES):
        raise fail("invalid_request")
    for number in [*sizes.values(), value["accountBytes"], value["accountFiles"]]:
        if type(number) is not int or not 1 <= number <= 10**12:
            raise fail("invalid_request")
    if max(sizes.values()) > 512 * 1048576 or value["accountFiles"] > 100000:
        raise fail("invalid_request")
    return value


def json_text(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class LocalFileService:
    def __init__(self, control_store, kb_store, *, clock=time, tree_cache=None):
        self.control, self.kb, self.clock, self.tree_cache = (
            control_store,
            kb_store,
            clock,
            tree_cache,
        )
        self.root = Path(kb_store.data_dir)
        with self.control.transaction() as db:
            db.execute(
                "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES('@local-files:limits:v1',?)",
                (json_text(DEFAULT_LIMITS),),
            )

    def limits(self, owner=None):
        with self.control.connection() as db:
            limits = json.loads(
                db.execute(
                    "SELECT value FROM wb_runtime_meta WHERE key='@local-files:limits:v1'"
                ).fetchone()[0]
            )
            if owner is not None:
                member = db.execute(
                    "SELECT local_file_bytes_limit,local_file_count_limit FROM wb_auth_members WHERE user_id=?",
                    (owner,),
                ).fetchone()
                if member is None:
                    raise fail("not_found")
                for field, value in zip(("accountBytes", "accountFiles"), member):
                    if type(value) is not int or value < 1:
                        raise fail("storage_unavailable")
                    limits[field] = value
            return limits

    def set_limits(self, value):
        value = checked_limits(value)
        with self.control.transaction() as db:
            db.execute(
                "UPDATE wb_runtime_meta SET value=? WHERE key='@local-files:limits:v1'",
                (json_text(value),),
            )
        return dict(limits=value)

    def usage(self, owner):
        limits = self.limits(owner)
        with self.kb.connection(owner) as db:
            used = db.execute(
                "SELECT COALESCE(sum(byte_length),0),count(*) FROM local_files WHERE deleted_at IS NULL"
            ).fetchone()
            reserved = db.execute(
                "SELECT COALESCE(sum(reserved_bytes),0),COALESCE(sum(reserved_files),0) FROM local_file_uploads WHERE state='receiving'"
            ).fetchone()
        return dict(
            limits=limits,
            usage=dict(
                bytes=used[0], files=used[1], reservedBytes=reserved[0], reservedFiles=reserved[1]
            ),
            remaining=dict(
                bytes=max(0, limits["accountBytes"] - used[0] - reserved[0]),
                files=max(0, limits["accountFiles"] - used[1] - reserved[1]),
            ),
        )

    @contextmanager
    def directory(self, owner):
        # Reuse the owner directory validation (no symlink ancestry, strict 0700).
        from ..agent_storage.user_kb_store import private_user_directory

        with private_user_directory(self.root, owner, create=True) as parent_fd:
            try:
                os.mkdir("local-files", 0o700, dir_fd=parent_fd)
            except FileExistsError:
                pass
            descriptor = os.open(
                "local-files", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd
            )
            try:
                if stat.S_IMODE(os.fstat(descriptor).st_mode) != 0o700:
                    raise fail("storage_unavailable")
                yield descriptor
            finally:
                os.close(descriptor)

    def original_descriptor(self, owner, file):
        descriptor = None
        try:
            with self.directory(owner) as directory:
                try:
                    descriptor = os.open(
                        file["file_id"] + ".raw", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory
                    )
                except FileNotFoundError:
                    raise fail("not_found") from None
            info = os.fstat(descriptor)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or info.st_size != file["byte_length"]
            ):
                raise fail("storage_unavailable")
            return os.fdopen(descriptor, "rb"), info
        except BaseException:
            if descriptor is not None:
                os.close(descriptor)
            raise

    def original_text(self, owner, file):
        from .parsing import MAX_CHARS, decode

        source, _ = self.original_descriptor(owner, file)
        with source:
            # Any valid publication is bounded by the TXT parser's character limit.
            raw = source.read(MAX_CHARS * 4 + 5)
            if len(raw) != file["byte_length"] or hashlib.sha256(raw).hexdigest() != file["sha256"]:
                raise fail("storage_unavailable")
            return decode(raw)

    def target(self, owner, value):
        if type(value) is not dict:
            raise fail("invalid_request")
        scope = value.get("scope")
        if scope == "session" and set(value) == {"scope", "sessionId"}:
            target = uuid_value(value["sessionId"])
            with self.kb.connection(owner) as db:
                if (
                    db.execute(
                        "SELECT 1 FROM agent_sessions WHERE session_id=? AND deleted_at IS NULL",
                        (target,),
                    ).fetchone()
                    is None
                ):
                    raise fail("not_found")
        elif scope == "study" and set(value) == {"scope", "studyId"}:
            target = uuid_value(value["studyId"])
            with self.control.connection() as db:
                if (
                    db.execute(
                        "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=?",
                        (target, owner),
                    ).fetchone()
                    is None
                ):
                    raise fail("not_found")
        elif scope == "global" and set(value) == {"scope"}:
            target = ""
        else:
            raise fail("invalid_request")
        return scope, target

    def _get(self, db, file_id, *, deleted=False, diagnostics=True):
        table = "local_files_read" if diagnostics else "local_files"
        row = db.execute(
            f"SELECT * FROM {table} WHERE file_id=?", (uuid_value(file_id),)
        ).fetchone()
        if row is None:
            raise fail("not_found")
        if row["deleted_at"] is not None and not deleted:
            raise fail("source_deleted")
        return row

    def authorize(
        self, owner, db, file_id, *, session_id=None, study_id=None, manage=False, diagnostics=False
    ):
        row = self._get(db, file_id, diagnostics=diagnostics)
        if manage and session_id is None and study_id is None:
            return row
        if session_id is None and study_id is None:
            raise fail("invalid_request")
        if session_id:
            uuid_value(session_id)
        if study_id:
            self.target(owner, dict(scope="study", studyId=study_id))
        with self.control.connection() as control:
            if not allowed(
                db, file_id, session_id, study_id=study_id, control=control, owner=owner
            ):
                raise fail("file_scope_unavailable")
        return row

    def _view(self, db, row, bindings=None):
        if bindings is None:
            bindings = bindings_by_file(db, [row["file_id"]])[row["file_id"]]
        return dict(
            fileId=row["file_id"],
            filename=row["filename"],
            format=row["format"],
            byteLength=row["byte_length"],
            sha256=row["sha256"],
            state=row["state"],
            phase=row["phase"],
            parseVersion=row["parse_version"],
            error=json.loads(row["error_json"]) if row["error_json"] else None,
            coverage=dict(totalPages=0, usablePages=[], missing=[], issues=[])
            | json.loads(row["coverage_json"]),
            bindings=bindings,
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )

    def detail(self, owner, file_id, *, session_id=None, study_id=None):
        with self.kb.connection(owner) as db:
            row = self.authorize(
                owner,
                db,
                file_id,
                session_id=session_id,
                study_id=study_id,
                manage=session_id is None and study_id is None,
                diagnostics=True,
            )
            return dict(file=self._view(db, row))

    def reader(self, owner, file_id, *, session_id=None, study_id=None):
        """Reading metadata only; management diagnostics stay on the detail route."""
        with self.kb.connection(owner) as db:
            row = self.authorize(
                owner,
                db,
                file_id,
                session_id=session_id,
                study_id=study_id,
                manage=session_id is None and study_id is None,
            )
            # Project the count inside SQLite instead of materializing all coverage issues.
            total_pages = db.execute(
                "SELECT COALESCE(json_extract(coverage_json, '$.totalPages'), 0) "
                "FROM local_files_read WHERE file_id=?",
                (row["file_id"],),
            ).fetchone()[0]
            return dict(
                file=dict(
                    fileId=row["file_id"],
                    filename=row["filename"],
                    format=row["format"],
                    byteLength=row["byte_length"],
                    parseVersion=row["parse_version"],
                    totalPages=total_pages,
                )
            )

    def list(self, owner, *, session_id=None, study_id=None, limit=50, offset=0):
        if session_id is not None:
            session_id = uuid_value(session_id)
        if study_id is not None:
            study_id = uuid_value(study_id)
        self.prune_bindings(owner)
        with self.kb.read_snapshot(owner) as db, self.control.connection() as control:
            where = "f.deleted_at IS NULL" + ORIGINALS_EXCLUDED
            parameters = ()
            if session_id or study_id:
                where = LIVE_FILES + ORIGINALS_EXCLUDED
                parameters = visible_scope(
                    db, session_id, study_id=study_id, control=control, owner=owner
                )
                if parameters is None:
                    raise fail("not_found")
            total = db.execute(
                "SELECT count(*) FROM local_files f WHERE " + where, parameters
            ).fetchone()[0]
            rows = db.execute(
                "SELECT f.* FROM local_files_read f WHERE "
                + where
                + " ORDER BY f.created_at DESC,f.file_id LIMIT ? OFFSET ?",
                (*parameters, limit, offset),
            ).fetchall()
            bindings = bindings_by_file(db, [r["file_id"] for r in rows])
            return dict(
                files=[self._view(db, r, bindings[r["file_id"]]) for r in rows],
                total=total,
                limit=limit,
                offset=offset,
            )

    def prune_bindings(self, owner):
        with self.kb.connection(owner) as db, self.control.connection() as control:
            stale = stale_bindings(db, control, owner)
        if stale:
            self._drop_bindings(owner, stale)

    def _remember_unbind(self, db, binding_id, file_id=None):
        # An independent session grant survives study unlink. Retain a
        # content-free marker even when no evidence has ever been pinned.
        binding = db.execute(
            "SELECT file_id,target_id FROM local_file_bindings WHERE binding_id=? AND scope='study'",
            (binding_id,),
        ).fetchone()
        if not binding or (file_id is not None and binding[0] != file_id):
            return
        fid, project = binding
        db.execute(
            "INSERT OR IGNORE INTO kb_tombstones VALUES('local_study_binding',?,1,0,?)",
            (f"{fid}:{project}", self.clock()),
        )
        if (
            not db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='agent_research_dependencies'"
            ).fetchone()
            or db.execute(
                "SELECT 1 FROM local_file_bindings WHERE file_id=? AND scope='global'", (fid,)
            ).fetchone()
        ):
            return
        from ..agent_skills.material_manifest import revoke_manifest_records

        affected = db.execute(
            "SELECT m.manifest_id FROM agent_material_manifests m "
            "JOIN agent_research_dependencies d ON d.target_id=m.manifest_id "
            "WHERE d.target_kind='manifest' AND d.source_key=? AND m.study_id=? AND m.state!='revoked'",
            ("local_file:" + fid, project),
        ).fetchall()
        revoke_manifest_records(
            db, [row[0] for row in affected], reason="source_unavailable", now=self.clock()
        )

    @fenced(lambda store, owner, stale: owner)
    def _drop_bindings(self, owner, stale):
        with self.kb.transaction(owner) as db:
            for binding in stale:
                self._remember_unbind(db, binding)
            db.executemany(
                "DELETE FROM local_file_bindings WHERE binding_id=?", [(b,) for b in stale]
            )
            self.kb._bump(db, generation=True)

    def bind(self, owner, file_id, value):
        scope, target = self.target(owner, value)
        with self.kb.transaction(owner) as db:
            if self._get(db, file_id)["format"] in originals.FORMATS:
                raise fail("forbidden")
            self._bind(db, file_id, scope, target)
            self.kb._bump(db, generation=True)
        return self.detail(owner, file_id)

    def _bind(self, db, file_id, scope, target):
        db.execute(
            "INSERT OR IGNORE INTO local_file_bindings VALUES(?,?,?,?,?)",
            (str(uuid4()), file_id, scope, target, self.clock()),
        )

    @fenced(lambda store, owner, *args, **kwargs: owner)
    def unbind(self, owner, file_id, binding_id):
        with self.kb.transaction(owner) as db:
            self._get(db, file_id)
            self._remember_unbind(db, uuid_value(binding_id), file_id)
            db.execute(
                "DELETE FROM local_file_bindings WHERE file_id=? AND binding_id=?",
                (file_id, uuid_value(binding_id)),
            )
            self.kb._bump(db, generation=True)
        self.invalidate(owner)
        return self.detail(owner, file_id)

    def invalidate(self, owner):
        # Generation + per-query checks protect correctness; clear held text eagerly.
        if self.tree_cache is not None:
            invalidate = getattr(self.tree_cache, "invalidate_owner", None)
            if invalidate:
                invalidate(owner)

    def receipt(self, owner, key, target):
        """A lost acknowledgement must not force another upload of the body."""
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9._:-]{8,128}", key):
            raise fail("invalid_request")
        scope, target_id = self.target(owner, target)
        with self.kb.connection(owner) as db:
            row = db.execute(
                "SELECT state,descriptor,file_id FROM local_file_uploads WHERE request_key=?",
                (hashlib.sha256(key.encode()).hexdigest(),),
            ).fetchone()
        if not row or row["state"] == "aborted":
            return dict(file=None)
        if json.loads(row["descriptor"])[2:] != [scope, target_id]:
            raise fail("idempotency_conflict")
        if row["state"] == "receiving":
            raise fail("upload_in_progress")
        return self.detail(
            owner,
            row["file_id"],
            session_id=target.get("sessionId"),
            study_id=target.get("studyId"),
        )

    def begin(self, owner, filename, mime, key, target, length=None, *, manuscript=None):
        if (
            not isinstance(filename, str)
            or not 1 <= len(filename) <= 240
            or re.search(r"[\x00-\x1f/\\\x7f]", filename)
        ):
            raise fail("invalid_request")
        fmt = Path(filename).suffix.lower().lstrip(".")
        fmt = "html" if fmt == "htm" else fmt
        formats = originals.FORMATS if manuscript else MIMES
        if fmt not in formats:
            raise fail("invalid_content" if manuscript else "unsupported_format")
        mime = mime.split(";", 1)[0].strip().lower()
        if mime not in formats[fmt] | {"application/octet-stream", ""}:
            raise fail("invalid_content")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9._:-]{8,128}", key):
            raise fail("invalid_request")
        scope, target_id = self.target(owner, target)
        limits = self.limits(owner)
        if manuscript is not None:
            from ..project_evidence.access import ProjectScope

            if (
                not isinstance(manuscript, ProjectScope)
                or scope != "study"
                or manuscript.owner != owner
                or manuscript.project != target_id
            ):
                raise fail("forbidden")
            parent, ceiling = originals.LIMITS[fmt]
            limits["singleFileBytes"][fmt] = min(ceiling, limits["singleFileBytes"][parent])
        descriptor = json_text([filename, fmt, scope, target_id])
        request_key = hashlib.sha256(key.encode()).hexdigest()
        upload_id = uuid4().hex
        with self.kb.transaction(owner) as db:
            old = db.execute(
                "SELECT * FROM local_file_uploads WHERE request_key=?", (request_key,)
            ).fetchone()
            if old:
                if old["descriptor"] != descriptor:
                    raise fail("idempotency_conflict")
                if old["state"] == "receiving":
                    raise fail("upload_in_progress")
                limits = json.loads(old["limits_json"])
                if old["state"] == "done":
                    if (
                        db.execute(
                            "SELECT count(*) FROM local_file_uploads WHERE state='receiving'"
                        ).fetchone()[0]
                        >= 4
                    ):
                        raise fail("upload_in_progress")
                    db.execute(
                        "UPDATE local_file_uploads SET upload_id=?,state='receiving',updated_at=? WHERE request_key=?",
                        (upload_id, self.clock(), request_key),
                    )
                    return dict(
                        uploadId=upload_id,
                        format=fmt,
                        limits=limits,
                        prior=dict(old),
                        descriptor=descriptor,
                        requestKey=request_key,
                    )
                db.execute("DELETE FROM local_file_uploads WHERE request_key=?", (request_key,))
            if length is not None and (length < 1 or length > limits["singleFileBytes"][fmt]):
                raise fail("file_too_large" if length else "invalid_content")
            current = db.execute(
                "SELECT COALESCE(sum(byte_length),0),count(*) FROM local_files WHERE deleted_at IS NULL"
            ).fetchone()
            reserve = db.execute(
                "SELECT COALESCE(sum(reserved_bytes),0),COALESCE(sum(reserved_files),0),count(*) FROM local_file_uploads WHERE state='receiving'"
            ).fetchone()
            if reserve[2] >= 4:
                raise fail("upload_in_progress")
            # At capacity, bounded transfer is admitted solely for content-hash reuse.
            reservation = min(
                length or limits["singleFileBytes"][fmt],
                max(0, limits["accountBytes"] - current[0] - reserve[0]),
            )
            slot = int(current[1] + reserve[1] < limits["accountFiles"])
            db.execute(
                "INSERT INTO local_file_uploads VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (
                    upload_id,
                    request_key,
                    descriptor,
                    "receiving",
                    reservation,
                    slot,
                    json_text(limits),
                    None,
                    None,
                    self.clock(),
                    self.clock(),
                ),
            )
        return dict(
            uploadId=upload_id,
            format=fmt,
            limits=limits,
            prior=None,
            descriptor=descriptor,
            requestKey=request_key,
        )

    def abort(self, owner, upload):
        with self.kb.transaction(owner) as db:
            db.execute(
                "UPDATE local_file_uploads SET state=?,reserved_bytes=0,reserved_files=0 WHERE upload_id=? AND state='receiving'",
                ("done" if upload.get("prior") else "aborted", upload["uploadId"]),
            )
        orphan = upload.get("newFileId")
        if orphan:
            with self.kb.connection(owner) as db:
                if db.execute("SELECT 1 FROM local_files WHERE file_id=?", (orphan,)).fetchone():
                    orphan = None
        with self.directory(owner) as fd:
            for name in [upload["uploadId"] + ".part"] + ([orphan + ".raw"] if orphan else []):
                try:
                    os.unlink(name, dir_fd=fd)
                except FileNotFoundError:
                    pass

    def check_manuscript(self, owner, upload, digest, size):
        with self.directory(owner) as directory:
            fd = os.open(
                upload["uploadId"] + ".part", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory
            )
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != size:
                raise fail("storage_unavailable")
            raw = source.read(originals.LIMITS[upload["format"]][1] + 1)
        if len(raw) != size or hashlib.sha256(raw).hexdigest() != digest:
            raise fail("storage_unavailable")
        originals.validate(raw, upload["format"])
        upload["validated"] = digest

    def finish(self, owner, upload, digest, size):
        fmt = upload["format"]
        limits = upload["limits"]
        file_id = str(uuid4())
        reused = False
        filename, _, scope, target = json.loads(upload["descriptor"])
        original_only = fmt in originals.FORMATS
        if original_only and (
            scope != "study"
            or upload.get("referenceSessionId") is not None
            or upload.get("validated") != digest
        ):
            raise fail("forbidden")
        if size < 1:
            raise fail("invalid_content")
        with self.kb.transaction(owner) as db:
            prior = upload["prior"]
            if prior:
                if digest != prior["sha256"]:
                    raise fail("idempotency_conflict")
                # A replay acknowledges the original upload. It must never
                # recreate a binding that has since been revoked.
                self.authorize(
                    owner,
                    db,
                    prior["file_id"],
                    session_id=target if scope == "session" else None,
                    study_id=target if scope == "study" else None,
                )
                file_id = prior["file_id"]
                reused = True
                receipt = db.execute(
                    "SELECT state FROM local_file_uploads WHERE upload_id=?", (upload["uploadId"],)
                ).fetchone()
                if receipt is None or receipt[0] != "receiving":
                    raise fail("idempotency_conflict")
                db.execute(
                    "UPDATE local_file_uploads SET state='done',updated_at=? WHERE upload_id=?",
                    (self.clock(), upload["uploadId"]),
                )
            else:
                reservation = db.execute(
                    "SELECT * FROM local_file_uploads WHERE upload_id=? AND state='receiving'",
                    (upload["uploadId"],),
                ).fetchone()
                if reservation is None:
                    raise fail("idempotency_conflict")
                found = db.execute(
                    "SELECT * FROM local_files_read WHERE format=? AND sha256=? AND deleted_at IS NULL",
                    (fmt, digest),
                ).fetchone()
                if found:
                    file_id = found["file_id"]
                    reused = True
                else:
                    used = db.execute(
                        "SELECT COALESCE(sum(byte_length),0),count(*) FROM local_files WHERE deleted_at IS NULL"
                    ).fetchone()
                    reserved = db.execute(
                        "SELECT COALESCE(sum(reserved_bytes),0),COALESCE(sum(reserved_files),0) FROM local_file_uploads WHERE state='receiving' AND upload_id!=?",
                        (upload["uploadId"],),
                    ).fetchone()
                    if used[1] + reserved[1] + 1 > limits["accountFiles"]:
                        raise fail("account_files_exceeded")
                    if used[0] + reserved[0] + size > limits["accountBytes"]:
                        raise fail("account_bytes_exceeded")
                    now = self.clock()
                    upload["newFileId"] = file_id
                    with self.directory(owner) as fd:
                        os.rename(
                            upload["uploadId"] + ".part",
                            file_id + ".raw",
                            src_dir_fd=fd,
                            dst_dir_fd=fd,
                        )
                        os.fsync(fd)
                    db.execute(
                        "INSERT INTO local_files(file_id,filename,format,byte_length,sha256,state,phase,created_at,updated_at) VALUES(?,?,?,?,?,'processing','queued',?,?)",
                        (file_id, filename, fmt, size, digest, now, now),
                    )
                    if original_only:
                        db.execute(
                            "INSERT INTO local_file_versions VALUES(?, 'v1', '{}')", (file_id,)
                        )
                        db.execute(
                            "UPDATE local_files SET state='ready',phase='complete',parse_version='v1' WHERE file_id=?",
                            (file_id,),
                        )
                    else:
                        self._enqueue(db, file_id)
                db.execute(
                    "UPDATE local_file_uploads SET state='done',reserved_bytes=0,reserved_files=0,file_id=?,sha256=?,updated_at=? WHERE upload_id=?",
                    (file_id, digest, self.clock(), upload["uploadId"]),
                )
            if reused:
                with self.directory(owner) as fd:
                    try:
                        os.stat(file_id + ".raw", dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        os.rename(
                            upload["uploadId"] + ".part",
                            file_id + ".raw",
                            src_dir_fd=fd,
                            dst_dir_fd=fd,
                        )
                        os.fsync(fd)
                        old_file = self._get(db, file_id)
                        if (
                            not original_only
                            and old_file["state"] == "failed"
                            and old_file["parse_version"] is None
                        ):
                            db.execute(
                                "UPDATE local_files SET state='processing',phase='queued',error_json=NULL WHERE file_id=?",
                                (file_id,),
                            )
                            self._enqueue(db, file_id)
            if not prior:
                self._bind(db, file_id, scope, target)
            selection_full = False
            if upload.get("referenceSessionId") and not prior:
                from ..agent_runtime.session_materials import remember_upload

                selection_full = not remember_upload(
                    db, upload["referenceSessionId"], file_id, target if scope == "study" else None
                )
            self.kb._bump(db, generation=True)
        if not original_only and getattr(self, "worker", None):
            self.worker.notify()
        with self.directory(owner) as fd:
            try:
                os.unlink(upload["uploadId"] + ".part", dir_fd=fd)
            except FileNotFoundError:
                pass
        return dict(
            file=self.detail(owner, file_id)["file"],
            reused=reused,
            **({"selectionFull": True} if selection_full else {}),
        )

    def _enqueue(self, db, file_id, *, plan=None):
        version = "v" + str(
            db.execute(
                "SELECT count(*)+1 FROM local_file_jobs WHERE file_id=?", (file_id,)
            ).fetchone()[0]
        )
        now = self.clock()
        db.execute(
            "INSERT INTO local_file_jobs(job_id,file_id,parse_version,state,created_at,updated_at,retry_plan_json) VALUES(?,?,?,'queued',?,?,?)",
            (str(uuid4()), file_id, version, now, now, json_text(plan or {})),
        )

    @fenced(lambda store, owner, *args, **kwargs: owner)
    def retry(self, owner, file_id, *, retry_missing=False):
        with self.kb.transaction(owner) as db:
            row = self._get(db, file_id)
            if row["format"] in originals.FORMATS:
                raise fail("forbidden")
            # A published parse is immutable. Navigation and retries reuse it.
            coverage = json.loads(row["coverage_json"])
            if row["state"] == "failed" or (
                retry_missing
                and row["state"] == "ready"
                and (coverage.get("missing") or coverage.get("issues"))
            ):
                with self.directory(owner) as fd:
                    try:
                        descriptor = os.open(
                            file_id + ".raw", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd
                        )
                        os.close(descriptor)
                    except FileNotFoundError:
                        raise fail("not_found") from None
                db.execute(
                    "UPDATE local_files SET state='processing',phase='queued',error_json=NULL,updated_at=? WHERE file_id=?",
                    (self.clock(), file_id),
                )
                from .retry import full_retry, retry_plan

                locations = [
                    dict(
                        location=json.loads(item["location_json"]),
                        representation=item["representation"],
                    )
                    for item in db.execute(
                        "SELECT location_json,representation FROM local_file_locations_read WHERE file_id=? AND parse_version=? ORDER BY ordinal",
                        (file_id, row["parse_version"]),
                    )
                ]
                plan = (
                    retry_plan(row["format"], row["parse_version"], coverage, locations)
                    if retry_missing
                    else full_retry("previous_parse_failed", row["parse_version"])
                )
                self._enqueue(db, file_id, plan=plan)
        if getattr(self, "worker", None):
            self.worker.notify()
        return self.detail(owner, file_id)

    def location(self, owner, file_id, location_id, *, session_id=None, manage=False):
        with self.kb.connection(owner) as db:
            self.authorize(owner, db, file_id, session_id=session_id, manage=manage)
            row = db.execute(
                "SELECT * FROM local_file_locations_read WHERE file_id=? AND location_id=?",
                (file_id, location_id),
            ).fetchone()
            if row is None:
                raise fail("location_unavailable")
            return dict(segment=segment(row))

    def text_position(self, owner, file_id, session_id, version, start, end):
        with self.kb.read_snapshot(owner) as db:
            file = self.authorize(owner, db, file_id, session_id=session_id)
            if file["format"] != "txt" or not file["parse_version"]:
                raise fail("invalid_request")
            result = text_position(
                db, file["file_id"], version, start, end, lambda: self.original_text(owner, file)
            )
        # An old publication may have required a read of its original bytes.
        with self.kb.connection(owner) as db:
            self.authorize(owner, db, file_id, session_id=session_id)
        return dict(segment=result)

    def content(
        self,
        owner,
        file_id,
        *,
        session_id=None,
        manage=False,
        version=None,
        limit=50,
        offset=0,
        page=None,
    ):
        with self.kb.read_snapshot(owner) as db:
            file = self.authorize(
                owner, db, file_id, session_id=session_id, manage=manage, diagnostics=page is None
            )
            if file["parse_version"] is None:
                raise fail("file_not_ready")
            if page is not None:
                return pdf_segments(db, file, version, page, limit, offset)
            version = version or file["parse_version"]
            rows = db.execute(
                "SELECT * FROM local_file_locations_read WHERE file_id=? AND parse_version=? ORDER BY ordinal LIMIT ? OFFSET ?",
                (file_id, version, limit, offset),
            ).fetchall()
            total = db.execute(
                "SELECT count(*) FROM local_file_locations WHERE file_id=? AND parse_version=?",
                (file_id, version),
            ).fetchone()[0]
            if not total:
                raise fail("location_unavailable")
            version_coverage = db.execute(
                "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (file_id, version),
            ).fetchone()
            return dict(
                fileId=file_id,
                file=self._view(db, file),
                parseVersion=version,
                segments=[segment(r) for r in rows],
                total=total,
                limit=limit,
                offset=offset,
                coverage=json.loads(
                    version_coverage[0] if version_coverage else file["coverage_json"]
                ),
            )

    @fenced(lambda store, owner, *args, **kwargs: owner)
    def delete(self, owner, file_id):
        with self.kb.connection(owner) as db:
            self._get(db, file_id, deleted=True)
        # Durable authority precedes DB effects. Restore replay repeats erasure.
        from ..agent_storage.revocation_log import record_revocation

        record_revocation(
            self.root,
            kind="local_file",
            owner_user_id=owner,
            target_id=file_id,
            revocation_dir=self.kb.revocation_dir,
        )
        if getattr(self, "worker", None):
            self.worker.cancel_file(owner, file_id)
        # Opening the owner connection replays the fact and physically scrubs copies.
        with self.kb.connection(owner):
            pass
        self.invalidate(owner)
        return dict(fileId=file_id, state="deleted")
