import { useState, type ReactNode } from "react";

/** Native keyboard and disclosure semantics, without building hidden read-only rows. */
export function DeferredDetails({ title, className, children }: {
  title: ReactNode;
  className?: string;
  children: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className={className}>{title}</summary>
    {open && children()}
  </details>;
}
