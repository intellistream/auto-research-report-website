"""A terminal wallet or a runner report cannot authorize a history read."""

import pytest
import test_private_control as c

from research_workbench.agent_skills.private_control import PrivateControl
from research_workbench.agent_skills.private_query_host import PrivateUnavailable
from research_workbench.agent_skills.private_witness import PrivateWitness

ctx, env, worlds, no_network = c.ctx, c.env, c.worlds, c.no_network


def test_history_never_uses_old_execution_or_ledger_as_witness(ctx):
    d = c.Duplex(ctx)
    d.start()
    d.admit()
    d.finish()
    d.seal()
    with ctx.e.control.connection() as db:
        record = c.approval.a._read(db, c.approval.a._key(ctx.actor[0], d.card.call_id))
    import json

    w = PrivateWitness(ctx.e.manifests, ctx.actor, d.card, d.ref, json.loads(record)["input"])
    reader = PrivateControl(ctx.svc)
    assert not reader._sessions
    with pytest.raises(PrivateUnavailable):
        reader.read_history(ctx.actor, d.ref, card=d.card, witness=w)
    assert not reader._sessions
