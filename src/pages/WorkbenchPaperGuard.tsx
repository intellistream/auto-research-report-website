import { useLayoutEffect, useRef, useState } from "react";
import type { Session } from "./workbench-api";
import { sameAccess } from "./workbench-session-access";

type Review = { project: string; session: Session };
type Dispose = (() => void) & { extendSession?: (session: Session) => boolean };
type Panel = { session: Session; dispose?: Dispose };
type Mount = (root: HTMLElement, review: Review) => Dispose;
export type PaperGuardLoader = () => Promise<Mount>;

// Only local, reviewed build inputs can provide this optional panel.
const files = import.meta.env.VITE_WORKBENCH_MODE === "enabled" && import.meta.env.VITE_PAPERGUARD === "enabled"
  ? import.meta.glob<{ mountPaperGuard: Mount }>("../../.local-preview/paperguard/panel.{js,css}") : {};
const script = "../../.local-preview/paperguard/panel.js";
const styles = "../../.local-preview/paperguard/panel.css";
const loadBundled: PaperGuardLoader = async () => {
  const [panel] = await Promise.all([files[script](), files[styles]()]);
  return panel.mountPaperGuard;
};
export function paperGuardLoader(): PaperGuardLoader | undefined {
  if (script in files && styles in files) return loadBundled;
}

export function WorkbenchPaperGuard({ project, session, load }: Review & { load: PaperGuardLoader }) {
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<Panel | null>(null);
  const [opened, setOpened] = useState<Review>();
  const [status, setStatus] = useState("");
  // The host refreshes the session object every 15s. Preserve a review only for identical access.
  const current = opened && opened.project === project && session.authenticated && sameAccess(opened.session, session)
    && opened.session.read_binding === session.read_binding && opened.session.member.status === session.member.status;
  useLayoutEffect(() => {
    if (!opened) return;
    const element = root.current;
    if (!current || !element) { setOpened(undefined); return; }
    const active: Panel = { session: opened.session };
    panel.current = active;
    load().then(mount => {
      if (panel.current !== active) return;
      if (!(Date.parse(active.session.expires_at) > Date.now())) { setOpened(undefined); return; }
      active.dispose = mount(element, { project: opened.project, session: active.session });
      setStatus("");
    }).catch(() => {
      if (panel.current !== active) return;
      element.replaceChildren();
      setStatus("复核暂不可用，请关闭后重试。");
    });
    return () => { panel.current = null; active.dispose?.(); element.replaceChildren(); };
  }, [opened, current, load]);
  useLayoutEffect(() => {
    const active = panel.current;
    if (!active) return;
    // A workspace request can slide the idle deadline. Compare with the last
    // accepted deadline, including renewals received while the module loads.
    const expires = Date.parse(active.session.expires_at);
    if (!(expires > Date.now())) { setOpened(undefined); return; }
    if (session.expires_at === active.session.expires_at) return;
    try {
      if (Date.parse(session.expires_at) > expires && (!active.dispose || active.dispose.extendSession?.(session) === true)) {
        active.session = session;
        return;
      }
    } catch { /* The panel could not confirm the renewal. */ }
    setOpened(undefined);
  }, [session, opened, current, load]);
  return <>
    <button type="button" className="wb-button" aria-expanded={!!current} onClick={() => {
      if (current) setOpened(undefined);
      else { setStatus("正在打开复核…"); setOpened({ project, session }); }
    }}>稿件复核</button>
    {current && <>{status && <p role="status">{status}</p>}<div ref={root} /></>}
  </>;
}
