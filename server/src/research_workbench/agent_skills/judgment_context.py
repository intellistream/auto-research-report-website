"""Resolve explicit project claims under the manifest's existing account transaction."""

from ..project_evidence.resolver import fail
from ..project_evidence.store import canonical
from ..project_judgments.reader import Lineage
from ..project_judgments.store import ProjectJudgmentsStore


class _SkillJudgments(ProjectJudgmentsStore):
    """Collect only IDs from Lineage's live, owner-scoped resolution pass."""

    def _check_visible(self, owner, project, db, control, card):
        # Ancestors must remain authorized, but cannot satisfy this revision.
        self.located = set()
        return super()._check_visible(owner, project, db, control, card)

    def _evidence(self, owner, project, db, control, identity):
        item, key = super()._evidence(owner, project, db, control, identity)
        if item.locator.is_resolvable():
            self.located.add(item.id)
        return item, key


def _located(card, located):
    support, counter = card.supportingEvidenceIds, card.counterEvidenceIds
    if not (support or counter) or not located.issuperset(support + counter):
        return False
    if card.epistemicStatus == "refuted":
        return bool(counter)
    return card.epistemicStatus == "inconclusive" or bool(support)


def resolve(store, db, control, manifest):
    refs = manifest.judgmentRefs
    if not refs:
        return
    if manifest.mode != "local_skill" or len({r.judgmentId for r in refs}) != len(refs):
        raise fail(422, "invalid_judgment_selection")
    project = manifest.projectId
    cards = _SkillJudgments(store.session_access, store.resolver)
    lineage = Lineage(cards, manifest.ownerId, project, db, control)
    context = []
    for ref in refs:
        # Verify even superseded ancestors and their source permissions. Never
        # replace an old selection with the latest prose on a historical read.
        card = lineage.read(ref.judgmentId, ref.revision)
        head = db.execute(
            "SELECT revision,lifecycle FROM agent_research_judgments "
            "WHERE study_id=? AND judgment_id=? ORDER BY revision DESC LIMIT 1",
            (project, ref.judgmentId),
        ).fetchone()
        if (
            not head
            or tuple(head) != (ref.revision, "active")
            or card.lifecycle != "active"
            or card.needsReview
            or card.dependencyIssues
            or not _located(card, cards.located)
        ):
            manifest._judgments_stale = True
        context.append(
            card.model_dump(
                include={
                    "id",
                    "revision",
                    "mechanismKey",
                    "claim",
                    "conditions",
                    "epistemicStatus",
                    "supportingEvidenceIds",
                    "counterEvidenceIds",
                    "route",
                    "experiment",
                    "readiness",
                }
            )
        )
        expiry = db.execute(
            "SELECT min(readable_until) FROM kb_sources JOIN agent_research_dependencies "
            "USING(source_key) WHERE target_kind='judgment' AND target_id=? AND target_revision<=?",
            (ref.judgmentId, ref.revision),
        ).fetchone()[0]
        if expiry is not None:
            manifest._judgment_expiries.append(expiry)
    if manifest._judgments_stale:
        # Keep the original refs for authorized historical reads only.
        manifest._judgments = ()
        return
    if len(canonical(context).encode()) > 16384:
        raise fail(422, "judgment_context_too_large")
    manifest._judgments = tuple(context)


def require_current(manifest):
    if manifest._judgments_stale:
        raise fail(409, "judgment_changed")
