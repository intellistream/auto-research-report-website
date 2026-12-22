import type { WorkbenchSessionState } from "./WorkbenchSession";
import type { Session } from "./workbench-api";

// A routine check does not invalidate the last confirmed session. Transports
// wait for the result before dispatching work started while it is in flight.
export function sessionActionsBlocked(state: WorkbenchSessionState | null) {
  return !state?.session || state.checking || !!state.checkError || (state.validating && !state.routineRevalidating)
    || Date.parse(state.session.expires_at) <= Date.now();
}

export function sameAccess(previous: Session, next: Session) {
  return previous.member.user_id === next.member.user_id && previous.member.authz_version === next.member.authz_version
    && previous.member.role === next.member.role && previous.member.read_only === next.member.read_only
    && previous.member.is_admin === next.member.is_admin && previous.csrf_token === next.csrf_token;
}
