import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const ToolHost = createContext<HTMLElement | null>(null);

export function ReaderTools({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return <ToolHost.Provider value={host}>
    <div ref={setHost} className="site-reader-tools" data-selection-ignore="true" role="group" aria-label="阅读工具" />
    {children}
  </ToolHost.Provider>;
}

/** Only move the launcher. The drawer and its draft stay in their original reader. */
export function ReaderTool({ children, local = false, dialog }: { children: ReactNode; local?: boolean; dialog?: Element | null }) {
  const page = useContext(ToolHost);
  // A modal owns its focus order. Keep its tabs local even if it has no toolbar.
  const host = dialog ? dialog.querySelector("[data-reader-tools]") : local ? null : page;
  return host ? createPortal(children, host) : children;
}
