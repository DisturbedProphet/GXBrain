# GXBrain: UI Design Spec (iPhone 11 PWA)

**Target:** iPhone 11, `414 × 896` CSS px, iOS 26/27, installed to the Home Screen (standalone). Dark only.
**Concept: "Glacier Aperture".** A graphite instrument with one light source. Everything is matte dark grey. Light (ice-white to sky-blue) shows up only where the assistant is alive, where something is selected, or where you can act.

---

## 0. Principles and how this differs from RoomBrain

| | RoomBrain (do NOT reuse) | GXBrain |
|---|---|---|
| Metaphor | Hardware chassis with machined seams and screws | Native iOS instrument: flat graphite with light coming from inside |
| Surfaces | Grain texture, bevels, 3D keys that press down | No grain or bevels. Flat solid layers plus a 1px specular top edge |
| Accent | Signal orange `#ff4f12` | Ice-to-sky glow `#f8fcff → #bae6fd → #38bdf8 / #60a5fa` |
| Type | Geist, Doto dot-matrix, uppercase mono captions | SF Pro (system). Sentence case. Mono only for data (IDs, hex, JSON) |
| Icons | 7×7 dot bitmaps | Lucide outline, 1.75 stroke, round caps (inline SVG sprite) |
| Voice visual | Canvas waveform orb with LED dots | **Aperture Core**: radial tick ring, three rotating light blades, glass lens |
| Layout | Desktop multi-panel | Single column, 4-tab floating dock, bottom sheets |

Rules:
1. **One light source.** Glow is reserved for the Core, the active selection and primary actions. Never put glow on body text or on static decoration.
2. **Opaque top, floating bottom.** The header is solid `--canvas`. Only the bottom dock may use translucency.
3. **Thumb zone first.** Primary actions sit in the bottom 45% of the screen. Destructive actions are never at the bottom edge.
4. **Every tap gets an answer within 100 ms**, through a visual press state, plus a haptic where supported.

---

## 1. Design tokens

Put this in `tokens.css` and load it first. Every value in the rest of this doc refers to these tokens.

```css
:root {
  color-scheme: dark;

  /* ---- Surfaces: graphite / obsidian-slate. Neutral, very slightly cool, never navy ---- */
  --canvas:        #111315;  /* app background, header, status bar, manifest colors */
  --surface-sunk:  #0b0c0e;  /* wells, slider tracks, code blocks */
  --surface-1:     #181b1e;  /* cards, sheets */
  --surface-2:     #202427;  /* raised: inputs, chips, icon buttons, list rows on cards */
  --surface-3:     #2a2f33;  /* pressed / active fill, switch-off track */
  --surface-dock:  rgba(26, 29, 32, 0.88); /* floating dock (+ backdrop blur) */
  --scrim:         rgba(5, 6, 7, 0.62);    /* behind sheets/dialogs */

  /* ---- Borders & specular ---- */
  --line-1:   rgba(255, 255, 255, 0.06);  /* hairline dividers */
  --line-2:   rgba(255, 255, 255, 0.09);  /* card / input borders */
  --line-3:   rgba(255, 255, 255, 0.14);  /* focused-neutral, dock border */
  --line-ice: rgba(186, 230, 253, 0.42);  /* selected / focused */
  --specular: inset 0 1px 0 rgba(255, 255, 255, 0.06);  /* top-edge highlight on every raised surface */
  --specular-strong: inset 0 1px 0 rgba(255, 255, 255, 0.10);

  /* ---- Text (crisp white hierarchy) ---- */
  --text-1: #f8fbfd;  /* primary: titles, body */
  --text-2: #b6bec6;  /* secondary: meta, descriptions */
  --text-3: #7f8890;  /* tertiary: timestamps, placeholders (4.6:1 on surface-1) */
  --text-4: #50575e;  /* disabled */
  --on-ice: #0a1219;  /* text/icons placed on ice gradients */

  /* ---- Ice ramp (the only accent family) ---- */
  --ice-50:  #f8fcff;
  --ice-100: #e0f2fe;
  --ice-200: #bae6fd;
  --ice-300: #7dd3fc;
  --ice-400: #38bdf8;
  --ice-500: #60a5fa;   /* electric sky-blue (cool end) */
  --ice-600: #2f8fd8;   /* pressed primary */

  /* ---- Gradients ---- */
  --grad-ice:      linear-gradient(180deg, #f8fcff 0%, #bae6fd 52%, #7dd3fc 100%);       /* primary buttons */
  --grad-ice-deep: linear-gradient(135deg, #f8fcff 0%, #bae6fd 38%, #38bdf8 72%, #60a5fa 100%); /* active fills, sliders */
  --grad-ice-text: linear-gradient(180deg, #ffffff 0%, #bae6fd 100%);  /* glow headings (background-clip:text) */
  --grad-lens:     radial-gradient(circle at 50% 36%, #f8fcff 0%, #e0f2fe 18%, #bae6fd 42%, #38bdf8 82%, #2f8fd8 100%);
  --grad-halo:     radial-gradient(circle, rgba(56,189,248,0.30) 0%, rgba(96,165,250,0.10) 45%, rgba(96,165,250,0) 70%);
  --grad-card-sheen: linear-gradient(180deg, rgba(255,255,255,0.035) 0%, rgba(255,255,255,0) 40%);  /* optional top sheen on hero cards */

  /* ---- Glows & elevation ---- */
  --glow-xs: 0 0 8px rgba(125, 211, 252, 0.45);
  --glow-sm: 0 0 14px rgba(125, 211, 252, 0.35), 0 0 2px rgba(186, 230, 253, 0.6);
  --glow-md: 0 0 28px rgba(56, 189, 248, 0.32), 0 0 6px rgba(186, 230, 253, 0.45);
  --glow-lg: 0 0 56px 6px rgba(56, 189, 248, 0.26), 0 0 120px 24px rgba(96, 165, 250, 0.12);
  --shadow-card:  0 1px 2px rgba(0,0,0,0.35), 0 8px 24px -12px rgba(0,0,0,0.55);
  --shadow-float: 0 10px 30px rgba(0,0,0,0.55), 0 2px 6px rgba(0,0,0,0.35);  /* dock, sheets, toasts */

  /* ---- Status (only for system/urgency semantics) ---- */
  --ok:     #7dd3fc;  /* "online" uses ice, so health reads on-brand */
  --warn:   #fbbf24;
  --danger: #fb7185;
  --warn-bg:   rgba(251, 191, 36, 0.12);
  --danger-bg: rgba(251, 113, 133, 0.12);

  /* ---- Radii ---- */
  --r-xs: 8px;  --r-sm: 12px;  --r-md: 16px;  --r-lg: 20px;  --r-xl: 28px;  --r-pill: 999px;

  /* ---- Spacing (4pt grid) ---- */
  --s-1: 4px; --s-2: 8px; --s-3: 12px; --s-4: 16px; --s-5: 20px; --s-6: 24px; --s-8: 32px; --s-10: 40px;
  --gutter: 16px;

  /* ---- Typography: native SF, no web fonts ---- */
  --font: -apple-system, "SF Pro Text", "SF Pro Display", system-ui, "Inter", "Segoe UI", sans-serif;
  --font-round: ui-rounded, "SF Pro Rounded", -apple-system, system-ui, sans-serif; /* numerals in hero stats only */
  --mono: ui-monospace, "SF Mono", Menlo, monospace;

  /* type scale: size / line-height / weight / tracking */
  --t-display:  700 34px/40px var(--font);  /* tracking -0.022em */
  --t-title:    650 22px/28px var(--font);  /* -0.017em */
  --t-headline: 600 17px/22px var(--font);  /* -0.01em  */
  --t-body:     400 16px/24px var(--font);  /* chat & paragraphs */
  --t-callout:  500 15px/20px var(--font);  /* rows, buttons */
  --t-subhead:  400 14px/19px var(--font);
  --t-footnote: 400 13px/18px var(--font);
  --t-caption:  500 12px/16px var(--font);  /* +0.01em */
  --t-micro:    600 11px/13px var(--font);  /* dock labels, badges, +0.02em */

  /* ---- Motion ---- */
  --ease-out:    cubic-bezier(0.22, 1, 0.36, 1);
  --ease-inout:  cubic-bezier(0.65, 0, 0.35, 1);
  --ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);  /* small overshoot, for selection pops only */
  --d-fast: 120ms; --d-base: 200ms; --d-slow: 320ms; --d-hero: 480ms;

  /* ---- Layout constants ---- */
  --safe-top:    env(safe-area-inset-top, 0px);
  --safe-bottom: env(safe-area-inset-bottom, 0px);
  --header-h: 52px;
  --dock-h: 64px;
  --dock-bottom: max(12px, calc(var(--safe-bottom) - 12px));       /* = 22px on iPhone 11 */
  --dock-clear: calc(var(--dock-h) + var(--dock-bottom) + 16px);    /* scroll bottom padding = 102px */
  --tap: 44px;

  /* ---- z-index scale ---- */
  --z-content: 1; --z-deck: 10; --z-header: 20; --z-dock: 30; --z-toast: 40; --z-sheet: 50; --z-dialog: 60;
}

@media (prefers-reduced-motion: reduce) {
  :root { --d-fast: 0ms; --d-base: 0ms; --d-slow: 0ms; --d-hero: 0ms; }
}
```

**Usage rules**
- Raised surface = `background: var(--surface-N); border: 1px solid var(--line-2); box-shadow: var(--specular);`. Cards add `var(--shadow-card)`.
- Glow is always `box-shadow` or `filter: drop-shadow()` in ice colors. Never use a glow larger than `--glow-md` outside the Core and the pair-page emblem.
- Numbers use `font-variant-numeric: tabular-nums`.
- Headings: `letter-spacing: -0.017em`. Body: default tracking. Never uppercase anything except the course-code chips (`INFO-1234`, which are uppercase in the source data).

---

## 2. Shell anatomy and navigation

### 2.1 Document head (exact)

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#111315">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">  <!-- NOT black-translucent -->
<meta name="apple-mobile-web-app-title" content="GXBrain">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">   <!-- 180×180, edge-to-edge -->
<link rel="manifest" href="/manifest.webmanifest">
```

`manifest.webmanifest`: `"display":"standalone"`, `"background_color":"#111315"`, `"theme_color":"#111315"`, `"start_url":"/"`, icons 192 and 512 (`"purpose":"any"`, plus a separate 512 entry with `"purpose":"maskable"` that uses the same full-bleed art).

> Remind the user: iOS caches icons and status-bar meta tags at Add-to-Home-Screen time. After changing either, delete the Home Screen icon and add it again from Safari.

### 2.2 Base and pinned shell

```css
html { background: var(--canvas); min-height: min(100lvh, calc(100% + env(safe-area-inset-top, 0px))); }
body { margin: 0; background: var(--canvas); color: var(--text-1); font: var(--t-body);
       -webkit-font-smoothing: antialiased; -webkit-text-size-adjust: 100%;
       -webkit-tap-highlight-color: transparent; overscroll-behavior: none; }
.app { position: fixed; inset: 0; display: grid; grid-template-rows: auto 1fr; overflow: hidden; }
.view { overflow-y: auto; overflow-x: hidden; -webkit-overflow-scrolling: touch; overscroll-behavior-y: contain;
        padding: 0 var(--gutter) var(--dock-clear); }
* { box-sizing: border-box; min-width: 0; }
button { -webkit-user-select: none; user-select: none; touch-action: manipulation; }
@media (max-width: 767px) { input, textarea, select { font-size: 16px; } }
```

Hard requirements: `document.documentElement.scrollWidth <= 414` on every view; no element wider than `100%`; long tokens get `overflow-wrap: anywhere` (URLs, JSON, course titles).

### 2.3 Layout map (iPhone 11, standalone)

```
 y=0    ┌──────────────────────────────────────────┐
        │  status bar (system, black / theme-color)│  safe-top (≈ 0–48 depending on mode)
        ├──────────────────────────────────────────┤
        │ HEADER  52px  solid --canvas             │  z 20
        ├──────────────────────────────────────────┤
        │                                          │
        │  VIEW (scrolls)                          │  padding 0 16 / bottom 102
        │                                          │
        │  [Talk only: CONTROL DECK, sticky        │  z 10
        │   above the dock]                        │
        │  ╭──────────────────────────────────────╮│
        │  │  DOCK 64px · floating pill           ││  z 30, left/right 16
        │  ╰──────────────────────────────────────╯│  bottom: 22px (max(12, safe-bottom − 12))
 y=896  └────────────── home indicator ───────────┘
```

### 2.4 Header (global)

- `position: relative; z-index: var(--z-header); padding-top: var(--safe-top); height: calc(var(--header-h) + var(--safe-top)); background: var(--canvas);` Solid, **no backdrop-filter, no gradient scrim**.
- Inner row: `display:flex; align-items:center; gap:12px; padding: 0 8px 0 16px; height:52px`.
- Bottom hairline `box-shadow: 0 1px 0 var(--line-1)` appears only when the active view has `scrollTop > 4` (`.app[data-scrolled]`), fading in over 120ms.

| Slot | Talk | Lights / School / Memory |
|---|---|---|
| Left | 28px emblem (mini Aperture SVG), then "GXBrain" `--t-headline`, then `--t-caption --text-3` "Haiku 5.5" on the same baseline | View title `--t-title` |
| Right 1 | **Activity Pill** (global, below) | **Activity Pill** |
| Right 2 | 44×44 icon button `square-pen` (New conversation) | Context action: Lights → none; School → `refresh-cw` (44); Memory → none |

**Activity Pill.** Height 32 (hit area 44 via `::before { inset: -6px -4px }`), radius pill, `--surface-2`, border `--line-2`, `--t-caption`, padding `0 12px 0 10px`, 8px dot on the left. It is the single global indicator:

| State | Dot | Label | Tap |
|---|---|---|---|
| All healthy | `--ok` + `--glow-xs` | "Online" | Go to Memory › Status |
| Degraded | `--warn` | "FOL stale" (name of the worst service) | Memory › Status |
| Offline / GX10 down | `--danger`, blink 1.2s | "Offline" | Retry connection |
| Listening (any tab) | none; shows a 3-bar mini meter in ice driven by mic RMS | "Listening" | Go to Talk |
| Speaking (any tab) | none; shows a 3-bar EQ (`--ice-300`) | "Speaking" + 20px stop glyph | **Stop speech** |

The pill changes width with `transition: width var(--d-base) var(--ease-out)`. Measure the label and set an explicit width so the change animates.

### 2.5 Floating bottom dock (4 tabs)

```css
.dock { position: fixed; z-index: var(--z-dock); left: 16px; right: 16px; bottom: var(--dock-bottom);
        height: var(--dock-h); border-radius: 32px; padding: 6px; display: grid; grid-template-columns: repeat(4, 1fr);
        background: var(--surface-dock); -webkit-backdrop-filter: blur(24px) saturate(140%); backdrop-filter: blur(24px) saturate(140%);
        border: 1px solid var(--line-3); box-shadow: var(--specular-strong), var(--shadow-float); }
```

- Width on iPhone 11 is 382px, so each tab is about 92px wide × 52px tall (well over the 44px minimum).
- Tab content is a column: 24px icon over a `--t-micro` label, 3px gap, colored `--text-3`.
- **Active tab:** a shared indicator element (`.dock-glow`, absolutely positioned, `inset-block: 6px`, width = 1 column, radius 26px) with `background: rgba(186,230,253,0.10); box-shadow: inset 0 1px 0 rgba(248,252,255,0.14), inset 0 0 0 1px rgba(186,230,253,0.16);`. It slides between columns with `transform: translateX(n*100%)` over 320ms `--ease-out`. The active icon gets `color: var(--ice-100); filter: drop-shadow(0 0 6px rgba(125,211,252,0.55));` and the label becomes `--text-1`.
- Tabs, left to right, with Lucide icons: **Talk** `audio-lines`, **Lights** `lightbulb`, **School** `graduation-cap`, **Memory** `brain`.
- School badge: a count of items due within 24h. 16px-tall pill, min-width 16, `--grad-ice` fill, `--on-ice` `--t-micro`, positioned at icon top-right (+10px, −4px). Hidden when 0.
- Markup: `role="tablist"`. Each tab is `role="tab"` with `aria-selected`. Views are `role="tabpanel"`.
- **Keyboard open:** when the composer or any input is focused (`body[data-kb="open"]`, detected with `visualViewport` resize: `innerHeight - vv.height > 120`), the dock gets `transform: translateY(calc(100% + 40px)); opacity: 0` over 200ms. It comes back on blur.

### 2.6 View transitions

- Tab switch: the outgoing view fades `opacity 1→0` over 120ms. The incoming view goes `opacity 0→1` and `translateY(6px→0)` over 200ms `--ease-out`. Use `document.startViewTransition` when available (Safari 18+); otherwise toggle classes. Never use horizontal slides between tabs (that's for push navigation).
- Each view keeps its own `scrollTop`. Re-tapping the active tab scrolls that view to the top (smooth). On Talk, it scrolls the feed to the bottom (latest).
- **Push detail** (history transcript, deadline detail on wide content): the new panel slides in `translateX(100%→0)` over 320ms, the old one moves `translateX(0→-24%)` and dims to 0.6. The header shows a 44×44 `chevron-left` back button plus the title. Edge-swipe from x<20 pops back.
- **Bottom sheets** (detail, action menus): see §4.7.

---

## 3. Hero Voice Core: "Aperture"

The Core is the app's signature: a camera-aperture lens made of light. It is built from five concentric layers on a **208 × 208** canvas box (center c = 104). Docked, it renders at `scale(0.5)`, which is 104px.

### 3.1 Geometry (at 208px; all radii from center)

| # | Layer | Geometry | Idle style |
|---|---|---|---|
| L0 | **Halo** | circle r = 104, `--grad-halo` | opacity 0.35 |
| L1 | **Tick ring** | 60 radial ticks, every 6°, starting at −90°. Inner r = 80. Idle length 6 (r 80→86). Width 2px, round caps | `rgba(186,230,253,0.26)` |
| L2 | **Bezel** | disc r = 68, fill `radial-gradient(circle at 50% 30%, #23282c, #15181b 70%)`, 1px stroke `--line-2`, top specular arc (r 67, from −150° to −30°, 1px, `rgba(255,255,255,0.12)`) | static |
| L3 | **Blades** | 3 arcs on r = 56, stroke 4px, round caps, each 80° long with 40° gaps (start at −130°, −10°, 110°). Stroke `--grad-ice-deep` along each arc (use a conic gradient for the canvas or a `linearGradient` for SVG) plus `drop-shadow(0 0 6px rgba(125,211,252,0.6))` | rotate 360° / 24s, linear |
| L4 | **Lens** | disc r = 34, `--grad-lens`, `box-shadow: var(--glow-md)`. Specular ellipse centered at (104, 88), rx 15, ry 6, `#fff` @ 0.55, blur 1px | scale 1.0 |
| G | **Glyph** | 24px Lucide `mic`, stroke 2, color `--on-ice`, centered on the lens | visible |

Under the Core: a **state label**, `--t-footnote --text-2`, centered, 6px gap, `aria-live="polite"`.

Hit target is the whole 208 (or 104) circle. The element is a `<button class="core" aria-label="Talk to GXBrain" aria-pressed="false">`.

**Implementation:** L0, L2, L4 and G are DOM/CSS layers. L1 (ticks) and L3 (blades) are drawn on one `<canvas>` at `208 × devicePixelRatio`. When idle, run **no rAF**: rotate the blades with a CSS-animated SVG overlay and keep the ticks static. Start rAF only while listening, thinking or speaking, and stop it on `visibilitychange: hidden`.

### 3.2 States

| State | Trigger | L0 Halo | L1 Ticks | L3 Blades | L4 Lens / Glyph | Label |
|---|---|---|---|---|---|---|
| **idle** | default | 0.35, breathes 0.30↔0.42 over 4s | static, 0.26 alpha | rotate 24s/rev | 1.0, mic glyph | "Tap to talk · hold for push-to-talk" |
| **arming** | pointerdown (first 250ms) | → 0.6 | — | blades contract to r = 52 (−4) over 120ms | scale 0.94 (press) | — |
| **listening** | mic open | 0.5 + 0.5·RMS | **Live mic spectrum:** tick i length = 6 + 22·amp(i), so r_out goes up to 108 (it may exceed the halo). Alpha 0.35 + 0.65·amp(i). Color ramps from `--ice-200` (low) to `--ice-50` (high) | blades **open**: radius 56→62, rotation speeds up to 6s/rev | lens scale 1 + 0.12·RMS, glyph fades out (lens alone = "it's hearing you"). Hold mode: lens has a 2px `--ice-50` ring | "Listening…" (tap mode) / "Release to send · slide ← to cancel" (hold mode) |
| **thinking** | ASR final → awaiting LLM | 0.4 steady | ticks dim to 0.14. A **comet** sweeps: a 12-tick window at alpha 0.9 tapering to 0.14, orbiting 1.2s/rev | blades **close**: radius 56→48, arcs shrink to 50° each, counter-rotate 2.4s/rev | lens 0.92, opacity 0.8, slow pulse 0.88↔0.96 over 1.4s | "Thinking" |
| **tool** | tool call running | as thinking | comet goes to 0.8s/rev, plus 3 ticks at 120° spacing held at full alpha | as thinking | as thinking | "Using {toolLabel}" e.g. "Searching the web" |
| **speaking** | TTS audio playing | 0.45 + 0.55·RMS_out | **Symmetric output EQ:** ticks mirrored about the vertical axis (left half = right half), length 6 + 16·amp(i) | blades at r 58, rotation locked to 12s/rev; arc length breathes ±8° with RMS | lens scale 1 + 0.08·RMS_out. A **ripple ring** (1.5px `--ice-200` circle) is emitted from r = 34 to r = 100, fading 0.6→0, on each syllable peak (RMS crosses 0.35 rising; max 1 ripple per 220ms). Glyph = 18px rounded **stop square** (`--on-ice`) | "Speaking · tap to interrupt" |
| **error** | mic denied, ASR/LLM/TTS failure, offline | 0.15 | all ticks `--danger` @ 0.35 | stop rotating, color `#3a4045` | lens fill `#2a2f33`, ring 2px `--danger`, glyph `mic-off` `--danger`. Core shakes ±4px ×3 over 280ms | Error text + inline "Retry" link (`--ice-300`) |
| **disabled** | not paired / no mic API | 0.0 | 0.10 | static | lens `--surface-3`, glyph `--text-4` | Reason |

Every transition between states animates geometry (blade radius and arc length, lens scale, halo opacity) with a critically damped spring (k=170, c=26) or 320ms `--ease-out`. **Never snap.**

### 3.3 Audio mapping

- Mic: `getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}})` → `AnalyserNode` (fftSize 512, smoothingTimeConstant 0.6). TTS: route Kokoro playback through the same `AudioContext` → its own `AnalyserNode`.
- 60 ticks map to log-spaced bins from 90 Hz to 6 kHz. For a balanced look, use 30 bins and mirror them (tick i and tick 59−i share a bin, with the low frequencies at the top).
- Envelope per tick: attack 0.55, release 0.12 (`v += (target − v) · (target > v ? 0.55 : 0.12)`).
- RMS (for halo and lens) is computed from time-domain data, then normalized with a noise floor of 0.02 and gamma 0.6.
- iOS: the first tap on the Core calls `audioCtx.resume()` and opens the mic in the same gesture. If the mic is denied, go to **error** with the label "Microphone blocked. Enable it in Settings › Safari" and keep the Core tappable to retry.

### 3.4 Gestures

| Gesture | Behavior |
|---|---|
| Tap (pointerup < 250ms) | idle → listening (VAD auto-ends). Tap again while listening → send now. |
| Press and hold (≥ 250ms) | Push-to-talk: listen while held, send on release. |
| Hold + slide left > 72px | Cancel. Lens turns `--text-3`, label says "Release to cancel", and nothing is sent. |
| Tap while speaking | **Interrupt**: stop TTS (fade 80ms), go straight to listening (barge-in). |
| Tap while thinking/tool | Cancel the request (shows a "Stopped" footnote on the turn), back to idle. |
| Long-press while idle (≥ 600ms, no movement) | Not used. Hold always means push-to-talk. |

---

## 4. Screens

All views: gutter 16px, section gap 28px, section header = `--t-headline --text-1` with an optional right-side `--t-footnote --ice-300` link ("See all"), and 10px margin below.

### 4.1 Shared components

| Component | Spec |
|---|---|
| **Card** | `--surface-1`, border `--line-2`, radius `--r-lg` (20), padding 16, `--specular, --shadow-card`. Hero cards: radius 28 + `--grad-card-sheen` overlay |
| **List group** | Card with padding 0. Rows 56px min (64 with two lines), padding 0 16, divider `--line-1` inset 16 from the left (60 when the row has a 32px leading icon) |
| **Primary button** | height 52, radius 16, `--grad-ice`, `--on-ice` `--t-callout` 600, `box-shadow: var(--specular-strong), var(--glow-sm)`. Pressed: `scale(0.97)`, glow drops to `--glow-xs`, 80ms. Disabled: `--surface-3` / `--text-4`, no glow |
| **Secondary button** | height 44–52, radius 14, `--surface-2`, border `--line-2`, `--text-1` |
| **Ice ghost button** | height 36 (hit 44), radius pill, transparent, border `rgba(186,230,253,0.28)`, `--ice-200` text + `sparkles` 16px icon. Used for "Ask GXBrain" |
| **Icon button** | 44×44 circle, `--surface-2` (or transparent in the header), icon 20 `--text-2`. Pressed `--surface-3` |
| **Chip** | height 36, padding 0 14, radius 18, `--surface-2`, border `--line-2`, `--t-callout` 14px `--text-1`, leading 16px icon `--ice-200`. `::before` expands the hit area to 44. Selected: bg `rgba(186,230,253,0.12)`, border `--line-ice` |
| **Segmented control** | height 36, radius 12, `--surface-sunk` track with 3px padding. Thumb `--surface-3` + `--specular-strong`, radius 9, slides over 200ms. Active label `--text-1`, others `--text-3`. Each segment is ≥ 44 wide; the hit area extends vertically to 44 |
| **Switch** | 51×31, track off `--surface-3`, on `--grad-ice-deep` + `--glow-xs`. Thumb 27px `#fff` with shadow. Built on `<input type="checkbox" switch>` so it gets iOS haptics |
| **Slider (fat)** | height 56, radius 20, track `--surface-sunk`, inset shadow `inset 0 1px 2px rgba(0,0,0,0.5)`. Fill `--grad-ice-deep` with a right edge `box-shadow: 0 0 16px rgba(56,189,248,0.4)`. Leading icon 20 inside the track (switches from `--text-2` to `--on-ice` once the fill covers it), trailing value `--t-callout` tabular. **Relative drag** like iOS Control Center: drag anywhere, `touch-action: none` |
| **Slider (slim)** | track 6px, radius 3, thumb 28px white circle + `--shadow-card`, row height 44 |
| **Text input** | height 48, radius 14, `--surface-2`, border `--line-2`, padding 0 14, **16px**, placeholder `--text-3`. Focus: border `--line-ice`, `box-shadow: 0 0 0 3px rgba(56,189,248,0.18)` |
| **Toast** | top: `calc(var(--safe-top) + 60px)`, centered, max-width 382, height 44, radius pill, `--surface-2`, border `--line-3`, `--shadow-float`, icon + `--t-callout`. Drops in 8px over 200ms, auto-dismisses after 2.6s, swipe up to dismiss |
| **Empty state** | 48px Lucide icon in `--text-4` inside a 72px `--surface-1` circle, a `--t-headline` title, a `--t-subhead --text-2` line, and an optional ghost button. Centered, 48px top margin |
| **Skeleton** | `--surface-2` blocks, radius 8, shimmer `linear-gradient(90deg, transparent, rgba(255,255,255,0.04), transparent)` sweeping over 1.4s |

### 4.2 Talk (home)

Two layout modes on `#talk[data-stage]`:

**A. `stage="hero"`**: no turns yet in the current conversation.

```
┌ header: ◉ GXBrain  Haiku 5.5            (● Online) [✎] ┐
│                                                        │
│                 Good evening              ← --t-display, --grad-ice-text
│        Ask anything, or try a shortcut.   ← --t-subhead --text-2
│                                           (gap 36)
│                     ╭───────────╮                      │
│                  ·  │ ◜  ◉  ◝  │  ·    ← Core 208px    │
│                     ╰───────────╯                      │
│          Tap to talk · hold for push-to-talk           │
│                                           (gap 28)
│     [💡 Lights] [📅 What's due?] [🎓 Grades]           ← chips, wrap, centered, gap 8
│        [🔍 Search] [📣 Announcements]                  │
│                                           (gap 20)
│                     [⌨  Type instead]     ← ice ghost  │
│  ╭────────────────── dock ──────────────────╮          │
```

The content is vertically centered in the space between the header and `--dock-clear`. If the height is under 600, the greeting shrinks to `--t-title` and the gap goes to 24.

**B. `stage="docked"`**: a conversation exists.

```
┌ header ────────────────────────────────────────────────┐
│  feed (scrolls; padding-bottom = deck height + 102)    │
│                                                        │
│                      ┌────────────────────────┐        │
│                      │ What's due this week?  │ user   │
│                      └────────────────────────┘        │
│  ◉ GXBrain · 9:41                                      │
│  ( 🎓 Checked FanshaweOnline  ✓ )   ← tool pill        │
│  You have 3 things due: …▍          ← streaming        │
│                                                        │
├── CONTROL DECK (sticky, fades in from transparent) ────┤
│  [💡 Lights][📅 What's due?][🎓 Grades][🔍 Search] →   │  44 (chips, 1 row, h-scroll)
│                                                        │  8
│     (⌨)            ◜ ◉ ◝  104px            (■/↺)       │  104
│              Speaking · tap to interrupt               │  16 + 6 gap
╰──────────────────── dock ──────────────────────────────╯
```

- **Deck:** `position: absolute; left:0; right:0; bottom: calc(var(--dock-clear) - 16px)` (it sits 12px above the dock top). `padding: 8px 16px 0`, `background: linear-gradient(180deg, rgba(17,19,21,0) 0, var(--canvas) 28px)`, total height about 186px.
- **Core row:** 3-column grid `48px 1fr 48px`, items centered. Left: 48px icon button `keyboard` (switches to text mode). Right is contextual: idle → `history` (opens Memory › History); speaking → **Stop** (48px, `#f8fcff` fill, `--on-ice` 16px square glyph, `--glow-sm`); thinking/tool → `x` cancel.
- **Hero → docked transition:** when the first turn is appended, give the Core `view-transition-name: core` and animate scale 1→0.5 into the deck position over 480ms `--ease-out`. The greeting fades out and moves up 12px. The chips go from wrapping to a single row. Fallback: crossfade over 200ms.
- **Chip row** (docked): `overflow-x:auto; scroll-snap-type:x proximity; scrollbar-width:none; mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 24px), transparent)`. Chip model `{label, icon, action:'prompt'|'nav', value}`. Defaults:
  - "Lights" (`lightbulb`) → nav to Lights
  - "What's due?" (`calendar-clock`) → prompt "What's due in the next 7 days?"
  - "Grades" (`graduation-cap`) → prompt "How are my grades?"
  - "Search" (`search`) → opens the composer prefilled with "Search the web for "
  - "Announcements" (`megaphone`) → prompt "Any new announcements?"
- Chips are hidden while the Core is in listening, thinking or speaking (they fade out and the row collapses to 0 height over 200ms) so the Core has focus.

**Text mode** (`#talk[data-input="text"]`):
- The Core morphs into a 44px **mini lens** button at the left (same `--grad-lens` with a `mic` glyph); tapping it switches back to voice and starts listening right away.
- Composer: auto-growing `<textarea>` with min-height 48 and max 132 (5 lines), radius 24, `--surface-2`, border `--line-2`, 16px, padding 12px 52px 12px 16px, placeholder "Message GXBrain". `enterkeyhint="send"`.
- Send button: 36px circle inside the field at the right edge (hit 44), `--grad-ice`, `arrow-up` `--on-ice`. Disabled (`--surface-3`) while empty.
- While a response streams, the send button becomes a `square` **stop** button.
- The deck rides the keyboard: `bottom = max(var(--dock-clear) − 16px, keyboardInset + 8px)`, where `keyboardInset = innerHeight − vv.height − vv.offsetTop`. The dock is hidden while the keyboard is open (§2.5).
- **Context chip:** when "Ask GXBrain about this" is used from School, a removable chip shows above the composer: `--surface-1` and `--line-ice` border, `paperclip` icon, "About: Lab 4 · due Fri", × to remove.

**Feed**
- Column, gap 20. `aria-live="polite"` on the newest assistant body only.
- **User turn:** right-aligned, max-width 80%, padding 10px 14px, radius `20px 20px 6px 20px`, bg `rgba(186,230,253,0.10)`, border `1px solid rgba(186,230,253,0.16)`, `--t-body --text-1`. Voice turns get a leading 14px `audio-lines` icon in `--ice-300`. **Live partial transcript** (while listening) shows in the same bubble at `--text-2` with a 3-dot ellipsis animation; on final it switches to `--text-1` over 120ms.
- **Assistant turn:** full width, no bubble.
  - Meta row (height 20): 20px mini emblem, "GXBrain" `--t-caption --text-2`, "· 9:41" `--text-3`, and a right-aligned **playback control**: 28px button (hit 44) with `volume-2` / a live 3-bar EQ while this turn is speaking / `rotate-ccw` "Replay" when done.
  - Body: `--t-body`, paragraph gap 10. Lists use 6px ice-300 dots. Links use `--ice-300` with an underline at `text-underline-offset: 3px`. Inline code: mono 14, `--surface-2`, radius 6, padding 1px 5px. Code blocks: `--surface-sunk`, radius 12, padding 12, mono 13/19, horizontal scroll inside the block only.
  - **Streaming caret:** 2×18px bar, `--ice-200`, `--glow-xs`, blinking 1s steps(2). Removed on finish.
- **Tool pill** (shown inline in order, before or between text): height 32, radius pill, padding 0 12 0 10, `--surface-2`, border `--line-2`, 16px icon + `--t-footnote` label + trailing status.
  - Running: label in present tense ("Searching the web…"), trailing 14px spinner (an ice arc), and a 1px border shimmer (conic-gradient ice sweep, 1.6s).
  - Done: past tense ("Searched the web"), trailing `check` 14 `--ice-300`, and duration "1.2s" `--text-3`.
  - Error: `--danger` icon and label "Search failed".
  - **Tap to expand** into a tool card in place: radius 16, `--surface-1`, border `--line-2`, padding 12. Header row (icon, label, duration, chevron rotating 180°). Then "Input": mono 12/18 `--text-2` key-value pairs (not raw JSON when there are 3 keys or fewer). Then "Result": up to 6 lines of summary, with a "Show raw" toggle that reveals a scrollable mono block (max-height 200). Height animates with `grid-template-rows: 0fr→1fr` over 320ms.
  - Tool icon map: `search_web` → `globe`, `fol_*` → `graduation-cap`, `lights_*` → `lightbulb`, `memory_*` → `brain`, default → `wrench`.
- **Day separator:** centered `--t-caption --text-3` "Today" between 1px `--line-1` rules.
- **Errors in feed:** an assistant turn with a `--danger-bg` card, radius 14, `alert-circle` icon, message, and a "Retry" ghost button.
- **Auto-scroll:** stick to the bottom while the user is within 80px of it. Otherwise show a 36px circular "↓ New" jump button (`--surface-2`, `--shadow-float`) centered 12px above the deck.

### 4.3 Lights (KeepSmile BLE strip)

```
┌ header: Lights                              (● Online) ┐
│ ╭────────────── HERO LIGHT CARD (h 168, r 28) ───────╮ │
│ │ KeepSmile Strip                          ╭──────╮  │ │
│ │ On · Solid · 72%                         │  ⏻   │  │ │  power 64px
│ │ ● Bluetooth connected                    ╰──────╯  │ │
│ │ ░░░░░░░░ live color pool glow ░░░░░░░░░░░░░░░░░░░  │ │
│ ╰────────────────────────────────────────────────────╯ │
│ ╭ ☀ ███████████████████░░░░░░░░░░░░░░░░░░░░   72% ╮   │  fat slider 56
│                                                        │
│ Color                         [ Swatches | Wheel ]     │
│  ● ● ● ● ● ●                                           │  6 × 44px
│  ● ● ● ● ● +                                           │
│                                                        │
│ Effect                                                 │
│ ┌ Solid ┐ ┌ Fade ┐ ┌ Pulse ┐                           │  3×2 tiles 76 tall
│ ┌Rainbow┐ ┌Strobe┐ ┌ Flow ┐                            │
│  Speed ─────────●──────────                            │  (when effect ≠ solid)
│                                                        │
│ Scenes                                       Edit      │
│ [Focus][Relax][Movie][Night][My scene][+ Save] →       │  h-scroll, 148×96
```

- **Hero light card:** `--surface-1` plus a **color pool**: an absolutely positioned ellipse 120% wide × 140px, centered at the bottom (−60px), `radial-gradient(closest-side, rgb(var(--light-rgb) / 0.38), transparent)`, with `filter: blur(8px)`. `--light-rgb` is the current strip color. This is the **only** place a non-ice hue glows. When the strip is off, the pool fades to 0 over 320ms and the subtitle reads "Off".
  - Title `--t-headline`, subtitle `--t-subhead --text-2` ("On · Solid · 72%"), BLE line `--t-caption` with a status dot: ice = connected, warn = "Reconnecting…", danger = "Not found · Retry".
  - **Power button:** 64px circle, right-aligned and vertically centered. Off: `--surface-2`, border `--line-3`, `power` icon 26 `--text-2`. On: `#f8fcff` fill, `--on-ice` icon, `box-shadow: 0 0 0 4px rgb(var(--light-rgb)/0.18), 0 0 28px rgb(var(--light-rgb)/0.45)`. Press: scale 0.94 with a spring back. It's a `<button aria-pressed>`.
- **Brightness:** fat slider 1–100%. Send BLE writes throttled to every 80ms during the drag and once more on release. Disabled (50% opacity) when the strip is off; dragging it turns the strip on.
- **Color:** a segmented control on the right of the section header.
  - **Swatches:** 6-column grid, 44px circles, gap `calc((100% − 264px) / 5)`, row gap 14. Order: warm white `#ffd6a5`, cool white `#f8fcff`, ice `#bae6fd`, sky `#38bdf8`, blue `#3b82f6`, violet `#8b5cf6` / magenta `#e879f9`, rose `#fb7185`, red `#ef4444`, amber `#f59e0b`, green `#22c55e`, then **+** (dashed `--line-3` border, `plus` icon, opens Wheel). Each swatch has `inset 0 0 0 1px rgba(255,255,255,0.12)`. **Selected:** `box-shadow: 0 0 0 3px var(--canvas), 0 0 0 5px #f8fcff, 0 0 16px 2px <swatch @ 0.55>` and pops to scale 1.08 with `--ease-spring`.
  - **Wheel:** 248px disc centered: `conic-gradient(red, yellow, lime, cyan, blue, magenta, red)` with `radial-gradient(#fff, transparent 70%)` over it. Thumb 30px with a 3px `#fff` border, filled with the current color, `--shadow-float`. Below it: a hex readout chip in mono 14 (`#38BDF8`), tap to copy. Throttle writes to 80ms.
- **Effect tiles:** 3-column grid, gap 8, tile height 76, radius 18, `--surface-1`, border `--line-2`. Each has a 28px animated mini-preview icon (CSS) and a `--t-callout` label below.
  - Previews: solid = a static filled dot; fade = opacity cycle; pulse = scale beat; rainbow = conic spin; strobe = on/off steps(2); flow = 3 dots in a traveling wave.
  - Previews only animate on the **selected** tile, plus a one-shot preview on tap. **Selected:** bg `rgba(186,230,253,0.08)`, border `--line-ice`, `--glow-xs`, label `--text-1`.
  - **Strobe:** first selection per session shows an inline caption "Strobe flashes rapidly." with `--warn` and requires a second tap to confirm.
  - **Speed:** a slim slider appears (height animates) when effect ≠ solid, with labels "Slow" / "Fast" in `--t-caption --text-3`.
- **Scenes:** horizontal scroll, snap, gap 10, 16px leading/trailing padding (the row bleeds to the screen edges with negative margins −16px). Card 148×96, radius 20.
  - The background is the scene preview: `linear-gradient(135deg, <c1> @ 0.55, <c2> @ 0.25), var(--surface-1)`. Name `--t-callout` 600 bottom-left, sub `--t-caption --text-2` ("Cool white · 100%"). Active scene: border `--line-ice` + `check-circle-2` top-right in `--ice-200`.
  - Presets: **Focus** (cool white 100%), **Relax** (amber 40%, fade), **Movie** (blue 15%), **Night** (red 5%). Custom scenes follow, and the last card is "Save current" (dashed border, `plus`), which opens a name prompt sheet.
  - Long-press a custom scene (500ms) → action sheet: Rename / Update to current / Delete (`--danger`).
- **Optimistic UI:** controls update immediately. If BLE fails, revert, show the toast "Couldn't reach the light strip", and mark the hero BLE line as danger.

### 4.4 School (FanshaweOnline)

```
┌ header: School                     (● Online)   [↻]   ┐
│  Synced 4 min ago                    ← --t-caption --text-3 under header
│ ╭──────── NEXT UP (hero card, r 28) ─────────────────╮ │
│ │ INFO-1234 · Assignment                             │ │
│ │ Lab 4: REST API Design                             │ │  --t-title, 2 lines max
│ │ Due in 1d 4h         Fri, Nov 28 · 11:59 PM        │ │  --t-display-ish 28 rounded
│ │ [✦ Ask GXBrain]                     [Open in FOL ↗]│ │
│ ╰────────────────────────────────────────────────────╯ │
│ Upcoming                                        7 days │
│ ╭ Today ───────────────────────────────────────────╮  │
│ │ [📄] Reading reflection 3          6h   ✦        │  │  rows 64
│ │      COMM-1001 · 11:59 PM                        │  │
│ │ Tomorrow                                         │  │
│ │ [✓] Quiz 5: Networking           1d   ✦          │  │
│ ╰──────────────────────────────────────────────────╯  │
│ Courses                                                │
│ ┌──────────────┐ ┌──────────────┐                      │  2-col, 112 tall
│ │INFO-1234     │ │COMM-1001     │                      │
│ │Web Services  │ │Comm. Skills  │                      │
│ │ 87%    A     │ │ —            │                      │
│ │▬▬▬▬▬▬▬▬░░    │ │              │                      │
│ └──────────────┘ └──────────────┘                      │
│ Announcements                                 See all  │
│ ● INFO-1234  Lab room change                Nov 25     │
│   Thursday's lab moves to D2014…                       │
```

- **Sync line:** `--t-caption --text-3`. Over 6h old: `--warn`, "Last synced 9h ago · Tap ↻". Refresh button: the icon spins 0.8s/rev while syncing, then the line flashes `--ice-200` once over 600ms on success.
- **Next Up hero:** the soonest incomplete deadline.
  - Course code chip: height 22, radius 6, `--surface-2`, mono 11/600 `--text-2`, followed by "· Assignment" or "· Quiz" in `--t-caption --text-3`.
  - Title `--t-title` with a 2-line clamp.
  - Countdown in `--font-round` 700 28px tabular: `--grad-ice-text` normally, solid `--warn` under 24h, `--danger` plus the text "Overdue" when past due. Updates every minute.
  - Actions: ice ghost "Ask GXBrain" on the left, secondary "Open in FOL" (`external-link`) on the right.
- **Upcoming list:** list group with sticky day sub-headers (`--t-caption --text-3`, height 32, bg `--surface-1`) for "Today", "Tomorrow", and weekday + date after that.
  - Row 64: leading 36px tile radius 10 `--surface-2` with an icon (`file-text` for assignments, `list-checks` for quizzes); title `--t-callout` single-line ellipsis; meta `--t-footnote --text-3` "COMM-1001 · 11:59 PM".
  - Trailing: a relative-time capsule (height 24, radius pill, `--surface-2`, `--t-caption`; `--warn-bg`/`--warn` under 24h, `--danger-bg` when overdue), then a 44px ✦ ask button (`sparkles` 18 `--ice-300`).
  - Tap the row → **Deadline sheet**: title, course, type, due time (absolute + relative), description excerpt (max 8 lines, "Show more"), attachments list, then a primary "Ask GXBrain about this" and a secondary "Open in FOL".
- **Courses:** 2-column grid, gap 10, card height 112, padding 14.
  - Code `--t-caption` mono `--text-3`; name `--t-callout` 600, 2-line clamp; grade in `--font-round` 700 26 tabular `--text-1` with the letter grade `--t-callout --text-2` beside it.
  - Bottom grade bar: 4px, radius 2, track `--surface-sunk`, fill `--grad-ice-deep` at the grade percent.
  - No grade: "—" in `--text-3` with no bar.
  - Tap → course sheet listing graded items (name, score/out of, weight) and course-specific upcoming items, plus "Ask GXBrain about this course".
- **Announcements:** list group showing 3 (then "See all" pushes the full list).
  - Row: 8px unread dot (`--ice-300` + `--glow-xs`; it collapses to 0 width when read), course chip, title `--t-callout` single line, 2-line excerpt `--t-subhead --text-2`, date `--t-caption --text-3` top-right.
  - Tap → sheet with the full body and an "Ask GXBrain" button.
- **"Ask GXBrain about this":** a light haptic, then switch to Talk in text mode with the context chip attached and a prefilled prompt ("Help me plan Lab 4: REST API Design (due Fri 11:59 PM)."). It does not auto-send. The cursor sits at the end and the keyboard opens.
- **States:**
  - Loading: skeleton hero + 3 rows + 2 course cards.
  - FOL login expired: a `--warn-bg` banner card "FanshaweOnline session expired. Re-sync on GX10" with a Retry button.
  - Nothing due: an empty state with a `party-popper` icon and "Nothing due this week."

### 4.5 Memory & Settings

Header title: "Memory". Directly below it is a **sticky segmented control** (top: 0 inside the view, `--canvas` background, 8px vertical padding): `Facts · History · Voice · Status`. The last-used segment is remembered in `localStorage` (inside try/catch).

**Facts**
- Add row: a text input "Teach GXBrain something…" with a trailing 36px add button (`--grad-ice`, `plus`, `--on-ice`) inside it. Enter or the button saves. On save, the new fact animates in at the top: height 0→auto, plus a 1.2s `--line-ice` border fade.
- Caption: "24 facts · GXBrain uses these in every conversation" `--t-caption --text-3`.
- List group of facts: row min 56, padding 14 16. Text `--t-callout` 400, wraps fully. Meta `--t-caption --text-3` "Added Nov 12 · from chat" / "· added by you".
- **Swipe left** reveals an 88px Delete action (`--danger` bg, `trash-2` white). A full swipe past 60% of the row width deletes. A tap on the action also deletes. After delete, show the toast "Fact deleted · Undo" (5s).
- **Tap a row** to edit inline: the row becomes a textarea with Save/Cancel text buttons in `--ice-300`/`--text-2`.

**History**
- Search input (leading `search` icon, trailing `x-circle` clear when non-empty), sticky under the segmented control. Debounce 200ms. Matches are highlighted with `background: rgba(56,189,248,0.22); color: var(--text-1); border-radius: 3px`.
- Groups: "Today", "Yesterday", "This week", then by month.
- Row 72: title = the first user message (`--t-callout`, single line), snippet = the assistant's last line (`--t-subhead --text-2`, 1 line), and right-side time `--t-caption --text-3`. Below that, small tool icons (14px, `--text-3`) for tools used, plus a turn count "8 turns".
- Tap → push detail: a read-only transcript using the same feed components, with tool pills collapsed. A bottom primary button "Continue in Talk" (sticky above the dock) loads that conversation into Talk.
- Empty search: "No conversations match 'xyz'."

**Voice**
- List group of Kokoro voices as radio rows, 64px each: name `--t-callout` 600 ("Heart"); a second line with the voice ID in mono 12 `--text-3` (`af_heart`) and tags ("US · F") as 20px chips; a trailing 44px `play` button (it becomes an animated 3-bar EQ while sampling and stops on a second tap); and a selection indicator, a 22px circle (`--line-3` ring, becoming `--grad-ice-deep` filled with an `--on-ice` check when selected).
- Selected row: bg `rgba(186,230,253,0.06)`.
- **Speed** slim slider 0.8×–1.3× (step 0.05), value shown in tabular text on the right.
- **Try Voice:** a full-width primary button "Try voice" plays "Hi, I'm GXBrain. Here's how I sound." in the selected voice and speed. While it plays, the button label becomes "Playing…" with an EQ icon, and tapping it stops playback.
- Changes save immediately with the toast "Voice set to Heart".

**Status**
- **Summary card** (hero, r 28): a 40px mini Aperture emblem (its blades rotate when all services are healthy and stop when degraded), "All systems normal" `--t-headline` (or "2 services need attention" in `--warn`), and "Checked just now" `--t-caption --text-3`.
- **Status pills** (wrap, gap 8): height 32, radius pill, `--surface-2`, border `--line-2`, dot + `--t-caption`. Labels: `Claude Haiku 5.5`, `Kokoro · GX10`, `FOL sync`, `SearXNG`, `BLE Lights`. Tap a pill to scroll to its detail row.
- **Detail list group:** rows 56 with a leading dot, name `--t-callout`, and a right-aligned value in `--t-footnote --text-2` tabular ("212 ms", "Ready", "Synced 4m ago", "Up", "Connected · -62 dBm"). Error rows show `--danger` value text and a chevron that opens an error-detail sheet (last error message in mono, timestamp, "Retry").
- **App section:** "Version a1b2c3d" (mono), a "Check for updates" row (spinner, then "Up to date" or a reload prompt), a "Sounds & haptics" switch, and a "Sign out of this device" row in `--danger` that asks for confirmation in a dialog.
- Health polling: every 30s while visible, and immediately on `visibilitychange` return.

### 4.6 Pair / Sign-in page (standalone HTML, served on 401)

A self-contained page with the same head meta (§2.1) and tokens inlined, no app JS. It must work on the first launch from the Home Screen (separate cookie jar).

```
┌──────────────────────────────────────────┐
│                                          │
│              ╭──────────╮                │
│              │ Aperture │  96px emblem   │  animated: blades rotate 24s, halo breathes
│              ╰──────────╯                │
│               GXBrain                    │  --t-display, --grad-ice-text
│   Pair this iPhone to your GX10.         │  --t-subhead --text-2
│                                          │  (gap 32)
│  Pairing code                            │  --t-caption --text-2
│  ┌────────────────────────────────────┐  │
│  │ XXXX-XXXX-XXXX                     │  │  input 52px, mono 18, tracking .08em
│  └────────────────────────────────────┘  │
│  ┌────────────────────────────────────┐  │
│  │          Pair this iPhone          │  │  primary 52
│  └────────────────────────────────────┘  │
│  Run `gxbrain pair` on the GX10 to get   │  --t-footnote --text-3, code in mono
│  a code. Safari and the Home Screen app  │
│  keep separate sign-ins, so pair once    │
│  here.                                   │
└──────────────────────────────────────────┘
```

- Column `max-width: 382px; margin: 0 auto; padding: calc(var(--safe-top) + 72px) 16px calc(var(--safe-bottom) + 24px)`. The emblem block is centered and the form is left-aligned.
- Input: `autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" inputmode="text"`, font-size 18 (≥16). Auto-insert hyphens. Paste is supported. Submit is enabled at full length.
- **Submitting:** the button shows a spinner and the emblem goes into its **thinking** state (blades close and counter-rotate).
- **Success:** the emblem lens flashes (scale 1→1.15→1, `--glow-lg`), the button turns into "Paired ✓", then after 600ms the page goes to `location.replace('/')`.
- **Error:** the input border turns `--danger`, the input shakes ±4px ×3, and an inline message below says "That code didn't work. Codes expire after 10 minutes." Never echo the code back. Rate limiting gets the message "Too many tries. Wait a minute."
- With no JS: the form still POSTs normally.

### 4.7 Bottom sheet (shared)

- Scrim `--scrim` fades in over 200ms. Sheet: `position: fixed; left: 0; right: 0; bottom: 0; max-height: calc(100% - var(--safe-top) - 40px)`, radius 28 at the top, `--surface-1`, top border `--line-3`, `--specular-strong`, padding `8px 16px calc(var(--safe-bottom) + 16px)`.
- Grabber 36×5, radius 3, `--surface-3`, centered with 8px below it.
- Enters with `translateY(100%→0)` over 320ms `--ease-out`. Drag down to dismiss when the velocity is over 0.5 px/ms or the drag passes 30% of the sheet height. Tapping the scrim also dismisses. The content scrolls inside the sheet.
- While a sheet is open, the dock fades to 0 and the view behind gets `inert`.
- Action sheet variant: a list group of 52px rows plus a separate "Cancel" card 8px below it.

---

## 5. Motion, haptics and app icon

### 5.1 Motion rules

| Interaction | Motion |
|---|---|
| Any button press | `transform: scale(0.97)` (cards 0.985, Core 0.94) over 80ms; release springs back over 200ms `--ease-out`. Apply on `:active` and on a `.pressed` class set by pointerdown, since iOS `:active` needs `ontouchstart` on body |
| Selection (swatch, tile, radio) | scale 1→1.08→1 with `--ease-spring` over 320ms, glow fades in over 200ms |
| List insert / remove | height + opacity over 240ms; remove slides out −24px |
| Expand / collapse | `grid-template-rows: 0fr↔1fr` over 320ms `--ease-out`; chevron rotates |
| Streaming text | tokens append without animation (no per-word fades, to avoid jank) and only the caret blinks |
| Tab switch | §2.6 |
| Number changes (brightness %, grade) | none; tabular figures keep them from jumping |
| Reduced motion | the Core keeps its state colors and halo opacity but drops rotation, ripples and comet (ticks are still audio-reactive at 50% amplitude); all transitions are instant |

Frame budget: animate only `transform` and `opacity` (plus canvas). No `backdrop-filter` except on the dock. One rAF loop for the whole app.

### 5.2 Haptics (iOS PWA)

iOS Safari has no `navigator.vibrate`. Use the iOS 18+ **switch-input haptic**: keep one hidden `<label><input type="checkbox" switch></label>` and call `label.click()` to fire a light tick. Wrap it in a `haptic(kind)` helper that does nothing when unsupported or when "Sounds & haptics" is off. Test on the device, because behavior varies by iOS build.

| Event | Haptic |
|---|---|
| Core: start listening, push-to-talk engage (250ms), send, interrupt | tick |
| Push-to-talk cancel (slide past threshold) | tick at the threshold crossing |
| Tab change, segmented change, swatch/effect/scene select | tick |
| Power toggle | tick (real switch inputs tick natively) |
| Delete (swipe commit), error state | double tick, 60ms apart |

Optional sound cues (off by default; same toggle): a soft rising 2-tone ping (−24 dBFS, 90ms) on listen start and a falling one on send. Synthesize them with WebAudio; no audio files.

### 5.3 App icon

**Spec:** square, **edge-to-edge**, no transparent pixels, **no rounded corners** (iOS applies the squircle mask). Full-bleed graphite base with a white-to-sky Aperture emblem. All important art stays inside the central 80% (r ≤ 404 of 512), so the squircle never clips it.

Source `public/icons/icon.svg` (1024 viewBox):

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1e2226"/>
      <stop offset="1" stop-color="#0d0f11"/>
    </linearGradient>
    <radialGradient id="halo" cx="512" cy="512" r="460" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#38bdf8" stop-opacity=".30"/>
      <stop offset=".5" stop-color="#60a5fa" stop-opacity=".10"/>
      <stop offset="1" stop-color="#60a5fa" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="blade" x1="222" y1="222" x2="802" y2="802" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#f8fcff"/>
      <stop offset=".5" stop-color="#bae6fd"/>
      <stop offset="1" stop-color="#38bdf8"/>
    </linearGradient>
    <radialGradient id="lens" cx="50%" cy="38%" r="62%">
      <stop offset="0" stop-color="#f8fcff"/>
      <stop offset=".45" stop-color="#bae6fd"/>
      <stop offset="1" stop-color="#38bdf8"/>
    </radialGradient>
    <filter id="glow" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="16" result="b"/>
      <feColorMatrix in="b" values="0 0 0 0 0.22  0 0 0 0 0.74  0 0 0 0 0.97  0 0 0 .9 0" result="c"/>
      <feMerge><feMergeNode in="c"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>
  <!-- full-bleed base: NO rx -->
  <rect width="1024" height="1024" fill="url(#bg)"/>
  <rect width="1024" height="1024" fill="url(#halo)"/>
  <!-- L1 tick ring: 36 ticks via dasharray (2π·388 / 36 = 67.72) -->
  <circle cx="512" cy="512" r="388" fill="none" stroke="#bae6fd" stroke-opacity=".22"
          stroke-width="30" stroke-dasharray="8 59.72" transform="rotate(-90 512 512)"/>
  <!-- L2 bezel -->
  <circle cx="512" cy="512" r="212" fill="#15181b" stroke="#ffffff" stroke-opacity=".08" stroke-width="4"/>
  <!-- L3 blades: r=290, 80° arcs at -130°, -10°, 110° -->
  <g fill="none" stroke="url(#blade)" stroke-width="52" stroke-linecap="round" filter="url(#glow)">
    <path d="M325.6 289.8 A290 290 0 0 1 698.4 289.8"/>
    <path d="M797.6 461.6 A290 290 0 0 1 611.2 784.5"/>
    <path d="M412.8 784.5 A290 290 0 0 1 226.4 461.6"/>
  </g>
  <!-- L4 lens + specular -->
  <circle cx="512" cy="512" r="140" fill="url(#lens)" filter="url(#glow)"/>
  <ellipse cx="512" cy="440" rx="74" ry="28" fill="#ffffff" opacity=".55"/>
</svg>
```

(This exact SVG was rendered and checked at 1024 and 180px. The blades and lens read clearly at 180, and the ticks become a subtle texture.)

**Exports** (rasterize with `rsvg-convert`, which supports these filters; Playwright screenshot is the fallback):

| File | Size | Notes |
|---|---|---|
| `apple-touch-icon.png` | 180×180 | no alpha channel (`-b '#111315'` or flatten) |
| `icon-192.png` | 192×192 | manifest `any` |
| `icon-512.png` | 512×512 | manifest `any` |
| `icon-maskable-512.png` | 512×512 | same art (already full-bleed, emblem in the safe zone) |
| `favicon.svg` | — | the same SVG |
| `emblem.svg` | 28/40/96px in-app | the same art **without** the `bg`/`halo` rects and the tick ring (the bezel stays), for the header, avatars, status card and pair page |

`rsvg-convert -w 180 -h 180 -b '#111315' icon.svg -o apple-touch-icon.png`

Replace the current placeholder `assets/icon.svg` (cyan rounded square with a "G"). It has `rx="14"`, which iOS would turn into white corners, and it doesn't match this palette.

---

## 6. Implementation checklist (QA at 414×896)

- [ ] `scrollWidth <= 414` on Talk (both stages, text mode with the keyboard open), Lights (Wheel open), School, Memory (all segments), Pair.
- [ ] Every interactive element measures ≥ 44×44 hit area (check chips, header pill, swatches, ✦ buttons, history clear button).
- [ ] All inputs compute to `font-size ≥ 16px`. No focus zoom.
- [ ] The header is solid `#111315`, with no translucent top scrim. Status bar meta is `black`.
- [ ] The dock sits at `bottom: 22px` on iPhone 11 and is hidden while the keyboard is open. The content's last item is fully visible above it (`--dock-clear`).
- [ ] No black band at the bottom in standalone mode (`html` min-height rule + fixed shell).
- [ ] Core: every state in §3.2 can be reached through a debug panel (`?debug=core`), the rAF stops when idle or hidden, and mic denial gives a recoverable error.
- [ ] The Activity Pill's Stop works from every tab while speaking.
- [ ] Reduced motion works as described in §5.1.
- [ ] The icon PNGs are opaque, square and full-bleed. After any change, remind the user to delete and re-add the Home Screen icon.
- [ ] Provide `/iphone.html` (414×896 preview frame with notch/home-indicator simulation) for Mac testing, per the deploy playbook.
