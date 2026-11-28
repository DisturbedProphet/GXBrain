import { ArrowDown, ArrowUp, AudioLines, CalendarClock, CircleAlert, GraduationCap, History, Keyboard, Lightbulb, Megaphone, Mic, Paperclip, RotateCcw, Search, Square, Volume2, X } from 'lucide-react';
import { Fragment, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import Markdown from 'react-markdown';
import { ApertureCore, type CoreState } from '../components/ApertureCore';
import { Emblem, MeterBars } from '../components/Header';
import { ToolPill, type TalkTool } from '../components/ToolPill';
import type { AudioMeter } from '../lib/audio';
import type { ChatMessage } from '../lib/types';

export interface TalkMessage extends ChatMessage {
  tools?: TalkTool[];
  problem?: string;
  stopped?: boolean;
}

export interface TalkContext {
  label: string;
  prompt: string;
}

interface Props {
  viewRef: RefObject<HTMLElement | null>;
  active: boolean;
  messages: TalkMessage[];
  composer: string;
  setComposer: (value: string) => void;
  textMode: boolean;
  setTextMode: (enabled: boolean) => void;
  focusSequence: number;
  context: TalkContext | null;
  clearContext: () => void;
  phase: CoreState;
  phaseLabel: string;
  holding: boolean;
  sample: () => AudioMeter | undefined;
  unlock: () => void;
  tapCore: () => void;
  holdCore: () => void;
  releaseCore: (cancel: boolean) => void;
  cancelThreshold: () => void;
  onSend: (text: string) => void;
  onStop: () => void;
  onRetry: (id: string) => void;
  onPlayback: (message: TalkMessage) => void;
  playbackId: string | null;
  playedIds: ReadonlySet<string>;
  nextGlance?: { label: string; meta: string } | null;
  voiceLabel?: string;
  onOpenSchool?: () => void;
  onLights: () => void;
  onHistory: () => void;
  onScroll: (scrolled: boolean) => void;
}

const shortcuts = [
  { label: 'Lights', Icon: Lightbulb, action: 'lights', value: '' },
  { label: "What's due?", Icon: CalendarClock, action: 'send', value: "What's due in the next 7 days?" },
  { label: 'Grades', Icon: GraduationCap, action: 'send', value: 'How are my grades?' },
  { label: 'Search', Icon: Search, action: 'compose', value: 'Search the web for ' },
  { label: 'Announcements', Icon: Megaphone, action: 'send', value: 'Any new announcements?' },
] as const;

export function formatVoiceLabel(id: string) {
  const chirp = /^[a-z]{2}-([A-Z]{2})-Chirp3-HD-([A-Za-z]+)$/.exec(id);
  if (chirp) {
    const [, region, name] = chirp;
    const accent = region === 'GB' ? 'UK' : region;
    return `Chirp 3 · ${name}${region === 'US' ? '' : ` (${accent})`}`;
  }
  return id.split(',').map(part => {
    const [voice, weight] = part.trim().split(':');
    const name = /^[a-z]{2}_/.test(voice)
      ? voice.slice(3).replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase())
      : voice;
    return weight ? `${name} ${weight}%` : name;
  }).join(' · ');
}

function greeting() {
  const hour = new Date().getHours();
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

function MessageBody({ message, latest }: { message: TalkMessage; latest: boolean }) {
  let start = 0;
  const parts = (message.tools ?? []).map((tool) => {
    const body = message.text.slice(start, tool.offset);
    start = tool.offset;
    return <Fragment key={tool.id}>{body && <Markdown>{body}</Markdown>}<ToolPill tool={tool} /></Fragment>;
  });
  return <div className="message-copy" aria-live={latest ? 'polite' : undefined}>
    {parts}
    {message.text.slice(start) && <Markdown>{message.text.slice(start)}</Markdown>}
    {message.streaming && <span className="stream-caret" aria-hidden="true" />}
    {message.stopped && <p className="message-stopped">Stopped</p>}
  </div>;
}

export function TalkView(props: Props) {
  const { messages, textMode, phase, active, viewRef } = props;
  const docked = messages.length > 0;
  const busy = phase === 'thinking' || phase === 'tool' || phase === 'speaking';
  const hideChips = busy || phase === 'listening';
  const feed = useRef<HTMLDivElement>(null);
  const deck = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [debugState, setDebugState] = useState<CoreState | ''>('');
  const debug = new URLSearchParams(location.search).get('debug') === 'core';

  useLayoutEffect(() => {
    if (!active) return;
    if (pinned.current && viewRef.current) viewRef.current.scrollTop = viewRef.current.scrollHeight;
    else if (docked) setShowJump(true);
  }, [active, messages, docked, viewRef]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    const panel = deck.current;
    if (!view || !panel) return;
    function measure() {
      if (!view?.clientHeight || !panel) return;
      view.style.setProperty('--deck-height', `${panel.offsetHeight}px`);
      if (pinned.current) view.scrollTop = view.scrollHeight;
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    if (feed.current) observer.observe(feed.current);
    return () => observer.disconnect();
  }, [active, docked, textMode, viewRef]);

  useLayoutEffect(() => {
    const input = composerInput.current;
    if (!input || !active || !textMode) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [active, textMode, props.focusSequence]);

  useLayoutEffect(() => {
    const input = composerInput.current;
    if (!input) return;
    input.style.height = '48px';
    input.style.height = `${Math.min(132, input.scrollHeight + 2)}px`;
  }, [props.composer, textMode]);

  function openComposer(value?: string) {
    flushSync(() => {
      if (value !== undefined) props.setComposer(value);
      props.setTextMode(true);
    });
    composerInput.current?.focus();
  }

  function scroll() {
    const view = viewRef.current;
    if (!view) return;
    pinned.current = view.scrollHeight - view.clientHeight - view.scrollTop < 80;
    if (pinned.current) setShowJump(false);
    props.onScroll(view.scrollTop > 4);
  }

  function submit() {
    if (busy) props.onStop();
    else if (props.composer.trim()) props.onSend(props.composer);
  }

  const chips = (
    <div className="shortcut-list" inert={hideChips || textMode}>
      {shortcuts.map(({ label, Icon, action, value }) =>
        <button className="chip" key={label} onClick={() => {
          if (action === 'lights') props.onLights();
          else if (action === 'compose') openComposer(value);
          else props.onSend(value);
        }}><Icon size={16} />{label}</button>)}
    </div>
  );

  const core = <ApertureCore state={debugState || phase} docked={docked} hold={props.holding}
    label={debugState || props.phaseLabel} sample={props.sample} onUnlock={props.unlock} onTap={props.tapCore}
    onHold={props.holdCore} onRelease={props.releaseCore} onCancelThreshold={props.cancelThreshold} />;

  return (
    <div className="talk-panel" hidden={!active} data-stage={docked ? 'docked' : 'hero'} data-input={textMode ? 'text' : 'voice'}>
      <section id="talk" ref={viewRef} role="tabpanel" aria-labelledby="tab-talk" className="view talk-view"
        data-stage={docked ? 'docked' : 'hero'} data-input={textMode ? 'text' : 'voice'} onScroll={scroll} tabIndex={0}>
        {!docked ? <div className="talk-hero">
          <div className="talk-greeting">
            <h1>{greeting()}</h1>
            <p>{props.voiceLabel ? formatVoiceLabel(props.voiceLabel) : 'Ask anything, or try a shortcut.'}</p>
            {props.nextGlance && <button type="button" className="glance-pill" onClick={props.onOpenSchool}>
              <span className="glance-dot" aria-hidden="true" />
              <span className="glance-text">{props.nextGlance.label}</span>
              <span className="glance-meta">{props.nextGlance.meta}</span>
            </button>}
          </div>
          {!textMode && <><div className="hero-core">{core}</div>
            <div className="shortcut-tray" data-hidden={hideChips || undefined}>{chips}</div>
            <button className="ice-ghost type-instead" onClick={() => openComposer()}><Keyboard size={16} />Type instead</button>
          </>}
        </div> : <div className="feed" ref={feed}>
          {messages.map((message, index) => {
            const when = new Date(message.at);
            const day = when.toDateString();
            const newDay = index === 0 || new Date(messages[index - 1].at).toDateString() !== day;
            return <Fragment key={message.id}>
              {newDay && <div className="day-separator">{day === new Date().toDateString() ? 'Today' : when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</div>}
              {message.role === 'user' ? <div className="user-turn">{message.mode === 'voice' && <AudioLines size={14} />}{message.text}</div>
                : <article className="assistant-turn">
                  <div className="message-meta">
                    <Emblem size={20} /><span>GXBrain</span><time dateTime={message.at}>· {when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time>
                    {message.text && !message.streaming && <button className="playback-btn" onClick={() => props.onPlayback(message)}
                      aria-label={props.playbackId === message.id ? 'Stop playback' : props.playedIds.has(message.id) ? 'Replay response' : 'Play response'}>
                      {props.playbackId === message.id ? <MeterBars /> : props.playedIds.has(message.id) ? <RotateCcw size={16} /> : <Volume2 size={16} />}
                    </button>}
                  </div>
                  <MessageBody message={message} latest={index === messages.length - 1} />
                  {message.problem && <div className="turn-error" role="alert">
                    <CircleAlert size={18} /><span>{message.problem}</span>
                    <button className="ice-ghost" onClick={() => props.onRetry(message.id)}>Retry</button>
                  </div>}
                </article>}
            </Fragment>;
          })}
        </div>}
      </section>

      {(docked || textMode) && <div className="talk-deck" ref={deck}>
        {showJump && <button className="jump-new" onClick={() => {
          pinned.current = true;
          viewRef.current?.scrollTo({ top: viewRef.current.scrollHeight, behavior: 'smooth' });
          setShowJump(false);
        }}><ArrowDown size={15} />New</button>}
        {textMode ?
          <div className="text-deck">
            {props.context && <div className="context-chip"><Paperclip size={16} /><span>About: {props.context.label}</span>
              <button className="icon-btn" onClick={props.clearContext} aria-label="Remove context"><X size={16} /></button>
            </div>}
            <div className="composer-row">
              <button className="mini-lens" aria-label="Switch to voice and listen" onClick={() => {
                props.unlock();
                props.setTextMode(false);
                props.tapCore();
              }}><Mic size={20} /></button>
              <div className="composer-field">
                <textarea ref={composerInput} value={props.composer} aria-label="Message GXBrain" placeholder="Message GXBrain"
                  enterKeyHint="send" rows={1} onChange={(event) => props.setComposer(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      submit();
                    }
                  }} />
                <button className="composer-send" disabled={!busy && !props.composer.trim()} onClick={submit}
                  aria-label={busy ? 'Stop response' : 'Send message'}>
                  {busy ? <Square size={16} fill="currentColor" /> : <ArrowUp size={20} />}
                </button>
              </div>
            </div>
          </div> :
          <>
            <div className="shortcut-tray" data-hidden={hideChips || undefined}>{chips}</div>
            <div className="core-row">
              <button className="icon-btn deck-side" aria-label="Type a message" onClick={() => openComposer()}><Keyboard size={22} /></button>
              {core}
              {busy ? <button className="icon-btn deck-side" data-stop={phase === 'speaking' || undefined}
                aria-label={phase === 'speaking' ? 'Stop speech' : 'Cancel request'} onClick={props.onStop}>
                {phase === 'speaking' ? <Square size={16} fill="currentColor" /> : <X size={22} />}
              </button> : <button className="icon-btn deck-side" aria-label="Conversation history" onClick={props.onHistory}><History size={22} /></button>}
            </div>
          </>}
      </div>}
      {textMode && (phase === 'speaking' || phase === 'listening') && <div className="background-core" aria-hidden="true" inert>{core}</div>}
      {debug && <label className="core-debug">Core state <select value={debugState} onChange={(event) => setDebugState(event.target.value as CoreState | '')}>
        <option value="">Live</option>
        {(['idle', 'arming', 'listening', 'thinking', 'tool', 'speaking', 'error', 'disabled'] as const).map((state) =>
          <option key={state} value={state}>{state}</option>)}
      </select></label>}
    </div>
  );
}
