"""Read-only owner projection. Only a bound public v1 publication is evidence."""

import json

from ..engine_protocol import request_digest
from .common import _hash, _json
from .engine_client import EngineError, validate_snapshot
from .files import ArtifactFileError, ReportFiles

# Both owner queries use j (job) and r (report). LEFT joins preserve legacy rows.
# Keep evidence in the same read snapshot, without reading any material or file.
SCOPE_COLUMNS = """
 d.remote_state,d.request_digest,d.generation_config,d.expires_at,d.remote_revision,d.snapshot_hash,
 CASE WHEN length(CAST(d.snapshot_json AS BLOB)) <= 16384 THEN d.snapshot_json END AS snapshot_json,
 p.manifest_hash,j.model_json AS scope_model,r.finished_at AS scope_finished,
 (SELECT json_group_object(a.format,json_object('key',a.storage_key,'sha256',a.sha256,'bytes',a.byte_length,
   'contentType',a.content_type,'version',a.artifact_version))
  FROM wb_research_artifacts a WHERE a.report_id=p.report_id AND a.state='ready'
    AND typeof(a.storage_key)='text' AND typeof(a.content_type)='text' AND typeof(a.sha256)='text'
    AND typeof(a.byte_length)='integer' AND typeof(a.artifact_version)='integer') AS scope_files
"""
SCOPE_JOINS = """
 LEFT JOIN wb_research_deliveries d ON d.job_id=j.id AND d.execution_id=j.id
  AND d.owner_user_id=j.owner_user_id AND d.study_id=j.study_id
  AND d.finalized=1 AND d.cancel_requested=0 AND d.remote_started=1
  AND (d.remote_state='complete' OR (d.remote_state='cleared' AND d.cleaned=1))
  AND j.status='complete' AND j.report_id=j.id AND r.job_id=j.id AND r.report_id=j.id
  AND r.owner_user_id=j.owner_user_id AND r.study_id=j.study_id AND r.job_number=j.number
  AND r.query_snapshot=j.query AND r.days=j.days AND r.finished_at=j.finished_at
  AND r.generation_config_identity=d.generation_config AND r.report_version=j.report_version
  AND length(r.report_version)>0 AND length(d.generation_config) BETWEEN 1 AND 128
  AND d.expires_at>0 AND typeof(d.expires_at)='integer'
 LEFT JOIN wb_artifact_operations p ON p.kind='publish' AND p.state='complete'
  AND p.report_id=r.report_id AND p.execution_id=d.execution_id
  AND p.owner_user_id=r.owner_user_id AND p.study_id=r.study_id AND p.report_version=r.report_version
"""


def report_scope(row, query, days):
    """Omission means unknown. Query is used only to recompute the v1 wire digest."""
    if not row["manifest_hash"] or not row["snapshot_json"]:
        return {}
    try:
        config = row["generation_config"]
        if row["scope_model"] != _json({"generationConfig": config}):
            return {}
        digest = request_digest(
            query=query, days=days, generation_config=config, expires_at=row["expires_at"]
        )
        snapshot = validate_snapshot(
            json.loads(row["snapshot_json"]), row["report_id"], digest, config
        )
        # ACK replaces the completed snapshot with a cleared one. The publish
        # operation retains its manifest hash, so verify the catalog against it.
        files = json.loads(row["scope_files"])
        for fmt, item in files.items():
            if item.pop("key") != ReportFiles.key(row["report_id"], row["report_version"], fmt):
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
            and digest == row["request_digest"]
            and _json(snapshot) == row["snapshot_json"]
            and _hash(snapshot) == row["snapshot_hash"]
            and _hash(files) == row["manifest_hash"]
            and (snapshot["status"] == "cleared" or snapshot["artifacts"] == files)
        ):
            return {"researchScope": "public_only"}
    except (ArtifactFileError, EngineError, ValueError, TypeError, OverflowError, RecursionError):
        # Malformed historical evidence must not prevent reading an authorized report.
        return {}
    return {}
