import type { WorkbenchSessionState } from "./WorkbenchSession";
import type { Member, Session } from "./workbench-api";

// A routine check does not invalidate the last confirmed session. Transports
// wait for the result before dispatching work started while it is in flight.
export function sessionActionsBlocked(state: WorkbenchSessionState | null) {
  return !state?.session || state.checking || !!state.checkError || (state.validating && !state.routineRevalidating)
    || Date.parse(state.session.expires_at) <= Date.now();
}

/** A viewer role or an acceptance read-only account cannot change workbench data. */
export function memberWritable(member: Pick<Member, "role" | "read_only"> | undefined) {
  return !!member && member.role !== "viewer" && !member.read_only;
}

export function sameAccess(previous: Session, next: Session) {
  return previous.member.user_id === next.member.user_id && previous.member.authz_version === next.member.authz_version
    && previous.member.role === next.member.role && previous.member.read_only === next.member.read_only
    && previous.member.is_admin === next.member.is_admin && previous.csrf_token === next.csrf_token;
}

/** Same-origin invalidation only. Each tab discovers its own credentials. */
export function sessionNotifications(changed: () => void) {
  try {
    const channel = new window.BroadcastChannel("workbench-session-v1");
    channel.onmessage = event => { if (event.data === "changed") changed(); };
    return {
      publish() {
        // A closing document must still be able to finish signing out.
        try { channel.postMessage("changed"); } catch { /* Focus checks remain active. */ }
      },
      close() { channel.onmessage = null; channel.close(); },
    };
  } catch {
    // Some browsers disable messaging for private or partitioned storage.
    return undefined;
  }
}
