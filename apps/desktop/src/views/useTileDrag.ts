import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

const DRAG_THRESHOLD = 6;
const SCROLL_EDGE = 44;

type Preview = { source: string; target: string };

// 从拖动前的槽位计算预览，避免动画途中的卡片再次触发换位。
export function useTileDrag(
  enabled: boolean,
  onMove: (source: string, target: string) => void,
) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const floating = useRef<HTMLDivElement>(null);
  const cancel = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);

  useLayoutEffect(() => () => cancel.current?.(), [enabled, onMove]);

  function start(event: ReactPointerEvent<HTMLDivElement>, source: string) {
    if (event.button !== 0 || event.isPrimary === false || cancel.current) return;
    const tile = event.currentTarget;
    const grid = tile.closest<HTMLElement>(".app-grid");
    const origin = event.target as HTMLElement;
    suppressClick.current = !!origin.closest(".app-tile-grip");
    if (!enabled || !grid || origin.closest("[data-tile-menu-trigger]")) return;

    const { pointerId, clientX: startX, clientY: startY } = event;
    const cell = tile.closest<HTMLElement>(".app-tile-cell");
    if (!cell) return;
    const scroll = grid.closest<HTMLElement>(".workspace-main");
    let x = startX;
    let y = startY;
    let active = false;
    let frame = 0;
    let target = source;
    let offsetX = 0;
    let offsetY = 0;
    let slots: { id: string; left: number; top: number; width: number; height: number }[] = [];
    const listeners = new AbortController();
    const options = { signal: listeners.signal };

    function hitTest() {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !grid?.contains(hit)) return;
      const rect = grid.getBoundingClientRect();
      const px = x - rect.left;
      const py = y - rect.top;
      return slots.find(({ left, top, width, height }) =>
        px >= left && px < left + width && py >= top && py < top + height
      )?.id ?? target;
    }

    function updateTarget() {
      // 穿过卡片间隙时保留上一个空位，避免来回闪动。
      const next = hitTest();
      if (next && next !== target) {
        target = next;
        setPreview({ source, target });
      }
    }

    function autoScroll() {
      frame = 0;
      if (!scroll) return;
      const rect = scroll.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
      const delta = Math.max(0, y - rect.bottom + SCROLL_EDGE) - Math.max(0, rect.top + SCROLL_EDGE - y);
      if (!delta) return;
      const before = scroll.scrollTop;
      scroll.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 3);
      if (scroll.scrollTop !== before) {
        updateTarget();
        frame = requestAnimationFrame(autoScroll);
      }
    }

    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!active) {
        if (Math.hypot(x - startX, y - startY) <= DRAG_THRESHOLD) return;
        active = true;
        suppressClick.current = true;
        // 捕获到不会随预览移动的网格上，普通点击仍由卡片处理。
        grid.setPointerCapture?.(pointerId);
        const bounds = cell.getBoundingClientRect();
        offsetX = startX - bounds.left;
        offsetY = startY - bounds.top;
        if (floating.current) floating.current.style.width = `${bounds.width}px`;
        slots = Array.from(grid.querySelectorAll<HTMLElement>(".app-tile-cell"), (slot) => ({
          id: slot.querySelector<HTMLElement>("[data-app-id]")!.dataset.appId!,
          left: slot.offsetLeft,
          top: slot.offsetTop,
          width: slot.offsetWidth,
          height: slot.offsetHeight,
        }));
        setPreview({ source, target });
      }
      if (floating.current) {
        floating.current.style.transform = `translate3d(${x - offsetX}px, ${y - offsetY}px, 0)`;
      }
      updateTarget();
      if (!frame && scroll) frame = requestAnimationFrame(autoScroll);
    };

    function stop() {
      listeners.abort();
      cancel.current = null;
      if (frame) cancelAnimationFrame(frame);
      if (grid?.hasPointerCapture?.(pointerId)) grid.releasePointerCapture(pointerId);
      if (active) setPreview(null);
    }

    function abort(e: PointerEvent) {
      if (e.pointerId === pointerId) stop();
    }

    cancel.current = stop;
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", (e) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      const destination = active ? hitTest() : undefined;
      stop();
      if (destination && destination !== source) onMove(source, destination);
    }, options);
    window.addEventListener("pointercancel", abort, options);
    grid.addEventListener("lostpointercapture", (e) => {
      if (e.target === grid) abort(e);
    }, options);
    window.addEventListener("resize", stop, options);
    window.addEventListener("blur", stop, options);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") stop();
    }, options);
  }

  return { start, preview, floating, suppressClick };
}
