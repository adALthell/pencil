// New original component for Pencil: one antique-gold line on ivory.
// - idle: flat serene line
// - listening / speaking: smooth rippling wave driven by live audio level
// - thinking: continuous looping infinity stroke
// - blocked: framed by a deep red ring (#8B1E24)
// Zero Marvel or other franchise assets.
import { useEffect, useRef } from 'react';
import type React from 'react';

export type PencilLineProps = {
  phase: 'idle' | 'listening' | 'thinking' | 'speaking';
  blocked?: boolean;
  levelRef?: React.MutableRefObject<number>;
  accent?: string;
};

const W = 320;
const H = 320;
const CX = W / 2;
const CY = H / 2;
const X0 = 46;
const X1 = 274;
const SAMPLES = 72;

function wavePath(t: number, amp: number, freq: number, speed: number): string {
  const pts: string[] = [];
  for (let i = 0; i <= SAMPLES; i++) {
    const u = i / SAMPLES;
    const x = X0 + (X1 - X0) * u;
    const env = Math.sin(Math.PI * u); // tapered smoothly to flat endpoints
    const y =
      CY +
      env *
        amp *
        (0.72 * Math.sin(u * Math.PI * freq - t * speed) +
          0.28 * Math.sin(u * Math.PI * (freq * 1.9) + t * (speed * 0.7)));
    pts.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return pts.join(' ');
}

// Single continuous figure-eight / infinity loop centered at (CX, CY).
const LOOP_PATH = (() => {
  const pts: string[] = [];
  const rx = 86;
  const ry = 40;
  const steps = 96;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const denom = 1 + Math.sin(a) * Math.sin(a);
    const x = CX + (rx * Math.cos(a)) / denom;
    const y = CY + (ry * Math.sin(a) * Math.cos(a)) / denom;
    pts.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return pts.join(' ') + ' Z';
})();

export function PencilLine({ phase, blocked = false, levelRef, accent = '#a67c2e' }: PencilLineProps) {
  const pathRef = useRef<SVGPathElement | null>(null);
  const loopTrailRef = useRef<SVGPathElement | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      if (pathRef.current) {
        pathRef.current.setAttribute('d', phaseRef.current === 'thinking' ? LOOP_PATH : `M ${X0} ${CY} L ${X1} ${CY}`);
      }
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = (now - start) / 1000;
      const p = phaseRef.current;
      const lvl = Math.max(0, Math.min(1, levelRef?.current ?? 0));
      const el = pathRef.current;
      const trail = loopTrailRef.current;
      if (el) {
        if (p === 'thinking') {
          el.setAttribute('d', LOOP_PATH);
          el.setAttribute('opacity', '0.32');
          if (trail) {
            trail.setAttribute('d', LOOP_PATH);
            trail.style.strokeDashoffset = String((-t * 170) % 620);
            trail.style.opacity = '1';
          }
        } else {
          if (trail) trail.style.opacity = '0';
          el.setAttribute('opacity', '1');
          if (p === 'idle') {
            el.setAttribute('d', `M ${X0} ${CY} L ${X1} ${CY}`);
          } else if (p === 'listening') {
            el.setAttribute('d', wavePath(t, 8 + lvl * 22, 4, 4.2));
          } else {
            el.setAttribute('d', wavePath(t, 16 + lvl * 34, 6, 7.2));
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [levelRef]);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className={`pencil-line pencil-line-${phase}${blocked ? ' pencil-line-blocked' : ''}`}
      role="img"
      aria-label={blocked ? 'Blocked' : phase === 'thinking' ? 'Thinking' : phase === 'listening' ? 'Listening' : phase === 'speaking' ? 'Speaking' : 'Idle'}
    >
      <defs>
        <radialGradient id="pencilIvoryGlow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#fffdf8" stopOpacity="0.95" />
          <stop offset="68%" stopColor="#f6efe0" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#efe4ce" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="pencilGoldStroke" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#8f6820" stopOpacity="0.55" />
          <stop offset="22%" stopColor={accent} />
          <stop offset="50%" stopColor="#cfa64c" />
          <stop offset="78%" stopColor={accent} />
          <stop offset="100%" stopColor="#8f6820" stopOpacity="0.55" />
        </linearGradient>
      </defs>

      {/* Soft ivory medallion backdrop */}
      <circle cx={CX} cy={CY} r="136" fill="url(#pencilIvoryGlow)" />

      {/* Subtle hairline antique-gold compass rim */}
      <circle
        cx={CX}
        cy={CY}
        r="128"
        fill="none"
        stroke={blocked ? '#8b1e24' : accent}
        strokeWidth={blocked ? 0.9 : 0.75}
        opacity={blocked ? 0.28 : 0.22}
      />

      {/* Deep red ring shown when the firewall blocks an action */}
      {blocked && (
        <>
          <circle
            cx={CX}
            cy={CY}
            r="138"
            fill="none"
            stroke="#8b1e24"
            strokeWidth="1.2"
            className="pencil-block-halo"
          />
          <circle
            cx={CX}
            cy={CY}
            r="128"
            fill="none"
            stroke="#8b1e24"
            strokeWidth="3.2"
            className="pencil-block-ring"
          />
        </>
      )}

      {/* One antique-gold line */}
      <path
        ref={pathRef}
        d={phase === 'thinking' ? LOOP_PATH : `M ${X0} ${CY} L ${X1} ${CY}`}
        fill="none"
        stroke="url(#pencilGoldStroke)"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Traveling highlight along the same loop while thinking */}
      <path
        ref={loopTrailRef}
        d={LOOP_PATH}
        fill="none"
        stroke={accent}
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeDasharray="130 490"
        style={{ opacity: phase === 'thinking' ? 1 : 0 }}
      />
    </svg>
  );
}
