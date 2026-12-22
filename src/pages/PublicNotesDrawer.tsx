import { lazy, useState } from "react";
import { currentReaderPath, readerLink } from "../features/reader/links";
import { loginRouteFor } from "./workbench-navigation";
import { useWorkbenchSession } from "./WorkbenchSession";
import { readerKind, sourceIdentity, type PublicSelection, type PublicSource } from "./public-content-source";
import { AnnotationBoundary } from "./ReaderAnnotations";
import OriginalNotesDrawer from "./OriginalNotesDrawer";

const MemberNotesDrawer = lazy(() => import("./MemberNotesDrawer"));

export interface PublicNotesDrawerProps {
  source: PublicSource;
  /** A fresh selection captured by PublicContentSelection; creates a new note. */
  selection: PublicSelection | null;
  /** Called after the drawer consumes or discards the pending selection. */
  onSelectionHandled: () => void;
  /** In-article markers asked for these notes: one opens the editor, several open the paragraph list. */
  requestedNotes?: string[] | null;
  onRequestedNotesHandled?: () => void;
}

export function GuestNotesDrawer() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <OriginalNotesDrawer open={open} onOpen={() => setOpen(true)} onClose={close} onCollapse={close}
    subtitle="仅自己可见" id="public-notes-drawer">
    {open && <div className="public-notes-signin">
      <a href={readerLink(loginRouteFor(currentReaderPath()))}>登录并返回此处</a>
    </div>}
  </OriginalNotesDrawer>;
}

function MemberEntry(props: PublicNotesDrawerProps & { identity: string }) {
  // Keep one focus target across loading, collapse and close. A closed
  // editor is discarded, a collapsed editor retains its unsaved draft.
  const [visible, setOpen] = useState<boolean>();
  const [count, setCount] = useState(0);
  const requested = props.selection?.target.dailyReportId === props.identity || Boolean(props.requestedNotes?.length);
  const open = visible ?? requested;
  const close = () => {
    setOpen(undefined);
    if (props.selection) props.onSelectionHandled();
    if (props.requestedNotes) props.onRequestedNotesHandled?.();
  };
  const rich = readerKind(props.source) !== "page";
  return <OriginalNotesDrawer open={open} onOpen={() => setOpen(true)} onClose={close} onCollapse={() => setOpen(false)}
    count={count} subtitle={rich ? "仅自己可见" : `页面 · ${props.source.id}`} id="public-notes-drawer">
    {(visible !== undefined || requested) &&
      <AnnotationBoundary pending={<p className="public-notes-empty" role="status">正在加载笔记…</p>}>
          <MemberNotesDrawer {...props} rich={rich} open={open} setOpen={setOpen} setCount={setCount} />
      </AnnotationBoundary>}
  </OriginalNotesDrawer>;
}

export default function PublicNotesDrawer(props: PublicNotesDrawerProps) {
  const session = useWorkbenchSession()?.session;
  if (import.meta.env.VITE_WORKBENCH_MODE !== "enabled") return null;
  let identity: string;
  try { identity = sourceIdentity(props.source); } catch { return null; }
  if (!session) return <GuestNotesDrawer key={identity} />;
  const { user_id, authz_version } = session.member;
  return <MemberEntry key={JSON.stringify([identity, user_id, authz_version])} {...props} identity={identity} />;
}
