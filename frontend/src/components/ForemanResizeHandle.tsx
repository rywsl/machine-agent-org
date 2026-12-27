import { tr } from "../translations";
import { useLocale } from "../locale";
import { useLayoutEffect, useRef, useState } from "react";

const minWidth = 25;
const maxWidth = 50;
const defaultWidthPixels = 465;
export const foremanDefaultWidthCss = `clamp(${minWidth}vw, ${defaultWidthPixels}px, ${maxWidth}vw)`;
const clampWidth = (width: number) => Math.min(maxWidth, Math.max(minWidth, width));
export const foremanDefaultWidthPercent = (viewportWidth: number) =>
  clampWidth(defaultWidthPixels * 100 / Math.max(1, viewportWidth));

export function ForemanResizeHandle({ open }: { open: boolean }) {
  const locale = useLocale();
  // Keep the first render in a pixel-based CSS clamp. Once the user resizes,
  // preserve the existing percentage-based 25–50vw drag range.
  const [width, setWidth] = useState<number>();
  const currentWidth = width ?? (typeof window === "undefined" ? maxWidth : foremanDefaultWidthPercent(window.innerWidth));
  const drag = useRef({ x: 0, width: currentWidth });

  // Drawers portalled to document.body must share the same panel boundary.
  useLayoutEffect(() => {
    if (!open) return;
    document.body.style.setProperty("--foreman-width", width === undefined ? foremanDefaultWidthCss : `${width}vw`);
    return () => { document.body.style.removeProperty("--foreman-width"); };
  }, [open, width]);

  if (!open) return null;
  return (
    <div
      className="foreman-resize-handle"
      role="separator"
      tabIndex={0}
      aria-label={tr(locale, "调整厂长对话宽度")}
      aria-controls="global-foreman-panel"
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={Math.round(currentWidth)}
      aria-valuetext={tr(locale, "窗口宽度的 {0}%", Math.round(currentWidth))}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        drag.current = { x: event.clientX, width: currentWidth };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const delta = (drag.current.x - event.clientX) * 100 / window.innerWidth;
        setWidth(clampWidth(drag.current.width + delta));
      }}
      onKeyDown={(event) => {
        const next = { ArrowLeft: currentWidth + 1, ArrowRight: currentWidth - 1, Home: minWidth, End: maxWidth }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        setWidth(clampWidth(next));
      }}
    />
  );
}
