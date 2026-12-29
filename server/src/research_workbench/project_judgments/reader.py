"""Bounded projections of project cards and scientific comparisons.

Rows are ordered by (judgment, revision). Within *one* validation pass the
proof for revision N is also the prefix required by N+1. Never carry that
proof into the final pass, a new page or another request.
"""

import base64
import hashlib
import json
import re
from dataclasses import dataclass

from fastapi import HTTPException

from ..agent_storage.user_kb_store import SourceArchivedError, SourceDeletedError
from ..project_evidence.resolver import fail
from ..project_evidence.store import canonical
from ..research.errors import ResearchError
from ..research_contracts import (
    CONDITION_FIELDS,
    FalsifiableJudgmentCard,
    JudgmentEvidenceRelation,
    MechanismMatrixEntry,
)


def condition_mismatch(left, right):
    mismatch = [
        name
        for name in CONDITION_FIELDS
        if getattr(left, name) is None or getattr(left, name) != getattr(right, name)
    ]
    if left.unknownFields or right.unknownFields:
        mismatch.append("unknownFields")
    return mismatch


class Lineage:
    def __init__(self, store, owner, project, db, control):
        self.store, self.owner, self.project = store, owner, project
        self.db, self.control = db, control
        self.identity = None

    def read(self, identity, revision):
        if identity != self.identity:
            self.identity, self.through, self.hidden = identity, 0, False
        if self.hidden or revision <= self.through:
            raise fail(404, "not_found")
        try:
            # Filters and cursors can skip ancestors. Fill each gap even if the
            # current card no longer cites the original source.
            current = None
            rows = self.db.execute(
                """SELECT revision,body_json FROM agent_research_judgments
                   WHERE study_id=? AND judgment_id=? AND revision>? AND revision<=?
                   ORDER BY revision""",
                (self.project, identity, self.through, revision),
            )
            try:
                for number, body in rows:
                    card = FalsifiableJudgmentCard.model_validate_json(body)
                    if (
                        number != self.through + 1
                        or card.projectId != self.project
                        or card.id != identity
                        or card.revision != number
                    ):
                        raise ValueError("invalid revision lineage")
                    self.store._check_visible(self.owner, self.project, self.db, self.control, card)
                    current, self.through = card, number
            finally:
                rows.close()
            if current is None or self.through != revision:
                raise ValueError("missing revision")
            self.store.kb._deny_revoked(self.db, "judgment", identity)
            return current
        except (SourceDeletedError, SourceArchivedError, ResearchError, ValueError):
            self.hidden = True
            raise fail(404, "not_found") from None
        except HTTPException:
            self.hidden = True
            raise

    def visible(self, identity, revision):
        try:
            return self.read(identity, revision)
        except HTTPException as error:
            if error.status_code not in {404, 409, 422}:
                raise
            return None

    def entries(self, card, sections):
        # Keep distinct experiments and evidence rows even for identical
        # mechanisms. Compare the live pin against this exact revision.
        rows = self.db.execute(
            """SELECT evidence_id, body_json FROM agent_mechanism_entries
               WHERE judgment_id=? AND judgment_revision=? ORDER BY evidence_id""",
            (card.id, card.revision),
        ).fetchall()
        for identity, body in rows:
            stored = MechanismMatrixEntry.model_validate_json(body)
            if (
                stored.judgmentId != card.id
                or stored.judgmentRevision != card.revision
                or stored.evidenceId != identity
            ):
                raise fail(404, "not_found")
            evidence, _ = self.store._evidence(
                self.owner, self.project, self.db, self.control, identity
            )
            sections[identity] = evidence.locator.section
            mismatch = condition_mismatch(card.conditions, evidence.conditions)
            yield stored.model_copy(
                update={
                    "conditions": card.conditions,
                    "evidenceConditions": evidence.conditions,
                    "comparable": not mismatch,
                    "conditionMismatch": mismatch,
                    "judgmentLifecycle": card.lifecycle,
                    "epistemicStatus": card.epistemicStatus,
                    "needsReview": card.needsReview,
                }
            )

    def history_evidence(self, card):
        """Project the original revision's identities; never substitute a newer pin.

        Pin IDs are immutable bindings of source/version/locator. Unlink keeps
        locator-only snapshots on the card; privacy revocation still invalidates
        the entire lineage before this projection can be returned.
        """
        evidence = {item.id: item for item in card.unlinkedEvidence}
        if any(item.projectId != self.project for item in evidence.values()):
            raise fail(404, "not_found")
        relations = {item.evidenceId: item for item in card.unlinkedRelations}
        for row in self.db.execute(
            "SELECT evidence_id,body_json FROM agent_mechanism_entries "
            "WHERE judgment_id=? AND judgment_revision=? ORDER BY evidence_id",
            (card.id, card.revision),
        ):
            entry = MechanismMatrixEntry.model_validate_json(row[1])
            if (entry.judgmentId, entry.judgmentRevision, entry.evidenceId) != (
                card.id,
                card.revision,
                row[0],
            ):
                raise fail(404, "not_found")
            item, locator_key = self.store._evidence(
                self.owner, self.project, self.db, self.control, entry.evidenceId
            )
            if (
                entry.locatorKey != locator_key
                or locator_key
                != hashlib.sha256(canonical(item.locator.model_dump()).encode()).hexdigest()
            ):
                raise fail(409, "version_conflict")
            evidence[item.id] = item
            relations[item.id] = JudgmentEvidenceRelation(
                evidenceId=item.id, relation=entry.relation, unknownReason=entry.unknownReason
            )
        for ids, relation in (
            (card.supportingEvidenceIds, "supports"),
            (card.counterEvidenceIds, "refutes"),
        ):
            for identity in ids:
                if identity not in relations or relations[identity].relation != relation:
                    raise fail(404, "not_found")
                if identity not in evidence:
                    raise fail(404, "not_found")
        # An unlink snapshot is not an authorization lease. Check its exact
        # version and location again, even when this helper is used independently.
        for item in card.unlinkedEvidence:
            self.store.resolver.resolve(
                self.owner,
                self.project,
                self.db,
                self.control,
                item.sourceKey,
                item.pinnedRevision,
                item.locator,
            )
        if any(identity not in evidence for identity in relations):
            raise fail(404, "not_found")
        return dict(
            judgmentId=card.id,
            judgmentRevision=card.revision,
            evidence=list(evidence.values()),
            relations=list(relations.values()),
        )


@dataclass(frozen=True)
class JudgmentQuery:
    includeHistory: bool = False
    judgmentId: str | None = None
    mechanismKey: str | None = None
    lifecycle: str | None = None
    epistemicStatus: str | None = None
    # None selects cards. A tuple (including empty) selects matrix rows.
    conditions: tuple[tuple[str, str], ...] | None = None

    def matches(self, card):
        return (
            (self.mechanismKey is None or card.mechanismKey == self.mechanismKey)
            and (self.lifecycle is None or card.lifecycle == self.lifecycle)
            and (self.epistemicStatus is None or card.epistemicStatus == self.epistemicStatus)
            and all(
                getattr(card.conditions, name) == value for name, value in self.conditions or ()
            )
        )

    def start(self, scope, cursor):
        key = hashlib.sha256(
            canonical([scope.owner, scope.project, vars(self)]).encode()
        ).hexdigest()
        if cursor is None:
            return key, ("", 0)
        try:
            value = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
            if (
                not isinstance(value, list)
                or len(value) != 3
                or value[0] != key
                or not isinstance(value[1], str)
                or not re.fullmatch(r"[a-f0-9-]{36}", value[1])
                or type(value[2]) is not int
                or not 1 <= value[2] <= 2_147_483_647
            ):
                raise ValueError
            return key, (value[1], value[2])
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise fail(422, "invalid_cursor") from None

    def candidates(self, db, project, after):
        # Both shapes seek through the same covering index. The latest-only
        # cursor advances past the whole ID, even if a new revision arrives.
        if self.includeHistory:
            sql = """SELECT judgment_id, revision FROM agent_research_judgments
                     WHERE study_id=? AND (judgment_id, revision)>(?,?)"""
            order = " ORDER BY judgment_id, revision LIMIT 100"
        else:
            sql = """SELECT judgment_id, max(revision) FROM agent_research_judgments
                     WHERE study_id=? AND judgment_id>?"""
            order = " GROUP BY judgment_id ORDER BY judgment_id LIMIT 100"
        target = ()
        if self.judgmentId is not None:
            sql += " AND judgment_id=?"
            target = (self.judgmentId,)
        while True:
            position = after if self.includeHistory else after[:1]
            rows = db.execute(sql + order, (project, *position, *target)).fetchall()
            for identity, revision in rows:
                after = (identity, revision)
                yield after
            if len(rows) < 100:
                return

    def page(self, store, scope, *, cursor=None, limit=50):
        key, after = self.start(scope, cursor)

        def project(db, control):
            # Selection retains just the ordered identities, never card bodies.
            first = Lineage(store, scope.owner, scope.project, db, control)
            selected = []
            next_cursor = None
            for point in self.candidates(db, scope.project, after):
                candidate = first.visible(*point)
                if candidate is None or not self.matches(candidate):
                    continue
                if len(selected) == limit:
                    next_cursor = base64.urlsafe_b64encode(
                        canonical([key, *selected[-1]]).encode()
                    ).decode()
                    break
                selected.append(point)
            final = Lineage(store, scope.owner, scope.project, db, control)
            items, sections, history_evidence = [], {}, []
            for point in selected:
                card = final.visible(*point)
                if card is None or not self.matches(card):
                    continue
                if self.conditions is None:
                    items.append(card)
                    if self.includeHistory:
                        history_evidence.append(final.history_evidence(card))
                else:
                    items.extend(final.entries(card, sections))
            result = {"items": items, "nextCursor": next_cursor}
            if self.includeHistory and self.conditions is None:
                result["historyEvidence"] = history_evidence
            # A comparison page contains exactly the authorized rows of these
            # revisions. The reader need not download every card and pin to join it.
            if self.conditions is not None:
                result.update(projectId=scope.project, evidenceSections=sections)
            return result

        return store.read_page(scope, project)
