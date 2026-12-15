import { useEffect, useState, type CSSProperties, type FocusEvent, type PointerEvent } from "react";
import "./donut-preview.css";

type Slice<K extends string> = { key: K; offset: number; length: number };

// Read the stationary annulus, not the animated path. The slice stays raised
// even if the pointer was resting exactly on its inner edge.
export function sliceAt<K extends string>(
  slices: Slice<K>[], x: number, y: number, radius: number, width: number,
) {
  const distance = Math.hypot(x, y);
  if (distance < radius - width / 2 || distance > radius + width / 2 + 6) return null;
  const angle = (Math.atan2(x, -y) * 50 / Math.PI + 100) % 100;
  return slices.find(slice => angle >= slice.offset && angle < slice.offset + slice.length)?.key ?? null;
}

export function useDonutPreview<K extends string>(scope: string) {
  const enabled = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const [preview, setPreview] = useState<K | null>(null);
  useEffect(() => { setPreview(null); }, [scope]);
  useEffect(() => {
    if (preview === null) return;
    const clear = () => setPreview(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") clear(); };
    document.addEventListener("pointerdown", clear);
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", clear);
    return () => {
      document.removeEventListener("pointerdown", clear);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", clear);
    };
  }, [preview]);

  function ring(slices: Slice<K>[], size: number, radius: number, width: number) {
    if (!enabled) return {};
    function inspect(event: PointerEvent<HTMLDivElement>) {
      const box = event.currentTarget.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const x = ((event.clientX - box.left) / box.width - 0.5) * size;
      const y = ((event.clientY - box.top) / box.height - 0.5) * size;
      setPreview(sliceAt(slices, x, y, radius, width));
    }
    return {
      "data-donut": true,
      onPointerEnter: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "touch") inspect(event);
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "touch") inspect(event);
      },
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "touch") inspect(event);
      },
      onPointerLeave: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "touch") setPreview(null);
      },
      onPointerCancel: () => setPreview(null),
    };
  }

  function slice(key: K, offset: number, length: number) {
    if (!enabled || preview === null) return {};
    const angle = (offset + length / 2) * Math.PI / 50;
    const distance = length >= 100 ? 0 : 5;
    return {
      "data-raised": preview === key,
      style: preview === key ? {
        "--lift-x": distance * Math.sin(angle) + "px",
        "--lift-y": -distance * Math.cos(angle) + "px",
      } as CSSProperties : undefined,
    };
  }

  function legend(key: K) {
    if (!enabled) return {};
    return {
      "data-preview": preview === key,
      onPointerEnter: (event: PointerEvent) => {
        if (event.pointerType !== "touch") setPreview(key);
      },
      onPointerLeave: () => setPreview(null),
      onFocus: (event: FocusEvent) => {
        if (event.target.matches(":focus-visible")) setPreview(key);
      },
      onBlur: () => setPreview(null),
      onClickCapture: () => setPreview(null),
    };
  }
  return { preview, ring, slice, legend };
}
