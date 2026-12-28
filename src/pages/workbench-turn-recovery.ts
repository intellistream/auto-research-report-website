// One unresolved POST per parent in this tab. Only an opaque scope and random
// request key survive navigation. The server checks the full body on replay.
const prefix = "wb:turn:v1:";

async function scopeHash(...parts: string[]) {
  const scope = new TextEncoder().encode(JSON.stringify(parts));
  const bytes = await crypto.subtle.digest("SHA-256", scope);
  return Array.from(new Uint8Array(bytes, 0, 16), n => n.toString(16).padStart(2, "0")).join("");
}

export async function turnSlot(owner: string, project: string, session: string, parent: string) {
  return prefix + await scopeHash(owner, project, session) + await scopeHash(owner, project, session, parent);
}

// Snapshot before reading history. Never erase a key reserved during pagination,
// or a different session's pending submission when a revoked parent disappears.
export function pendingSnapshot() {
  try {
    return Object.keys(sessionStorage).filter(key => key.startsWith(prefix))
      .map(slot => ({slot, key:sessionStorage.getItem(slot)}));
  } catch { return []; }
}

export async function pruneTurns(snapshot: ReturnType<typeof pendingSnapshot>, owner: string,
  project: string, session: string, parents: string[], current: () => boolean) {
  if (!snapshot.length) return;
  const group = prefix + await scopeHash(owner, project, session);
  const pending = snapshot.filter(entry => entry.slot.startsWith(group));
  if (!pending.length) return;
  const live = new Set(await Promise.all(parents.map(async id => group + await scopeHash(owner, project, session, id))));
  if (current()) for (const {slot,key} of pending) if (key && !live.has(slot)) forgetTurn(slot,key);
}

export function readTurn(slot: string) {
  const key = sessionStorage.getItem(slot);
  if (key !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key))
    throw new Error("Invalid pending turn");
  return key;
}

export function reserveTurn(slot: string, expected: string | null, fresh: boolean) {
  if (readTurn(slot) !== expected) throw new Error("Pending turn changed");
  if (expected && !fresh) return expected;
  const key = crypto.randomUUID();
  sessionStorage.setItem(slot, key);
  return key;
}

export function forgetTurn(slot: string, key: string) {
  try {
    if (sessionStorage.getItem(slot) === key) sessionStorage.removeItem(slot);
  } catch { /* Storage can become unavailable after dispatch. */ }
}

export function clearPendingTurns() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}
