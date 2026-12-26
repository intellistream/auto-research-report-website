import LoadingSkeleton from "./LoadingSkeleton";
import { lazy, Suspense, useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AsyncLoadBoundary } from "./AsyncLoadBoundary";
import assistantMascot from "./assistant-mascot.webp";
import { chooseDock, constrainAssistant, viewportSize, type Dock, type Point } from "./assistant-position";
import { useFloatingDrag } from "./useFloatingDrag";
import "./research-assistant.css";

const ResearchAssistantPanel = lazy(() => import("./ResearchAssistantPanel"));

export function Mascot() {
  return <span className="research-assistant-mascot">
    <img src={assistantMascot} alt="" decoding="async" draggable={false} />
  </span>;
}

type ReportControl = {
  trigger: RefObject<HTMLButtonElement | null>;
  label: string;
  expanded: boolean;
  open: boolean;
  launch: () => void;
  close: () => void;
  switchMode: () => void;
};

export default function ResearchAssistant({ hidden = false, control }: { hidden?: boolean; control?: ReportControl }) {
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const [position, setPosition] = useState<Point | null>(null);
  const [dock, setDock] = useState<Dock>({ above: true, right: true });
  const [dialog, setDialog] = useState<HTMLElement | null>(null);
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = control?.trigger ?? ownTrigger;
  const anchor = useRef<HTMLElement>(null);
  const panelId = useId();
  const visible = (control?.open ?? open) && !hidden;
  const expanded = control?.expanded ?? visible;
  const personal = expanded && !visible && !hidden;
  useLayoutEffect(() => { if (visible) setRequested(true); }, [visible]);
  const dragWidget = useFloatingDrag(anchor, (start, delta) => {
    setPosition(constrainAssistant(
      { ...start, x: start.x + delta.x, y: start.y + delta.y },
      dialog?.getBoundingClientRect(), dock, viewportSize(),
    ));
  });

  const alignTrigger = useCallback((panel: HTMLElement | null) => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    const viewport = viewportSize();
    // A layout may reserve a slot in the header. Only the default anchor can
    // use that slot. Manually dragged panels stay below the header as usual.
    if (!anchor.current?.style.top && bounds.bottom <= (viewport.top ?? 0)) viewport.top = 0;
    const point = constrainAssistant(bounds, panel?.getBoundingClientRect(), dock, viewport);
    if (point.x !== bounds.x || point.y !== bounds.y) setPosition(point);
  }, [dock]);

  useLayoutEffect(() => {
    const button = anchor.current;
    if (!button || hidden || personal) return;
    const update = () => alignTrigger(dialog);
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(button);
    if (dialog) observer?.observe(dialog);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [alignTrigger, dialog, hidden, personal]);

  const reset = useCallback(() => setOpen(false), []);
  const close = control?.close ?? reset;

  function minimize() {
    close();
    trigger.current?.focus({ preventScroll: true });
  }

  function toggle() {
    if (expanded) {
      minimize();
      return;
    }
    const bounds = anchor.current?.getBoundingClientRect();
    if (bounds) setDock(chooseDock(bounds, viewportSize()));
    if (control) control.launch();
    else setOpen(true);
  }

  return (
    <aside
      className="research-assistant"
      ref={anchor}
      aria-label={hidden ? undefined : "AI 提问"}
      hidden={hidden}
      style={position && !personal ? { left: position.x, top: position.y, right: "auto", bottom: "auto" } : undefined}
      data-side={dock.above ? "above" : "below"}
      data-align={dock.right ? "right" : "left"}
    >
      {/* Once requested, the panel owns its conversation across minimization and route changes. */}
      {(requested || visible) && (
        <AsyncLoadBoundary fallback={visible ? (
          <div className="research-assistant-panel research-assistant-load-status" role="alert">
            研报助手暂时无法打开。
            <button type="button" onClick={() => window.location.reload()}>重新加载网页</button>
          </div>
        ) : null}>
          <Suspense fallback={visible ? (
            <div className="research-assistant-panel research-assistant-load-status"><LoadingSkeleton label="研报助手" /></div>
          ) : null}>
            <ResearchAssistantPanel open={visible} id={panelId} dock={dock} trigger={anchor} mascot={control ? null : <Mascot />} onSwitch={control?.switchMode}
              dragWidget={dragWidget} onMinimize={minimize} onClose={close} onPanelChange={setDialog} alignTrigger={alignTrigger} />
          </Suspense>
        </AsyncLoadBoundary>
      )}
      {!hidden && <button
        type="button"
        className="research-assistant-trigger"
        ref={trigger}
        aria-label={control?.label ?? (visible ? "收起小马 AI" : "打开小马 AI")}
        aria-expanded={expanded}
        aria-controls={dialog ? panelId : undefined}
        onClick={toggle}
        title={expanded ? "收起" : "小马 AI"}
        onKeyDown={event => {
          if (expanded && event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            minimize();
          }
        }}
        {...(personal ? {} : dragWidget)}
      >
        <Mascot />
      </button>}
    </aside>
  );
}
