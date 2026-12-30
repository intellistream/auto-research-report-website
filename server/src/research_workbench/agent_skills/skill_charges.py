"""Owner-only model budgets. Material receipts are not financial transactions."""

from ..project_evidence.resolver import fail
from . import evidence_packet as packets
from .workflow_specs import WORKFLOWS


def reservation_nusd(config, tokens):
    return max(config.max_cost_nusd, tokens * 10_000)


def budget(store, member, calls):
    """Estimate admission at the maximum request size. Never promise a bill or a price."""
    config = getattr(store, "packet_config", None)
    if not config or not getattr(config, "configured", False):
        return None
    usage = store.ledger.get_dual_track_usage(member)["track2"]
    remaining = usage["remaining"]["costNusd"] if usage["configured"] else None
    output = max(
        stage.max_output_tokens
        for skill in WORKFLOWS
        for stage in packets.configured_stages(store, skill, "research-v2")
    )
    # Match NatureSkillExecutor._prepare. The daily balance may include other
    # turns and reservations, so never infer a run charge by subtracting balances.
    tokens = config.max_request_bytes + 1024 + output
    return {
        "estimateNusd": str(reservation_nusd(config, tokens) * calls),
        "remainingNusd": str(remaining) if remaining is not None else None,
    }


def run_charges(store, member, identity, run_id):
    with store.access(identity, run_id) as (db, _, row, _):
        if row["state"] == "revoked" or row["workflow_version"] != "research-v2":
            raise fail(409, "source_revoked")
        attempts = []
        for stage, attempt, state, billing, cost in db.execute(
            "SELECT stage,attempt,state,billing_state,cost_units FROM agent_skill_stage_attempts "
            "WHERE run_id=? AND workflow_version=? ORDER BY started_at,stage,attempt",
            (run_id, row["workflow_version"]),
        ):
            if billing == "settled":
                status, amount = "settled", str(cost)
            elif billing == "none" and state != "running" and cost == 0:
                status, amount = "not_charged", "0"
            else:
                status, amount = "pending", None
            attempts.append(dict(stage=stage, attempt=attempt, status=status, amountNusd=amount))
        revision = row["revision"]
    return dict(runId=run_id, revision=revision, attempts=attempts, budget=budget(store, member, 1))
