"""The owner conversation directory, including virtual pre-workspace jobs."""

from .common import _iso
from .schema import JOB_SELECT


def conversation_summary(row, latest, expires_at):
    return dict(
        id=row["id"],
        projectId=row["project_id"],
        storageStudyId=row["storage_study_id"],
        name=row["name"],
        description="",
        createdAt=_iso(row["created_at"]),
        updatedAt=_iso(row["activity"]),
        expiresAt=expires_at,
        reportCount=row["reports"],
        activeJobCount=row["active"],
        requestCount=row["requests"],
        latestJob=latest,
        legacy=bool(row["legacy"]),
    )


def conversation_page(store, db, owner, limit, offset, search):
    """Rank narrow rows in SQLite. Only project DTOs for the requested page.

    A study can have many conversations. Activity follows the latest *number*
    in each conversation, even when an older request completed more recently.
    The left join preserves a reliable total for out-of-range pages.
    """
    predicate, parameters = store._visible_studies(owner, include_independent=True)
    text = ""
    if search:
        db.create_function("casefold", 1, str.casefold, deterministic=True)
        text = " AND instr(casefold(c.name || ' ' || CASE WHEN c.project_id IS NULL THEN '' ELSE s.name END),?)>0"
    result = db.execute(
        f"""WITH studies AS (
            SELECT id,name,created_at,updated_at FROM wb_research_studies WHERE {predicate}
        ), totals AS (
            SELECT j.study_id,coalesce(x.conversation_id,'legacy-'||j.study_id) AS conversation_id,
                count(*) AS requests,sum(j.status IN ('queued','running')) AS active,
                sum(j.status='complete' AND EXISTS (
                    SELECT 1 FROM wb_research_reports r WHERE r.job_id=j.id
                    AND r.owner_user_id=j.owner_user_id AND r.study_id=j.study_id
                    AND r.content_state='ready' AND r.delete_requested_at IS NULL
                    AND r.user_readable_until>?)) AS reports,
                max(j.number) AS latest
            FROM wb_research_jobs j LEFT JOIN wb_research_conversation_jobs x ON x.job_id=j.id
            WHERE j.owner_user_id=? GROUP BY j.study_id,coalesce(x.conversation_id,'legacy-'||j.study_id)
        ), directory AS (
            SELECT id,project_id,storage_study_id,name,created_at,updated_at,0 AS legacy
            FROM wb_research_conversations WHERE owner_user_id=?
            UNION ALL
            SELECT 'legacy-'||s.id,s.id,s.id,'历史报告',s.created_at,s.updated_at,1
            FROM studies s WHERE NOT EXISTS (
                SELECT 1 FROM wb_research_independent_roots z WHERE z.study_id=s.id)
        ), visible AS MATERIALIZED (
            SELECT c.*,coalesce(t.requests,0) AS requests,coalesce(t.active,0) AS active,
                coalesce(t.reports,0) AS reports,j.id AS job_id,
                max(c.updated_at,coalesce(j.updated_at,0)) AS activity
            FROM directory c JOIN studies s ON s.id=c.storage_study_id
            LEFT JOIN totals t ON t.conversation_id=c.id AND t.study_id=s.id
            LEFT JOIN wb_research_jobs j ON j.owner_user_id=? AND j.study_id=s.id AND j.number=t.latest
            WHERE (c.legacy=0 OR t.requests>0)
            AND NOT EXISTS (SELECT 1 FROM wb_research_tombstones
                WHERE kind='conversation' AND object_id=c.id AND owner_user_id=?){text}
        ), page AS (
            SELECT * FROM visible ORDER BY activity DESC,id DESC LIMIT ? OFFSET ?
        )
        SELECT page.*,n.total FROM (SELECT count(*) AS total FROM visible) n
        LEFT JOIN page ON 1 ORDER BY page.activity DESC,page.id DESC""",
        (
            *parameters,
            store.clock(),
            owner,
            owner,
            owner,
            owner,
            *((search.casefold(),) if search else ()),
            limit,
            offset,
        ),
    ).fetchall()
    total = result[0]["total"]
    page = [row for row in result if row["id"] is not None]
    jobs = {}
    ids = [row["job_id"] for row in page if row["job_id"]]
    if ids:
        marks = ",".join("?" for _ in ids)
        jobs = {
            row["id"]: store._job_payload(row)
            for row in db.execute(
                JOB_SELECT + f"WHERE j.owner_user_id=? AND j.id IN ({marks})", (owner, *ids)
            )
        }
    studies = {row["storage_study_id"] for row in page}
    expires = {}
    if studies:
        marks = ",".join("?" for _ in studies)
        rows = db.execute(
            f"SELECT * FROM wb_research_studies WHERE owner_user_id=? AND id IN ({marks})",
            (owner, *studies),
        ).fetchall()
        expires = {s["id"]: s["expiresAt"] for s in store._study_payloads(db, owner, rows)}
    return dict(
        conversations=[
            conversation_summary(row, jobs.get(row["job_id"]), expires[row["storage_study_id"]])
            for row in page
        ],
        total=total,
        limit=limit,
        offset=offset,
    )
