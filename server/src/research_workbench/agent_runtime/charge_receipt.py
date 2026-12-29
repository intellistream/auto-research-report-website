"""Read-only v1 receipt for the workbench's USD model budget, never card charges."""

from ..agent_storage.control_schema import UNVERIFIABLE_WRITE_OFF_ERROR
from .model_provider_policy import (
    FLASH_MODEL,
    GENNOVA_CANONICAL_ID,
    GENNOVA_MODEL,
    GENNOVA_PRICE_VERSION,
    GENNOVA_PROVIDER,
)
from .sse import TERMINAL_STATES, fail


def _verified_call(call):
    tokens = call["input_tokens"] + call["output_tokens"]
    if call["state"] == "not_started":
        return not (tokens or call["cached_tokens"] or call["cost_nusd"])
    if call["state"] != "completed" or not tokens or call["cached_tokens"] > call["input_tokens"]:
        return False
    # Only these answer paths persist provider list_cost or a metered zero-cash
    # receipt. SystemOne stores an estimate even when its price_version matches.
    identity = call["provider"], call["model_id"], call["canonical_id"]
    version = call["price_version"]
    if identity == (GENNOVA_PROVIDER, GENNOVA_MODEL, GENNOVA_CANONICAL_ID):
        return version == GENNOVA_PRICE_VERSION and call["cost_nusd"] == 0
    # Legacy writers defaulted omitted costs to zero. Neither external price
    # version nor a matching ledger total proves a zero-price receipt.
    if call["cost_nusd"] <= 0:
        return False
    if identity == ("opencode", FLASH_MODEL, "opencode/" + FLASH_MODEL):
        return version in {"opencode-go-list-cost-v1", "list-2026-12"}
    return (
        identity == ("opencode", "kimi-k2.5", "moonshotai/kimi-k2.5") and version == "list-2026-12"
    )


def charge_receipt(store, owner, turn):
    """Use the authorized history DTO and one consistent, indexed ledger snapshot."""
    if turn["requestedSkill"] is not None or turn["referencesUnavailable"]:
        raise fail("not_found")
    result = dict(version=1, turnId=turn["turnId"], status="pending", amountNusd=None)
    if turn["state"] not in TERMINAL_STATES or turn["settlementState"] != "settled":
        return result
    with store.connection() as db:
        rows = db.execute(
            """SELECT l.state AS settlement, l.actual_tokens, l.actual_cost_nusd,
                      l.charged_turn, l.started, l.error_code, l.settled_at,
                      c.state, c.provider, c.model_id, c.canonical_id, c.price_version,
                      c.input_tokens, c.output_tokens, c.cached_tokens, c.cost_nusd
               FROM wb_agent_usage_ledger l LEFT JOIN wb_agent_calls c ON c.turn_id=l.turn_id
               WHERE l.turn_id=? AND l.owner_user_id=? AND l.session_id=? AND l.currency='USD'""",
            (turn["turnId"], owner, turn["sessionId"]),
        ).fetchall()
    if not rows:
        raise fail("not_found")
    ledger = rows[0]
    if ledger["settlement"] not in {"settled", "released"}:
        return result
    result["status"] = "unavailable"
    if ledger["settled_at"] is None or ledger["error_code"] == UNVERIFIABLE_WRITE_OFF_ERROR:
        return result
    calls = rows if ledger["state"] is not None else []
    if ledger["settlement"] == "released":
        if (
            ledger["started"]
            or ledger["charged_turn"]
            or any(c["state"] != "not_started" for c in calls)
        ):
            return result
    elif not calls:
        # A legacy zero total alone cannot prove that no request was sent.
        return result
    if not all(_verified_call(c) for c in calls):
        return result
    amount = ledger["actual_cost_nusd"]
    if amount != sum(c["cost_nusd"] for c in calls) or ledger["actual_tokens"] != sum(
        c["input_tokens"] + c["output_tokens"] for c in calls
    ):
        return result
    # Decimal string preserves every nano-dollar across JS's safe integer limit.
    return result | dict(status="charged" if amount else "not_charged", amountNusd=str(amount))
