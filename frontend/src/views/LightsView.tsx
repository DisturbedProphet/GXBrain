import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, PointerEvent } from 'react';
import { Bluetooth, BookOpen, CheckCircle2, Film, Lightbulb, Moon, Palette, Plus, Power, RefreshCw, Snowflake, Sparkles, Sun } from 'lucide-react';
import { fetchLights, sendLightAction } from '../lib/api';
import { DEFAULT_LIGHT_SCENES, DEFAULT_LIGHT_STATE, lightTransport } from '../lib/keepsmile';
import { useVault, vault } from '../lib/vault';
import type { LightsSnapshot, LightState } from '../lib/types';
import '../styles/views.css';

export interface LightsViewProps {
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onLightStateChange?: (state: LightState) => void;
  phoneLights: boolean;
  lightState?: LightState;
  onOpenVault: () => void;
}

const palette = [
  { name: 'Warm white', hex: '#ffd6a5' }, { name: 'Cool white', hex: '#f8fcff' },
  { name: 'Ice', hex: '#bae6fd' }, { name: 'Sky', hex: '#38bdf8' },
  { name: 'Blue', hex: '#3b82f6' }, { name: 'Violet', hex: '#8b5cf6' },
  { name: 'Magenta', hex: '#e879f9' }, { name: 'Rose', hex: '#fb7185' },
  { name: 'Red', hex: '#ef4444' }, { name: 'Amber', hex: '#f59e0b' },
  { name: 'Green', hex: '#22c55e' },
];
const effects = ['solid', 'fade', 'pulse', 'rainbow', 'strobe', 'flow'];
const sceneIcons: Record<string, typeof Sparkles> = {
  focus: BookOpen, relax: Sparkles, movie: Film, night: Moon, ice: Snowflake,
};
const label = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
function tick() {
  if (Reflect.has(HTMLInputElement.prototype, 'switch')) document.getElementById('app-haptic')?.click();
}

function wheelPosition([red, green, blue]: LightState['rgb']) {
  const high = Math.max(red, green, blue);
  const range = high - Math.min(red, green, blue);
  if (!range) return { left: '50%', top: '50%' };
  const sector = high === red ? (green - blue) / range
    : high === green ? 2 + (blue - red) / range : 4 + (red - green) / range;
  const angle = sector * Math.PI / 3;
  const radius = 42 * range / high;
  return { left: `${50 + radius * Math.sin(angle)}%`, top: `${50 - radius * Math.cos(angle)}%` };
}
type Action = Parameters<typeof sendLightAction>[0];
type SliderAction = { action: 'brightness'; brightness: number } | { action: 'colour'; colour: string };

export function LightsView({ onToast, onLightStateChange, phoneLights, lightState, onOpenVault }: LightsViewProps) {
  const { phase: vaultPhase } = useVault();
  const [transport, setTransport] = useState(() => lightTransport.getTransportInfo());
  const [pairing, setPairing] = useState(false);
  const [showAllDevices, setShowAllDevices] = useState(false);
  const clientScenes = { ...DEFAULT_LIGHT_SCENES, ...(vaultPhase === 'unlocked' ? vault.getScenes() : {}) };
  const [snapshot, setSnapshot] = useState<LightsSnapshot>();
  const [state, setState] = useState<LightState>();
  const [connection, setConnection] = useState<'loading' | 'ready' | 'connected' | 'error'>('loading');
  const [picker, setPicker] = useState<'swatches' | 'wheel'>('swatches');
  const [preview, setPreview] = useState<string>();
  const [strobePrompt, setStrobePrompt] = useState<string>();
  const [sceneName, setSceneName] = useState('');
  const [showSave, setShowSave] = useState(false);
  const [saving, setSaving] = useState(false);
  const confirmed = useRef<LightState | undefined>(undefined);
  const current = useRef<LightState | undefined>(undefined);
  const callbacks = useRef({ onToast, onLightStateChange });
  callbacks.current = { onToast, onLightStateChange };
  const queue = useRef(Promise.resolve());
  const queued = useRef(0);
  const revision = useRef(0);
  const mounted = useRef(false);
  const loadRequest = useRef(0);
  const pending = useRef<{ action: SliderAction; revision: number; patch: Partial<LightState> } | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drag = useRef<{ x: number; level: number; moved: boolean } | undefined>(undefined);
  const acceptedStrobe = useRef(false);

  function publish(next: LightState) {
    current.current = next;
    if (mounted.current) {
      setState(next);
      callbacks.current.onLightStateChange?.(next);
    }
  }

  async function load() {
    const request = ++loadRequest.current;
    const at = revision.current;
    setConnection('loading');
    if (phoneLights) {
      const next = lightState ?? DEFAULT_LIGHT_STATE;
      setSnapshot({ state: next, scenes: DEFAULT_LIGHT_SCENES, modes: effects, colours: palette });
      confirmed.current = next;
      current.current = next;
      setState(next);
      setConnection('ready');
      return;
    }
    try {
      const result = await fetchLights();
      if (!mounted.current || request !== loadRequest.current) return;
      setSnapshot(result);
      if (at === revision.current) {
        confirmed.current = result.state;
        publish(result.state);
        setConnection('ready');
      }
    } catch {
      if (mounted.current && request === loadRequest.current && at === revision.current) setConnection('error');
    }
  }

  function enqueue(action: Action, at: number, patch?: Partial<LightState>) {
    queued.current++;
    const work = queue.current.then(async () => {
      try {
        let next: LightState;
        if (phoneLights) {
          const previous = confirmed.current ?? DEFAULT_LIGHT_STATE;
          next = { ...previous, ...patch };
          if (action.action === 'save_scene') {
            await vault.saveScene(action.scene!, previous);
            return previous;
          }
          await lightTransport.sendState(previous, next);
          if (mounted.current) {
            callbacks.current.onLightStateChange?.(next);
            setTransport(lightTransport.getTransportInfo());
          }
        } else {
          const result = await sendLightAction(action);
          if (!result.ok) throw new Error(result.message);
          next = result.state;
        }
        confirmed.current = next;
        if (at === revision.current) {
          current.current = next;
          if (mounted.current) setState(next);
          if (!phoneLights && mounted.current) callbacks.current.onLightStateChange?.(next);
        }
        if (mounted.current && action.action !== 'save_scene') setConnection('connected');
        return next;
      } catch (error) {
        if (action.action !== 'save_scene') {
          if (at === revision.current && confirmed.current) {
            current.current = confirmed.current;
            if (mounted.current) setState(confirmed.current);
          }
          if (mounted.current) {
            setConnection('error');
            callbacks.current.onToast(phoneLights && error instanceof Error ? error.message : "Couldn't reach the light strip", 'error');
          }
        }
        throw error;
      } finally {
        queued.current--;
      }
    });
    queue.current = work.then(() => {}, () => {});
    return work;
  }

  function flushSlider(waitForIdle = false) {
    clearTimeout(timer.current);
    timer.current = undefined;
    const update = pending.current;
    if (waitForIdle && update && queued.current) {
      timer.current = setTimeout(() => flushSlider(true), 80);
      return;
    }
    pending.current = undefined;
    if (update) void enqueue(update.action, update.revision, update.patch).catch(() => {});
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    const refresh = () => { void load(); };
    if (!phoneLights) window.addEventListener('gxbrain:lights-refresh', refresh);
    return () => {
      mounted.current = false;
      loadRequest.current++;
      flushSlider();
      window.removeEventListener('gxbrain:lights-refresh', refresh);
    };
  }, [phoneLights]);

  useEffect(() => {
    if (!phoneLights || !lightState) return;
    confirmed.current = lightState;
    if (!queued.current && !pending.current) {
      current.current = lightState;
      setState(lightState);
    }
  }, [phoneLights, lightState]);

  useEffect(() => {
    if (vaultPhase !== 'locked') return;
    setSceneName('');
    setShowSave(false);
  }, [vaultPhase]);

  async function pairStrip() {
    if (pairing) return;
    setPairing(true);
    try {
      setTransport(await lightTransport.pairDevice(showAllDevices));
      setShowAllDevices(false);
      setConnection('ready');
      onToast('Strip paired');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError' && !showAllDevices) {
        setShowAllDevices(true);
        onToast('Try Browse Devices if your strip was missing.');
      } else if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
        onToast(error instanceof Error ? error.message : 'Couldn’t pair the strip.', 'error');
      }
    } finally {
      setPairing(false);
    }
  }

  function apply(action: Action, patch: Partial<LightState>) {
    if (!current.current) return;
    tick();
    flushSlider();
    const at = ++revision.current;
    const next = { ...current.current, ...patch };
    if (phoneLights) {
      current.current = next;
      setState(next);
    } else publish(next);
    void enqueue(action, at, patch).catch(() => {});
  }

  function adjust(action: SliderAction, patch: Partial<LightState>, defer: boolean) {
    if (!current.current) return;
    if (pending.current && pending.current.action.action !== action.action) flushSlider();
    const change = { ...patch, on: true, mode: 'solid', active_scene: null };
    pending.current = { action, revision: ++revision.current, patch: change };
    const next = { ...current.current, ...change };
    if (phoneLights) {
      current.current = next;
      setState(next);
    } else publish(next);
    if (!defer) flushSlider();
    else timer.current ??= setTimeout(() => flushSlider(true), 80);
  }

  function brightness(value: number, defer = true) {
    const level = Math.min(100, Math.max(1, Math.round(value)));
    adjust({ action: 'brightness', brightness: level }, { brightness: level }, defer);
  }

  function colour(hex: string, defer = false) {
    const rgb: LightState['rgb'] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as LightState['rgb'];
    adjust({ action: 'colour', colour: hex }, { hex, rgb }, defer);
  }

  function endDrag(event: PointerEvent<HTMLInputElement>) {
    const start = drag.current;
    if (!start) return;
    drag.current = undefined;
    if (event.type !== 'pointercancel') {
      const rect = event.currentTarget.getBoundingClientRect();
      const value = start.moved
        ? start.level + (event.clientX - start.x) / rect.width * 99
        : 1 + (event.clientX - rect.left) / rect.width * 99;
      brightness(value, false);
    } else {
      flushSlider();
    }
  }

  function allowStrobe(target: string) {
    if (acceptedStrobe.current) return true;
    if (strobePrompt === target) {
      acceptedStrobe.current = true;
      setStrobePrompt(undefined);
      return true;
    }
    setStrobePrompt(target);
    return false;
  }

  async function saveScene(event: FormEvent) {
    event.preventDefault();
    const name = sceneName.trim().toLowerCase();
    if (!name || !current.current || saving) return;
    if (phoneLights && !vault.isUnlocked) {
      onOpenVault();
      return;
    }
    flushSlider();
    setSaving(true);
    try {
      const saved = await enqueue({ action: 'save_scene', scene: name }, revision.current);
      if (!mounted.current) return;
      if (!phoneLights) setSnapshot(existing => existing && ({ ...existing, scenes: { ...existing.scenes, [name]: saved } }));
      setSceneName('');
      setShowSave(false);
      onToast('Scene saved');
    } catch (error) {
      if (mounted.current) onToast(error instanceof Error ? error.message : "Couldn't save the scene", 'error');
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  if (!state || !snapshot) {
    return (
      <div className="gxv gxv-empty" role="status">
        <span className="gxv-empty-icon"><Lightbulb /></span>
        <h2>{connection === 'error' ? 'Lights unavailable' : 'Loading lights…'}</h2>
        {connection === 'error' && <button className="gxv-button" onClick={load}><RefreshCw /> Retry</button>}
      </div>
    );
  }

  const hexRgb = (hex: string): [number, number, number] => {
    const clean = hex.replace('#', '');
    return [parseInt(clean.slice(0, 2), 16) || 0, parseInt(clean.slice(2, 4), 16) || 0, parseInt(clean.slice(4, 6), 16) || 0];
  };
  const closeColour = (a: string, b: string) => {
    const [r1, g1, b1] = hexRgb(a);
    const [r2, g2, b2] = hexRgb(b);
    return Math.hypot(r1 - r2, g1 - g2, b1 - b2) < 95;
  };
  const namedSwatches = snapshot.colours.filter(colour => !palette.some(swatch =>
    swatch.hex.toLowerCase() === colour.hex.toLowerCase() || closeColour(swatch.hex, colour.hex)
  ));
  function swatchButton(swatch: { name: string; hex: string }, name = label(swatch.name)) {
    return <button key={swatch.hex} className="gxv-swatch" title={name} aria-label={name}
      aria-pressed={state?.hex.toLowerCase() === swatch.hex.toLowerCase()}
      style={{ '--swatch': swatch.hex } as CSSProperties } onClick={() => { tick(); colour(swatch.hex); }} />;
  }
  const colourName = snapshot.colours.find(colour => colour.hex.toLowerCase() === state.hex.toLowerCase())?.name
    ?? palette.find(colour => colour.hex === state.hex.toLowerCase())?.name
    ?? state.hex.toUpperCase();

  return (
    <div className="gxv gxv-lights">
      <section className="gxv-card gxv-hero gxv-light-hero" data-on={state.on}
        style={{ '--light-rgb': state.rgb.join(' ') } as CSSProperties}>
        <div>
          <div className="gxv-light-head">
            <span className="gxv-light-orb" data-on={state.on} style={{ '--swatch': state.hex } as CSSProperties} aria-hidden="true" />
            <h2>KeepSmile Strip</h2>
          </div>
          <p>{state.on ? `${label(colourName)} · ${state.brightness}% · ${label(state.mode)}` : 'Standby · tap power to wake'}</p>
          {state.on && <p className="gxv-caption gxv-mono">{state.hex.toUpperCase()}</p>}
          {phoneLights ? <p className="gxv-caption gxv-inline gxv-bluetooth" role="status">
            <Bluetooth size={15} aria-hidden="true" /> {transport.label}
            {transport.mode === 'web-ble' && transport.paired && ' · Paired'}
          </p> : connection === 'error'
            ? <button className="gxv-light-retry" onClick={load}><span className="gxv-dot" data-tone="error" /> Not found · Retry</button>
            : <p className="gxv-caption gxv-inline" role="status"><span className="gxv-dot" data-tone={connection === 'connected' ? 'ok' : 'neutral'} />
              {connection === 'loading' ? 'Checking Bluetooth…' : connection === 'connected' ? 'Bluetooth connected' : 'Bluetooth ready'}
            </p>}
        </div>
        <button className="gxv-power" aria-label="Light power" aria-pressed={state.on}
          onClick={() => apply({ action: state.on ? 'off' : 'on' }, { on: !state.on })}>
          <Power size={26} />
        </button>
      </section>

      {phoneLights && transport.mode === 'web-ble' && <div className="gxv-inline gxv-pair-strip">
        <button className="gxv-button" onClick={() => void pairStrip()} disabled={pairing}><Bluetooth size={18} />
          {pairing ? 'Opening Bluetooth…' : showAllDevices ? 'Browse Devices' : transport.paired ? 'Change Strip' : 'Connect Strip'}
        </button>
      </div>}

      <label className="gxv-fat-slider" data-off={!state.on} style={{ '--level': `${state.brightness}%` } as CSSProperties}>
        <span className="gxv-fat-fill" />
        <Sun className="gxv-fat-icon" data-filled={state.brightness >= 10} size={20} />
        <span className="gxv-fat-value" data-filled={state.brightness >= 92}>{state.brightness}%</span>
        <input type="range" aria-label="Brightness" aria-valuetext={`${state.brightness}%`} min={1} max={100}
          value={state.brightness}
          onChange={event => brightness(Number(event.target.value))}
          onBlur={() => flushSlider()}
          onKeyUp={() => flushSlider()}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX, level: state.brightness, moved: false };
          }}
          onPointerMove={event => {
            const start = drag.current;
            if (!start) return;
            const delta = event.clientX - start.x;
            if (Math.abs(delta) < 3 && !start.moved) return;
            start.moved = true;
            brightness(start.level + delta / event.currentTarget.clientWidth * 99);
          }}
          onPointerUp={endDrag} onPointerCancel={endDrag} />
      </label>

      <section>
        <div className="gxv-section-head">
          <h2>Colour</h2>
          <div className="gxv-segments" style={{ '--segments': 2, '--segment-index': picker === 'swatches' ? 0 : 1 } as CSSProperties} role="group" aria-label="Colour picker">
            <button aria-pressed={picker === 'swatches'} onClick={() => { tick(); setPicker('swatches'); }}>Swatches</button>
            <button aria-pressed={picker === 'wheel'} onClick={() => { tick(); setPicker('wheel'); }}>Wheel</button>
          </div>
        </div>
        {picker === 'swatches' ? <div className="gxv-swatches">
          {palette.map(swatch => swatchButton(swatch))}
          {namedSwatches.map(swatch => swatchButton(swatch, label(swatch.name)))}
          <button className="gxv-swatch gxv-add-swatch" aria-label="Choose a custom colour" onClick={() => setPicker('wheel')}><Plus /></button>
        </div> : <div className="gxv-wheel-wrap">
          <label className="gxv-wheel" style={{ '--swatch': state.hex } as CSSProperties}>
            <span className="gxv-wheel-thumb" style={wheelPosition(state.rgb)} />
            <input type="color" aria-label="Custom light colour" value={state.hex}
              onInput={event => colour(event.currentTarget.value, true)} onChange={() => flushSlider()} onBlur={() => flushSlider()} />
          </label>
          <button className="gxv-button gxv-mono" aria-label={`Copy ${state.hex.toUpperCase()}`} onClick={async () => {
            try {
              await navigator.clipboard.writeText(state.hex.toUpperCase());
              onToast('Colour copied');
            } catch {
              onToast("Couldn't copy the colour", 'error');
            }
          }}>{state.hex.toUpperCase()}</button>
        </div>}
      </section>

      <section>
        <h2>Effect</h2>
        <div className="gxv-effects">
          {effects.map(mode => (
            <button key={mode} className="gxv-effect" aria-pressed={state.mode === mode} data-preview={preview === mode}
              disabled={!snapshot.modes.includes(mode)}
              onAnimationEnd={() => setPreview(value => value === mode ? undefined : value)}
              onClick={() => {
                if (mode === 'strobe' && !allowStrobe('effect:strobe')) return;
                setStrobePrompt(undefined);
                setPreview(mode);
                apply({ action: 'mode', mode }, { on: true, mode, active_scene: null });
              }}>
              <span className="gxv-effect-preview" data-mode={mode} aria-hidden="true"><i /><i /><i /></span>
              {label(mode)}{mode === 'strobe' && <span className="gxv-strobe-badge">Flashes</span>}
            </button>
          ))}
        </div>
        {strobePrompt === 'effect:strobe' && <p className="gxv-warning" role="status">Strobe flashes rapidly. Tap Strobe again to enable it.</p>}
      </section>

      <section>
        <h2>Scenes</h2>
        <div className="gxv-scenes">
          {Object.entries(phoneLights ? clientScenes : snapshot.scenes).map(([name, scene]) => {
            const SceneIcon = sceneIcons[name.toLowerCase()] ?? Palette;
            return (
              <button key={name} className="gxv-scene" style={{ '--scene-rgb': scene.rgb.join(' ') } as CSSProperties}
                aria-pressed={state.active_scene === name}
                onClick={() => {
                  if (scene.mode === 'strobe' && !allowStrobe(`scene:${name}`)) return;
                  setStrobePrompt(undefined);
                  apply({ action: 'scene', scene: name }, { ...scene, on: true, active_scene: name });
                }}>
                {state.active_scene === name && <CheckCircle2 className="gxv-scene-check" size={18} />}
                <span className="gxv-scene-badge" aria-hidden="true"><SceneIcon size={15} /></span>
                <strong>{label(name)}</strong>
                <small>{scene.brightness}% · {label(scene.mode)}</small>
              </button>
            );
          })}
          <button className="gxv-scene gxv-save-scene" aria-expanded={showSave} onClick={() => {
            if (phoneLights && !vault.isUnlocked) onOpenVault();
            else setShowSave(value => !value);
          }}>
            <Plus size={20} /> Save current
          </button>
        </div>
        {strobePrompt?.startsWith('scene:') && <p className="gxv-warning" role="status">This scene flashes rapidly. Tap it again to enable it.</p>}
        {showSave && <form className="gxv-card gxv-form" onSubmit={saveScene}>
          <label htmlFor="gxv-scene-name">Save current look</label>
          <div className="gxv-input-row">
            <input id="gxv-scene-name" value={sceneName} onChange={event => setSceneName(event.target.value)} placeholder="Scene name" maxLength={64} />
            <button className="gxv-button gxv-primary" disabled={saving || !sceneName.trim()}>Save</button>
          </div>
        </form>}
      </section>
    </div>
  );
}
