import { Mic, MicOff, Square } from 'lucide-react';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import type { AudioMeter } from '../lib/audio';

export type CoreState = 'idle' | 'arming' | 'listening' | 'thinking' | 'tool' | 'speaking' | 'error' | 'disabled';

interface CoreProps {
  state: CoreState;
  docked: boolean;
  hold: boolean;
  label: string;
  sample: () => AudioMeter | undefined;
  onUnlock: () => void;
  onTap: () => void;
  onHold: () => void;
  onRelease: (cancel: boolean) => void;
  onCancelThreshold: () => void;
}

const center = 104;
const tau = Math.PI * 2;
const radians = (degrees: number) => degrees * Math.PI / 180;
const coordinates = (radius: number, angle: number) => [center + radius * Math.cos(angle), center + radius * Math.sin(angle)];
const tickAngles = Array.from({ length: 60 }, (_, i) => radians(-90 + 6 * i));
const bladeAngles = [-130, -10, 110];
const arc = (radius: number, start: number, end: number) =>
  `M ${coordinates(radius, radians(start)).join(' ')} A ${radius} ${radius} 0 0 1 ${coordinates(radius, radians(end)).join(' ')}`;
const animated = (state: CoreState) => ['listening', 'thinking', 'tool', 'speaking'].includes(state);

export function ApertureCore(props: CoreProps) {
  const { state, docked, hold, label } = props;
  const gradientId = useId();
  const canvas = useRef<HTMLCanvasElement>(null);
  const artwork = useRef<HTMLSpanElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const gesture = useRef<{ pointer: number; start: number; held: boolean; cancelled: boolean; timer?: number } | null>(null);
  const [arming, setArming] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const display = arming && state === 'idle' ? 'arming' : state;
  const live = animated(display);

  useEffect(() => () => window.clearTimeout(gesture.current?.timer), []);

  useEffect(() => {
    if (!live || !canvas.current) return;
    const deviceScale = window.devicePixelRatio || 1;
    const element = canvas.current;
    const art = artwork.current!;
    element.width = element.height = Math.round(220 * deviceScale);
    const ctx = element.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(element.width / 220, 0, 0, element.height / 220, 6 * deviceScale, 6 * deviceScale);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const blade = ctx.createLinearGradient(48, 48, 160, 160);
    ['#f8fcff', '#bae6fd', '#38bdf8', '#60a5fa'].forEach((colour, i) => blade.addColorStop([0, 0.38, 0.72, 1][i], colour));

    let frame = 0;
    let previous = 0;
    let rotation = 0;
    let radius = 56;
    let sweep = 80;
    let lastPeak = -Infinity;
    let previousRms = 0;
    let ripples: number[] = [];

    function draw(now: number) {
      if (document.hidden) return;
      const context = ctx!;
      const mode = latest.current.state;
      const sample = latest.current.sample();
      const rms = sample?.rms ?? 0;
      const quietMotion = reduced.matches;
      const audioScale = quietMotion ? 0.5 : 1;
      const elapsed = previous ? Math.min(50, now - previous) : 16;
      previous = now;
      const thinking = mode === 'thinking' || mode === 'tool';
      const speaking = mode === 'speaking';
      const listening = mode === 'listening';
      const period = thinking ? -2400 : listening ? 6000 : speaking ? 12000 : 24000;
      const progress = quietMotion ? 1 : 1 - Math.pow(0.01, elapsed / 320);
      const targetRadius = thinking ? 48 : listening ? 62 : speaking ? 58 : 56;
      radius += (targetRadius - radius) * progress;
      sweep += ((thinking ? 50 : speaking ? 80 + (rms - 0.5) * 16 * audioScale : 80) - sweep) * progress;
      rotation = (rotation + elapsed * tau / period) % tau;
      art.style.setProperty('--core-rms', String(rms * audioScale));

      context.clearRect(-6, -6, 220, 220);
      context.lineCap = 'round';
      context.lineWidth = 2;
      const comet = Math.floor((now / (mode === 'tool' ? 800 : 1200)) * 60) % 60;
      tickAngles.forEach((angle, i) => {
        const mirrored = Math.min(i, 59 - i);
        const amplitude = (sample?.spectrum[mirrored] ?? 0) * audioScale;
        const length = 6 + (listening ? 22 : speaking ? 16 : 0) * amplitude;
        const tail = (comet - i + 60) % 60;
        const alpha = thinking
          ? mode === 'tool' && i % 20 === 0 ? 1 : quietMotion ? 0.14 : 0.14 + 0.76 * Math.max(0, 1 - tail / 12)
          : 0.35 + 0.65 * amplitude;
        const start = coordinates(80, angle);
        const end = coordinates(80 + length, angle);
        context.beginPath();
        context.moveTo(start[0], start[1]);
        context.lineTo(end[0], end[1]);
        context.strokeStyle = `rgba(${Math.round(186 + 62 * amplitude)},${Math.round(230 + 22 * amplitude)},253,${alpha})`;
        context.stroke();
      });

      context.lineWidth = 4;
      context.strokeStyle = blade;
      context.shadowColor = 'rgba(125,211,252,0.60)';
      context.shadowBlur = 6 * deviceScale;
      for (const angle of bladeAngles) {
        const start = radians(angle) + (quietMotion ? 0 : rotation);
        context.beginPath();
        context.arc(center, center, radius, start, start + radians(sweep));
        context.stroke();
      }
      context.shadowBlur = 0;

      if (speaking && !quietMotion && rms > 0.35 && previousRms <= 0.35 && now - lastPeak >= 220) {
        lastPeak = now;
        ripples.push(now);
      }
      previousRms = rms;
      ripples = quietMotion ? [] : ripples.filter((peak) => now - peak < 650);
      for (const peak of ripples) {
        const progress = (now - peak) / 650;
        context.beginPath();
        context.arc(center, center, 34 + 66 * progress, 0, tau);
        context.lineWidth = 1.5;
        context.strokeStyle = `rgba(186,230,253,${0.6 * (1 - progress)})`;
        context.stroke();
      }
      frame = requestAnimationFrame(draw);
    }

    function visibility() {
      cancelAnimationFrame(frame);
      previous = 0;
      if (!document.hidden) frame = requestAnimationFrame(draw);
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      cancelAnimationFrame(frame);
      art.style.removeProperty('--core-rms');
    };
  }, [live]);

  function pointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (gesture.current || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    props.onUnlock();
    const current = { pointer: event.pointerId, start: event.clientX, held: false, cancelled: false, timer: undefined as number | undefined };
    gesture.current = current;
    if (state === 'idle' || state === 'error') {
      setArming(true);
      current.timer = window.setTimeout(() => {
        current.held = true;
        setArming(false);
        latest.current.onHold();
      }, 250);
    }
  }

  function finish(event: PointerEvent<HTMLButtonElement>, aborted = false) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    gesture.current = null;
    window.clearTimeout(current.timer);
    setArming(false);
    setCancelled(false);
    if (current.held) props.onRelease(aborted || current.cancelled);
    else if (!aborted) props.onTap();
  }

  const Glyph = state === 'speaking' ? Square : state === 'error' || state === 'disabled' ? MicOff : Mic;
  const accessibleName = state === 'listening' ? 'Send recording' : state === 'speaking' ? 'Interrupt speech' :
    state === 'thinking' || state === 'tool' ? 'Cancel request' : 'Talk to GXBrain';

  return (
    <div className="core-group" data-docked={docked || undefined}>
      <button className="core" type="button" data-state={display} data-hold={hold || undefined}
        data-cancelled={cancelled || undefined} aria-label={accessibleName} aria-pressed={state === 'listening'}
        disabled={state === 'disabled'}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={pointerDown}
        onPointerMove={(event) => {
          const current = gesture.current;
          if (!current?.held || current.pointer !== event.pointerId) return;
          const crossed = current.start - event.clientX > 72;
          if (crossed && !current.cancelled) props.onCancelThreshold();
          if (crossed !== current.cancelled) setCancelled(crossed);
          current.cancelled = crossed;
        }}
        onPointerUp={(event) => finish(event)}
        onPointerCancel={(event) => finish(event, true)}
        onLostPointerCapture={(event) => finish(event, true)}
        onClick={(event) => { if (event.detail === 0) { props.onUnlock(); props.onTap(); } }}>
        <span className="core-art" ref={artwork}>
          <span className="core-halo" />
          <span className="core-bezel" />
          <svg viewBox="0 0 208 208" className="core-static" aria-hidden="true" data-live={live || undefined}>
            <defs><linearGradient id={gradientId} x2="1" y2="1">
              <stop offset="0" stopColor="#f8fcff" /><stop offset=".38" stopColor="#bae6fd" />
              <stop offset=".72" stopColor="#38bdf8" /><stop offset="1" stopColor="#60a5fa" />
            </linearGradient></defs>
            <circle cx={center} cy={center} r="73" fill="none" stroke="rgba(186,230,253,.11)" strokeWidth="1" strokeDasharray="2 6" />
            <circle cx={center} cy={center} r="43" fill="none" stroke="rgba(248,252,255,.08)" strokeWidth="1" />
            <g className="core-cardinals" stroke="rgba(224,242,254,.42)" strokeWidth="1.5" strokeLinecap="round">
              {[0, 90, 180, 270].map((deg) => {
                const a = radians(deg - 90);
                const [x1, y1] = coordinates(77, a);
                const [x2, y2] = coordinates(89, a);
                return <line key={deg} {...{ x1, y1, x2, y2 }} />;
              })}
            </g>
            <g className="core-ticks" strokeWidth="2" strokeLinecap="round">
              {tickAngles.map((angle, index) => {
                const [x1, y1] = coordinates(80, angle);
                const [x2, y2] = coordinates(86, angle);
                return <line key={index} {...{ x1, y1, x2, y2 }} />;
              })}
            </g>
            <g className="core-blade-size"><g className="core-blades" fill="none" stroke={`url(#${gradientId})`} strokeWidth="4" strokeLinecap="round">
              {bladeAngles.map((start) => <path key={start} d={arc(56, start, start + 80)} />)}
            </g></g>
          </svg>
          <svg viewBox="0 0 208 208" className="core-specular" aria-hidden="true">
            <path d={arc(67, -150, -30)} fill="none" stroke="rgba(255,255,255,.12)" />
          </svg>
          <canvas className="core-canvas" ref={canvas} hidden={!live} aria-hidden="true" />
          <span className="core-lens"><Glyph size={state === 'speaking' ? 18 : 24} strokeWidth={2} fill={state === 'speaking' ? 'currentColor' : 'none'} /></span>
        </span>
      </button>
      <div className="core-label" aria-live="polite">
        {cancelled ? 'Release to cancel' : label}
        {state === 'error' && <button className="text-link" onClick={() => { props.onUnlock(); props.onTap(); }}>Retry</button>}
      </div>
    </div>
  );
}
