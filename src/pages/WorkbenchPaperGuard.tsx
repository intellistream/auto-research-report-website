import { useLayoutEffect, useRef, useState } from "react";
import type { Session } from "./workbench-api";
import { sameAccess } from "./workbench-session-access";

type Review = { project: string; session: Session };
type Mount = (root: HTMLElement, review: Review) => () => void;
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
  const [opened, setOpened] = useState<Review>();
  const [status, setStatus] = useState("");
  // The host refreshes the session object every 15s. Preserve a review only for identical access.
  const current = opened && opened.project === project && sameAccess(opened.session, session)
    && opened.session.read_binding === session.read_binding && opened.session.expires_at === session.expires_at;
  useLayoutEffect(() => {
    if (!opened) return;
    const element = root.current;
    if (!current || !element) { setOpened(undefined); return; }
    let stopped = false, dispose: (() => void) | undefined;
    load().then(mount => {
      if (stopped) return;
      if (!(Date.parse(opened.session.expires_at) > Date.now())) { setOpened(undefined); return; }
      dispose = mount(element, opened);
      setStatus("");
    }).catch(() => {
      if (stopped) return;
      element.replaceChildren();
      setStatus("复核暂不可用，请关闭后重试。");
    });
    return () => { stopped = true; dispose?.(); element.replaceChildren(); };
  }, [opened, current, load]);
  return <>
    <button type="button" className="wb-button" aria-expanded={!!current} onClick={() => {
      if (current) setOpened(undefined);
      else { setStatus("正在打开复核…"); setOpened({ project, session }); }
    }}>稿件复核</button>
    {current && <>{status && <p role="status">{status}</p>}<div ref={root} /></>}
  </>;
}
