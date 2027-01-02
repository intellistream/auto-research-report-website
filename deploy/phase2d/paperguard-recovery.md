# PaperGuard service identities on Workbench pod recovery

Use this addendum with the [Phase 2D offline release procedure](RUNBOOK.md).
It covers two host service identities and traversal of two existing directories.
Database startup, service configuration, application secrets and report issuance
have their own gates. The helper never starts a daemon or opens a manuscript.

| Supervisor marker in `config/supervisord.d/` | Role | Account | UID = GID |
|---|---|---|---|
| `paperguard-registry.conf` | `registry` | `wbpgregistry` | 977 |
| `paperguard-postgres.conf` | `postgres` | `pgledger` | 974 |

Each marker must be a single-link regular file owned by root:root with mode 0600.
Only metadata is checked. Without either marker the bootstrap patch leaves the
original path in use. The helper runs as root using system Python with isolated
imports, disabled bytecode and no site initialization. It requires the Linux ACL
tools, groupadd and useradd at their standard Debian paths. It never renumbers
an existing account, changes a login, accesses shadow records or removes ACLs.
Each account must use `/nonexistent`, `/usr/sbin/nologin`, its own dedicated
group and no supplementary groups. Existing account or ACL conflicts stop the run.

## Preflight and initial provisioning

Inspect only the reviewed, digest-verified helper. From the reviewed bundle
directory, in the target pod as the authorized operator, use the following
read-only commands. Replace `postgres` with `registry` for first-time registry setup.

```sh
/usr/bin/python3 -IBS paperguard_accounts.py --prepare postgres
/usr/bin/python3 -IBS paperguard_accounts.py --require-ready
```

The first command checks one explicitly requested role before its marker exists.
The second requires at least one marker and verifies **all configured roles**.
A successful plan can report `ready=false`. The `--require-ready` variant exits
nonzero for a pending change or conflict. In the receipt `missingUsers` and
`changedParents` refer to the preflight. After a write `ready` reflects readback.

During authorized initialization, with the service stopped and account/config
writers quiesced, run only for the required role and verify the result.

```sh
/usr/bin/python3 -IBS paperguard_accounts.py --prepare postgres --apply
/usr/bin/python3 -IBS paperguard_accounts.py --prepare postgres --require-ready
```

Install the separately reviewed marker before a restart. Bootstrap will not
provision a service with no marker. Do not create empty markers for testing.

## Recovery patch

Preserve the original runtime script, helper if present, configuration and
release in a private rollback location. Use a root-owned, non-writable bundle
directory and verify the expected baseline first. The patch targets the
deployed revision below, independent of the base Phase 2D patch. A mismatch
requires reviewing the new baseline. Run with a shell that stops on failure.

```sh
set -eu
: "${BUNDLE:?set BUNDLE to the absolute reviewed phase2d directory}"
cd /root/workbench
printf '%s  %s\n' 4fff6021a0389af3c9ce893f8981ca45c3438ebab3ef27eed43986a6772dbba2 bin/bootstrap-pod-runtime.sh | sha256sum --check -
patch --dry-run --fuzz=0 -p1 < "$BUNDLE/paperguard-bootstrap.patch"
```

After a clean dry run, during the approved offline window, first confirm
`scripts` is a real, trusted root-owned directory. Review any existing helper
before replacement. Keep the previous script ownership and mode.

```sh
install -o root -g root -m 0500 "$BUNDLE/paperguard_accounts.py" scripts/paperguard_accounts.py
patch --fuzz=0 -p1 < "$BUNDLE/paperguard-bootstrap.patch"
bash -n bin/bootstrap-pod-runtime.sh
bin/bootstrap-pod-runtime.sh --no-start
/usr/bin/python3 -IBS scripts/paperguard_accounts.py --bootstrap --require-ready
```

The patch verifies the helper digest, mode and ownership. Before standard
account allocation, it reserves only enabled fixed identities. The second
check includes the six standard Workbench users required by the original
bootstrap. When the outer daemon is running the helper only checks readiness.
For these sites, additive ACL operations give missing users only `--x` on
`/root` and `/root/workbench`. Existing masks, unrelated entries and default
ACLs must survive exact readback. No PaperGuard grants are made on `config`,
`run`, data directories or descendants. A later failure can leave an earlier
completed step in place. Keep services stopped, inspect metadata, correct
the cause and re-run the preflight. Never remove a UID, GID or ACL on retry.

Before reopening ingress repeat the Phase 2D health and rootfs checks and the
service-specific readiness checks. On rollback restore the saved script and
helper together while offline. The original bootstrap can clear the new
traversal grants, so leave dependent services stopped until verified again.
Do not downgrade a database or remove any identities as part of this rollback.
