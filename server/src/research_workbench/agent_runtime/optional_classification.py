"""Identity and fallback policy for the optional SystemOne answer classifier.

The classifier selects an answer policy; it is not the answer itself. If it
fails after a request may have been sent, its ledger row stays sent_unknown
until reconciliation, but it must not block the paid answer call or later user
turns. A process-local cooldown avoids creating more unresolved classifier rows
on every request while the provider is unavailable.
"""

CLASSIFIER_PROVIDER = "opencode"
CLASSIFIER_MODEL = "jev-1.14"
CLASSIFIER_CANONICAL_ID = "typesafe/jev-1.14.0"
CLASSIFIER_COOLDOWN_SECONDS = 300.0
# The marker lives beside the ledger so an unknown classifier row is not
# confused with a failed retrieval/answer call using the same Jev model.
CLASSIFIER_MARKER_PREFIX = "agent:optional-classifier:"


def mark_classifier_call(control_store, call_id):
    with control_store.transaction() as db:
        db.execute(
            "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)",
            (CLASSIFIER_MARKER_PREFIX + call_id, "true"),
        )


def classifier_call_exists(connection, call_id):
    return (
        connection.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=?",
            (CLASSIFIER_MARKER_PREFIX + call_id,),
        ).fetchone()
        is not None
    )


# SQL predicates use a bound prefix parameter after the call id column.
CLASSIFIER_PENDING_SQL = "NOT EXISTS (SELECT 1 FROM wb_runtime_meta w WHERE w.key=?||c.call_id)"
