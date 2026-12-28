// One unresolved POST per parent in this tab. Only an opaque scope and random
// request key survive navigation. The server checks the full body on replay.
const prefix = "wb:turn:v1:";

export async function turnSlot(owner: string, project: string, session: string, parent: string) {
  const scope = new TextEncoder().encode(JSON.stringify([owner, project, session, parent]));
  const bytes = await crypto.subtle.digest("SHA-256", scope);
  return prefix + Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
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
