import { useEffect, useState, type ReactNode } from "react";
import { CircleAlert, Info, X } from "lucide-react";
import "./site-toast.css";

type Props = {
  label: string;
  children: ReactNode;
  action?: ReactNode;
  urgent?: boolean;
  closeLabel?: string;
};

// Key by the incident, never by the route or a background session check.
export default function SiteToast({ label, children, action, urgent, closeLabel = "关闭提示" }: Props) {
  const [closed, setClosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (closed || hovered || focused) return;
    const timer = window.setTimeout(() => setClosed(true), urgent ? 8000 : 5000);
    return () => window.clearTimeout(timer);
  }, [closed, hovered, focused, urgent]);

  if (closed) return null;
  const Icon = urgent ? CircleAlert : Info;
  return <div className="site-toast" role={urgent ? "alert" : "status"} aria-label={label} data-selection-ignore="true"
    onPointerEnter={event => { if (event.pointerType === "mouse") setHovered(true); }}
    onPointerLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
    }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); setClosed(true); }
    }}>
    <Icon className="site-toast-icon" size={18} aria-hidden />
    <div className="site-toast-body">{children}</div>
    {action && <div className="site-toast-action">{action}</div>}
    <button className="site-toast-close" type="button" aria-label={closeLabel} onClick={() => setClosed(true)}>
      <X size={16} aria-hidden />
    </button>
  </div>;
}
