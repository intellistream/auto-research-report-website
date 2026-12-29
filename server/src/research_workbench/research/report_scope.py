"""Read-only owner projection. Only a bound public v1 publication is evidence."""

import json

from ..engine_protocol import request_digest
from .common import _hash, _json
from .engine_client import EngineError, validate_snapshot
from .files import ArtifactFileError, ReportFiles

# Both owner queries use j (job) and r (report). LEFT joins preserve legacy rows.
# Keep evidence in the same read snapshot, without reading any material or file.
# sqlite3 decodes TEXT before the row validator runs. Bound optional evidence in
# bytes and defer strict UTF-8 decoding to the individual report. Never truncate.
_EVIDENCE = {
    "request_digest": ("d.request_digest", 64),
    "generation_config": ("d.generation_config", 512),
    "snapshot_hash": ("d.snapshot_hash", 64),
    "snapshot_json": ("d.snapshot_json", 16384),
    "manifest_hash": ("p.manifest_hash", 64),
    "scope_model": ("j.model_json", 4096),
    "scope_version": ("r.report_version", 2048),
}
SCOPE_COLUMNS = (
    ",".join(
        f"CASE WHEN typeof({column})='text' AND length(CAST({column} AS BLOB)) BETWEEN 1 AND {limit} "
        f"THEN CAST({column} AS BLOB) END AS {name}"
        for name, (column, limit) in _EVIDENCE.items()
    )
    + """,
 d.remote_state,d.expires_at,d.remote_revision,
 CASE WHEN typeof(r.finished_at) IN ('real','integer') THEN r.finished_at END AS scope_finished,
 (SELECT CAST(json_group_object(a.format, CASE WHEN
    typeof(a.storage_key)='text' AND length(CAST(a.storage_key AS BLOB))<=256
    AND typeof(a.content_type)='text' AND length(CAST(a.content_type AS BLOB))<=256
    AND typeof(a.sha256)='text' AND length(CAST(a.sha256 AS BLOB))=64
    AND typeof(a.byte_length)='integer' AND typeof(a.artifact_version)='integer'
    THEN json_object('key',a.storage_key,'sha256',a.sha256,'bytes',a.byte_length,
      'contentType',a.content_type,'version',a.artifact_version) END) AS BLOB)
  FROM wb_research_artifacts a WHERE a.report_id=p.report_id AND a.state='ready') AS scope_files
"""
)
SCOPE_JOINS = """
 LEFT JOIN wb_research_deliveries d ON d.job_id=j.id AND d.execution_id=j.id
  AND d.owner_user_id=j.owner_user_id AND d.study_id=j.study_id
  AND d.finalized=1 AND d.cancel_requested=0 AND d.remote_started=1
  AND (d.remote_state='complete' OR (d.remote_state='cleared' AND d.cleaned=1))
  AND j.status='complete' AND j.report_id=j.id AND r.job_id=j.id AND r.report_id=j.id
  AND r.owner_user_id=j.owner_user_id AND r.study_id=j.study_id AND r.job_number=j.number
  AND r.query_snapshot=j.query AND r.days=j.days AND r.finished_at=j.finished_at
  AND r.generation_config_identity=d.generation_config AND r.report_version=j.report_version
  AND length(CAST(d.generation_config AS BLOB)) BETWEEN 1 AND 512
  AND typeof(d.remote_revision)='integer' AND d.expires_at>0 AND typeof(d.expires_at)='integer'
 LEFT JOIN wb_artifact_operations p ON p.kind='publish' AND p.state='complete'
  AND p.report_id=r.report_id AND p.execution_id=d.execution_id
  AND p.owner_user_id=r.owner_user_id AND p.study_id=r.study_id AND p.report_version=r.report_version
"""


def report_scope(row, query, days):
    """Omission means unknown. Query is used only to recompute the v1 wire digest."""
    if any(row[key] is None for key in _EVIDENCE):
        return {}
    try:
        evidence = {key: row[key].decode("utf-8") for key in _EVIDENCE}
        config = evidence["generation_config"]
        if not 1 <= len(config) <= 128 or evidence["scope_model"] != _json(
            {"generationConfig": config}
        ):
            return {}
        digest = request_digest(
            query=query, days=days, generation_config=config, expires_at=row["expires_at"]
        )
        snapshot = validate_snapshot(
            json.loads(evidence["snapshot_json"]), row["report_id"], digest, config
        )
        # ACK replaces the completed snapshot with a cleared one. The publish
        # operation retains its manifest hash, so verify the catalog against it.
        # The catalog permits at most three formats. A malformed item is
        # represented as null, never silently dropped from the manifest.
        if len(row["scope_files"]) > 16384:
            return {}
        files = json.loads(row["scope_files"].decode("utf-8"))
        for fmt, item in files.items():
            if not isinstance(item, dict) or item.pop("key", None) != ReportFiles.key(
                row["report_id"], evidence["scope_version"], fmt
            ):
                return {}
        ReportFiles.manifest(files)
        if (
            snapshot["protocolVersion"] == 1
            and snapshot["status"] == row["remote_state"]
            and snapshot["started"]
            and not snapshot["cancelRequested"]
            and snapshot["errorCode"] is None
            and snapshot["revision"] == row["remote_revision"]
            and snapshot["finishedAt"] == row["scope_finished"]
            and digest == evidence["request_digest"]
            and _json(snapshot) == evidence["snapshot_json"]
            and _hash(snapshot) == evidence["snapshot_hash"]
            and _hash(files) == evidence["manifest_hash"]
            and (snapshot["status"] == "cleared" or snapshot["artifacts"] == files)
        ):
            return {"researchScope": "public_only"}
    except (ArtifactFileError, EngineError, ValueError, TypeError, OverflowError, RecursionError):
        # Malformed historical evidence must not prevent reading an authorized report.
        return {}
    return {}
