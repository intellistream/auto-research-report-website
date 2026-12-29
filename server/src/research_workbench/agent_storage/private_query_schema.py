"""Optional owner-local storage. Installed only by an explicit private approval."""


def install_private_queries(db):
    db.execute("""CREATE TABLE IF NOT EXISTS private_query_attempts (
        run_id TEXT PRIMARY KEY NOT NULL, attempt_id TEXT UNIQUE NOT NULL,
        manifest_id TEXT NOT NULL REFERENCES agent_material_manifests(manifest_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, digest TEXT NOT NULL, session_id TEXT NOT NULL,
        project_id TEXT NOT NULL, epoch INTEGER NOT NULL, confirmation_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('approved','running','sealed','failed','cancelled','revoked')),
        delivery TEXT NOT NULL CHECK(delivery IN ('not_sent','unknown')),
        result BLOB, binding TEXT,
        CHECK((state='sealed')=(result IS NOT NULL AND binding IS NOT NULL))
    )""")
    db.execute("""CREATE INDEX IF NOT EXISTS private_queries_manifest
        ON private_query_attempts(manifest_id)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS private_queries_revoke
        AFTER UPDATE OF state ON agent_material_manifests WHEN NEW.state='revoked'
        BEGIN
          UPDATE private_query_attempts SET state='revoked', result=NULL, binding=NULL
          WHERE manifest_id=NEW.manifest_id;
        END""")


def install_private_cards(db):
    install_private_queries(db)
    db.execute("""CREATE TABLE IF NOT EXISTS private_query_cards (
        call_id TEXT PRIMARY KEY NOT NULL, action_id TEXT UNIQUE NOT NULL,
        manifest_id TEXT UNIQUE NOT NULL REFERENCES agent_material_manifests(manifest_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL, project_id TEXT NOT NULL, epoch INTEGER NOT NULL,
        card_meta_json TEXT NOT NULL CHECK(json_valid(card_meta_json)), expires_at REAL NOT NULL,
        run_id TEXT UNIQUE, attempt_id TEXT,
        CHECK((run_id IS NULL)=(attempt_id IS NULL))
    )""")
