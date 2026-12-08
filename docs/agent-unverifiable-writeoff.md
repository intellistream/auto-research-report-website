# Unverifiable cancelled-call accounting

Run from an installed backend environment with the existing control database and
private data directory. Inspection is the default and uses SQLite `mode=ro` plus
`PRAGMA query_only=ON`; it does not instantiate the application, migrate schemas,
replay revocations, create private databases, or read prompts and messages.

```sh
python -m research_workbench.agent_runtime.reconcile_cli --database /approved/copy/workbench.sqlite3 --check
python -m research_workbench.agent_runtime.reconcile_cli --database /approved/copy/workbench.sqlite3 --apply --data-dir /approved/copy --call-id INTERNAL_CALL_ID --approval-ref OWNER_APPROVAL_EVENT --reason "Provider cannot recover usage for this cancelled request"
```

Inspection prints a SHA-256 call reference, age, ledger state and lease flag.
It is a candidate list, not an authorization or proof of private terminal state.
Apply requires the original internal call ID from the approved incident record;
the digest is not an apply target. Keep identities and user content out of reasons.
The default age is 900 seconds; the enforced minimum is 300 seconds. Both creation
and last state update must be older than the selected threshold.

Apply validates a running accounting ledger, a terminal private turn, no active
stream lease, an attached wallet for the same database and an outstanding sent
agent reservation. It closes only the specified call. Other unresolved calls keep
the turn pending. Audit insertion, held release and eligible turn settlement share
one SQLite transaction; any rejection rolls them back. Repeating exactly the same
approval, reason and age threshold is safe. Different parameters are rejected.

The raw `wb_agent_calls.state` remains `sent_unknown`: its zeros are unverified
placeholders, not provider usage or proof that nothing was sent. The immutable
`wb_runtime_meta` entry `agent_call_writeoff:v1:<call_id>` records approval, reason,
timestamp, original call, turn reservation, site reservation and prior held/breach.
The wallet receipt becomes `settled` with `settlement_kind=unverifiable_write_off`
and `usage_verified=false`; zero recorded
usage excludes unknown usage and never claims it was measured. The system absorbs
the unknown liability. Measured usage from other calls remains unchanged, as does
any existing breach flag. Settlement uses `cancelled_usage_unverifiable` even when
the private terminal state was failed or completed.

There is no DDL migration, table rebuild or new CHECK enum. Existing v4 databases
work unchanged, including backups and legacy queries. Older application versions
still see the original unknown call and may conservatively report pending when
asked to settle it again; do not interpret that raw state as fresh work or erase
its audit receipt. Provider reconciliation cannot overwrite a written-off call;
future provider adjustments require a separate reviewed accounting operation.
