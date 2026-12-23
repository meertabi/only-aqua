/**
 * R50: full-screen illustration viewer of the reader (Apple Books style).
 *
 * Double-tap an illustration (or long-press it, Moon+ Reader style) → it grows from its place on the
 * page to fill the screen while the text fades away. Pinch / double-tap / mouse wheel zoom in and
 * out, one finger moves the zoomed picture. The ✕ button stays on screen the whole time, zoomed or
 * not; Back and Esc close too.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { X } from 'lucide-react';
import { useBackHandler } from '../../hooks/useBackHandler.ts';

export interface ZoomPicture {
  url: string;
  /** where the picture is on the page (screen coordinates) — the viewer grows out of it */
  from: { left: number; top: number; width: number; height: number } | null;
  alt: string;
}

const MAX_SCALE = 6;

function isDarkColor(color: string): boolean {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return false;
  const hex = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}

export default function ImageZoom({
  pic,
  bg,
  fg,
  dark,
  onClose,
}: {
  pic: ZoomPicture;
  bg: string;
  fg: string;
  dark?: boolean;
  onClose: () => void;
}) {
  const isDark = dark ?? isDarkColor(bg);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  // zoom state lives in a ref (60 fps gestures) and is painted straight onto the image
  const z = useRef({ s: 1, x: 0, y: 0 });
  const [zoomed, setZoomed] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const paint = useCallback(
    (animate = false) => {
      const img = imgRef.current;
      if (!img) return;
      const { s, x, y } = z.current;
      img.style.transition = animate ? 'transform 260ms cubic-bezier(.2,.8,.2,1)' : 'none';
      img.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${s})`;
      img.dataset.zoomScale = s.toFixed(2);
    },
    []
  );

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    z.current = { s: 1, x: 0, y: 0 };
    paint(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onCloseRef.current();
    }, 200);
  }, [paint]);

  useBackHandler('books-image-zoom', true, close);

  useEffect(() => {
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey, true);
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [close]);

  // fitted size of the picture on screen (scale 1)
  const pad = 16;
  const fit = (() => {
    if (!nat) return null;
    const maxW = view.w - pad * 2;
    const maxH = view.h - pad * 2;
    // big pictures shrink to fit the screen; small ones grow (up to 3× their own size) to fill it
    const k = Math.min(maxW / nat.w, maxH / nat.h, 3);
    return { w: nat.w * k, h: nat.h * k };
  })();



  // keep the zoomed picture from being dragged off screen
  const clamp = useCallback(() => {
    if (!fit) return;
    const st = z.current;
    st.s = Math.min(MAX_SCALE, Math.max(1, st.s));
    const maxX = Math.max(0, (fit.w * st.s - view.w) / 2);
    const maxY = Math.max(0, (fit.h * st.s - view.h) / 2);
    st.x = Math.min(maxX, Math.max(-maxX, st.x));
    st.y = Math.min(maxY, Math.max(-maxY, st.y));
    if (st.s === 1) {
      st.x = 0;
      st.y = 0;
    }
  }, [fit, view]);

  /** zoom to `ns` keeping the screen point (px, py) still */
  const zoomAt = useCallback(
    (ns: number, px: number, py: number, animate: boolean) => {
      const st = z.current;
      const cx = px - view.w / 2;
      const cy = py - view.h / 2;
      const k = ns / st.s;
      st.x = cx - (cx - st.x) * k;
      st.y = cy - (cy - st.y) * k;
      st.s = ns;
      clamp();
      paint(animate);
      setZoomed(z.current.s > 1.01);
    },
    [clamp, paint, view]
  );

  useLayoutEffect(() => {
    clamp();
    paint(false);
  }, [clamp, paint, fit?.w, fit?.h]);

  // ---------------------------------------------------------------- gestures
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ d: number; s: number; mx: number; my: number; x: number; y: number } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number }>({ t: 0, x: 0, y: 0 });
  const moved = useRef(false);

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('[data-zoom-close]')) return;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic/released pointers
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved.current = false;
    startGesture();
  };

  const startGesture = () => {
    const pts = Array.from(pointers.current.values());
    const st = z.current;
    if (pts.length >= 2) {
      const [a, b] = pts;
      gesture.current = { d: Math.hypot(a.x - b.x, a.y - b.y), s: st.s, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, x: st.x, y: st.y };
    } else if (pts.length === 1) {
      gesture.current = { d: 0, s: st.s, mx: pts[0].x, my: pts[0].y, x: st.x, y: st.y };
    } else gesture.current = null;
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    const pts = Array.from(pointers.current.values());
    const st = z.current;
    if (pts.length >= 2 && g.d > 0) {
      const [a, b] = pts;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const ns = Math.min(MAX_SCALE * 1.15, Math.max(0.7, (g.s * d) / g.d));
      // zoom around the first midpoint, then follow the fingers
      const cx = g.mx - view.w / 2;
      const cy = g.my - view.h / 2;
      const k = ns / g.s;
      st.s = ns;
      st.x = cx - (cx - g.x) * k + (mx - g.mx);
      st.y = cy - (cy - g.y) * k + (my - g.my);
      moved.current = true;
      paint(false);
    } else if (pts.length === 1) {
      const dx = pts[0].x - g.mx;
      const dy = pts[0].y - g.my;
      if (Math.abs(dx) + Math.abs(dy) > 6) moved.current = true;
      if (st.s > 1.01) {
        st.x = g.x + dx;
        st.y = g.y + dy;
        paint(false);
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const wasTap = !moved.current && pointers.current.size === 1;
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) {
      clamp();
      paint(true);
      setZoomed(z.current.s > 1.01);
      gesture.current = null;
      if (wasTap) {
        const now = Date.now();
        const lt = lastTap.current;
        if (now - lt.t < 320 && Math.abs(e.clientX - lt.x) < 30 && Math.abs(e.clientY - lt.y) < 30) {
          // double-tap: zoom in to 2.5× there, or back to the whole picture
          lastTap.current = { t: 0, x: 0, y: 0 };
          zoomAt(z.current.s > 1.01 ? 1 : 2.5, e.clientX, e.clientY, true);
        } else lastTap.current = { t: now, x: e.clientX, y: e.clientY };
      }
    } else startGesture();
  };

  const onWheel = (e: React.WheelEvent) => {
    const ns = Math.min(MAX_SCALE, Math.max(1, z.current.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025))));
    zoomAt(ns, e.clientX, e.clientY, false);
  };



  // grow out of the picture's place on the page (Apple Books)
  const fromStyle = (() => {
    if (!pic.from || !fit) return { opacity: 0, scale: 0.92, x: 0, y: 0 };
    const k = Math.max(0.05, Math.min(pic.from.width / fit.w, pic.from.height / fit.h));
    return {
      opacity: 1,
      scale: k,
      x: pic.from.left + pic.from.width / 2 - view.w / 2,
      y: pic.from.top + pic.from.height / 2 - view.h / 2,
    };
  })();

  return (
    <motion.div
      ref={boxRef}
      data-image-zoom="true"
      role="dialog"
      aria-label="Picture"
      className="fixed inset-0 overflow-hidden select-none"
      style={{ zIndex: 70, touchAction: 'none', background: 'transparent' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* the page fades away behind the picture */}
      <motion.div
        className="absolute inset-0"
        style={{ background: bg }}
        initial={{ opacity: 0 }}
        animate={{ opacity: closing ? 0 : 1 }}
        transition={{ duration: 0.22 }}
      />
      <div className="absolute inset-0 flex items-center justify-center">
        {fit ? (
          <motion.div
            initial={fromStyle}
            animate={closing ? fromStyle : { opacity: 1, scale: 1, x: 0, y: 0 }}
            transition={{ type: 'spring', stiffness: 420, damping: 38 }}
            style={{ width: fit.w, height: fit.h }}
          >
            <img
              ref={imgRef}
              src={pic.url}
              alt={pic.alt}
              draggable={false}
              data-zoom-img="true"
              data-zoom-scale="1"
              className="block w-full h-full"
              style={{ transformOrigin: '50% 50%', WebkitTouchCallout: 'none', userSelect: 'none' } as React.CSSProperties}
            />
          </motion.div>
        ) : (
          <img
            src={pic.url}
            alt=""
            className="hidden"
            onLoad={(e) => {
              const im = e.currentTarget;
              setNat({ w: im.naturalWidth || 300, h: im.naturalHeight || 300 });
            }}
            onError={() => setNat({ w: 300, h: 300 })}
          />
        )}
      </div>

      {/* ✕ stays clearly visible on screen all the time, zoomed or not, in every theme */}
      <button
        type="button"
        data-zoom-close="true"
        aria-label="Close picture"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          close();
        }}
        className="pb-press fixed rounded-full flex items-center justify-center cursor-pointer pointer-events-auto"
        style={{
          top: 'calc(env(safe-area-inset-top) + 12px)',
          right: 'calc(env(safe-area-inset-right) + 14px)',
          width: 44,
          height: 44,
          zIndex: 80,
          background: isDark ? 'rgba(24, 24, 28, 0.88)' : 'rgba(255, 255, 255, 0.92)',
          color: isDark ? '#ffffff' : '#0b1220',
          border: isDark ? '1px solid rgba(255, 255, 255, 0.32)' : '1px solid rgba(15, 23, 42, 0.22)',
          boxShadow: '0 6px 20px rgba(0, 0, 0, 0.28)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
        }}
      >
        <X className="w-[22px] h-[22px]" strokeWidth={2.5} />
      </button>
      {!zoomed && !closing && (
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 0.7 }}
          transition={{ delay: 0.6 }}
          className="absolute left-0 right-0 text-center text-[12px] pointer-events-none"
          style={{ bottom: 'calc(env(safe-area-inset-bottom) + 18px)', color: fg }}
        >
          Pinch or double-tap to zoom
        </motion.p>
      )}
    </motion.div>
  );
}
