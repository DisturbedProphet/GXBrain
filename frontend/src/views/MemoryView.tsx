import { Fragment, useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { Activity, Bluetooth, Brain, Check, ChevronDown, CircleX, Download, Eye, EyeOff, History, Play, Plus, RefreshCw, Search, ShieldCheck, Square, Trash2, Upload } from 'lucide-react';
import {
  addKnowledge, clearAllHistory, deleteHistoryTurn, deleteKnowledge, fetchHistory,
  fetchKnowledge, fetchSettings, fetchStatus, fetchVoices, patchSettings, synthesizeTts, unlockSealedSecrets,
} from '../lib/api';
import { CHIRP3_VOICES, resolveChirp3Voice, synthesizeChirp3, testChirpTtsKey } from '../lib/chirpTts';
import { normalizeFolUrl, testFolConnection } from '../lib/folClient';
import { testGeminiKey } from '../lib/geminiAgent';
import { DEFAULT_GEMINI_MODEL, DEFAULT_PERSONA, GEMINI_MODELS, isStaticMode } from '../lib/staticConfig';
import { lightTransport } from '../lib/keepsmile';
import { useVault, vault } from '../lib/vault';
import type { HistoryTurn, SettingsData, SystemStatus, VaultHistoryTurn, VoiceInfo } from '../lib/types';
import '../styles/views.css';

export interface MemoryViewProps {
  initialSection?: 'Status' | 'History';
  onCredentialsChanged: () => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
  onVoiceChanged?: (voice: string, speed: number) => void;
  mustUnlock: boolean;
  onOpenVault: () => void;
  onLockVault: () => void;
  onSecretsUnlocked: () => void;
}

interface MemoryDataProps {
  onToast: MemoryViewProps['onToast'];
  encrypted: boolean;
}

const tabs = ['Facts', 'History', 'Voice', 'Status'] as const;
type Segment = typeof tabs[number];
const nowFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const speedMin = 0.75;
const speedMax = 1.35;
const speedText = (speed: number) => `${speed.toFixed(2)}×`;

function initialTab(): Segment {
  if (isStaticMode()) return 'Facts';
  try {
    const saved = localStorage.getItem('gxbrain.memory.segment');
    return tabs.find(tab => tab === saved) ?? 'Facts';
  } catch {
    return 'Facts';
  }
}

function LoadError({ message, retry }: { message: string; retry: () => void }) {
  return <div className="gxv-card gxv-stack" role="alert">
    <p>{message}</p><button className="gxv-button" onClick={retry}><RefreshCw size={16} /> Retry</button>
  </div>;
}

function Facts({ onToast, encrypted }: MemoryDataProps) {
  useVault();
  const [legacyFacts, setFacts] = useState<string[]>();
  const facts = encrypted ? vault.getFacts() : legacyFacts;
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<string>();
  const [editDraft, setEditDraft] = useState('');
  const [revealed, setRevealed] = useState<string>();
  const [added, setAdded] = useState<string>();
  const [deleted, setDeleted] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const lifecycle = useRef(0);
  const writing = useRef(false);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touch = useRef<{ fact: string; x: number; y: number } | undefined>(undefined);

  async function load() {
    const at = lifecycle.current;
    setFailed(false);
    try {
      const result = await fetchKnowledge();
      if (at === lifecycle.current) setFacts(result.facts);
    } catch {
      if (at === lifecycle.current) setFailed(true);
    }
  }

  useEffect(() => {
    if (!encrypted) void load();
    return () => {
      lifecycle.current++;
      clearTimeout(undoTimer.current);
    };
  }, [encrypted]);

  async function save(value: string, previous?: string) {
    const fact = value.trim().replace(/^[-*+]\s+/, '').replace(/\s+/g, ' ');
    if (!fact || writing.current || !facts) return;
    if (previous === fact) {
      setEditing(undefined);
      return;
    }
    if (facts.some(item => item.toLowerCase() === fact.toLowerCase())) {
      onToast('That fact is already saved');
      return;
    }
    const at = lifecycle.current;
    writing.current = true;
    setBusy(true);
    try {
      if (encrypted) {
        if (previous) await vault.replaceFact(previous, fact);
        else await vault.addFact(fact);
      } else {
        const inserted = await addKnowledge(fact);
        if (!inserted.ok || !inserted.facts.includes(fact)) throw new Error('Fact could not be saved');
        if (at === lifecycle.current) setFacts(inserted.facts);
        if (previous) {
          const removed = await deleteKnowledge(previous);
          if (!removed.ok) throw new Error('The original fact could not be removed');
          if (at === lifecycle.current) setFacts(removed.facts);
        }
      }
      if (at !== lifecycle.current) return;
      setAdded(fact);
      setEditing(undefined);
      if (!previous) setDraft('');
      if (deleted === fact) setDeleted(undefined);
      onToast(previous ? 'Fact updated' : 'Fact saved');
    } catch {
      if (at === lifecycle.current) onToast(previous ? "Couldn't finish updating the fact" : "Couldn't save the fact", 'error');
    } finally {
      writing.current = false;
      if (at === lifecycle.current) setBusy(false);
    }
  }

  async function remove(fact: string) {
    if (writing.current) return;
    const at = lifecycle.current;
    writing.current = true;
    setBusy(true);
    try {
      if (encrypted) await vault.deleteFact(fact);
      else {
        const result = await deleteKnowledge(fact);
        if (!result.ok) throw new Error('Fact could not be deleted');
        if (at === lifecycle.current) setFacts(result.facts);
      }
      if (at !== lifecycle.current) return;
      setRevealed(undefined);
      setDeleted(fact);
      clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setDeleted(undefined), 5000);
      onToast('Fact deleted');
    } catch {
      if (at === lifecycle.current) onToast("Couldn't delete the fact", 'error');
    } finally {
      writing.current = false;
      if (at === lifecycle.current) setBusy(false);
    }
  }

  return <div className="gxv-stack">
    <form className="gxv-input-row gxv-fact-form" onSubmit={event => {
      event.preventDefault();
      void save(draft);
    }}>
      <input value={draft} aria-label="New fact" placeholder="Teach GXBrain something…" maxLength={16000} onChange={event => setDraft(event.target.value)} />
      <button className="gxv-button gxv-primary" disabled={!facts || !draft.trim() || busy}><Plus size={18} /> Add</button>
    </form>
    {failed ? <LoadError message="Couldn’t load facts." retry={load} /> : !facts ? <p role="status" className="gxv-muted">Loading facts…</p> : <>
      <p className="gxv-caption">{facts.length} {facts.length === 1 ? 'fact' : 'facts'} · GXBrain uses these in every conversation</p>
      {deleted && <div className="gxv-section-head gxv-card">
        <span role="status">Fact deleted</span><button className="gxv-button" disabled={busy} onClick={() => save(deleted)}>Undo</button>
      </div>}
      {facts.length ? <div className="gxv-card gxv-list">
        {[...facts].reverse().map((fact, index) => <div className="gxv-list-row gxv-fact-row" key={`${fact}-${index}`}
          data-added={added === fact} data-revealed={revealed === fact}
          onTouchStart={event => {
            const start = event.touches[0];
            if (editing !== fact) touch.current = { fact, x: start.clientX, y: start.clientY };
          }}
          onTouchEnd={event => {
            const start = touch.current;
            touch.current = undefined;
            if (!start || start.fact !== fact) return;
            const end = event.changedTouches[0];
            const dx = start.x - end.clientX;
            if (Math.abs(dx) < Math.abs(start.y - end.clientY)) return;
            if (dx > event.currentTarget.clientWidth * 0.6) void remove(fact);
            else if (dx > 44) setRevealed(fact);
            else if (dx < -44) setRevealed(undefined);
          }} onTouchCancel={() => { touch.current = undefined; }}>
          {editing === fact ? <form className="gxv-stack gxv-edit-fact" onSubmit={event => {
            event.preventDefault();
            void save(editDraft, fact);
          }}>
            <textarea aria-label="Edit fact" value={editDraft} rows={2} autoFocus onChange={event => setEditDraft(event.target.value)} />
            <div className="gxv-inline">
              <button className="gxv-button" disabled={busy || !editDraft.trim()}>Save</button>
              <button type="button" className="gxv-button" disabled={busy} onClick={() => setEditing(undefined)}>Cancel</button>
            </div>
          </form> : <>
            <button className="gxv-fact-text" aria-label={`Edit fact: ${fact}`} onClick={() => {
              if (revealed) setRevealed(undefined);
              else {
                setEditing(fact);
                setEditDraft(fact);
              }
            }}>{fact}</button>
            <button className="gxv-icon-button gxv-delete" aria-label={`Delete fact: ${fact}`} disabled={busy}
              onClick={() => remove(fact)}><Trash2 size={18} />{revealed === fact && 'Delete'}</button>
          </>}
        </div>)}
      </div> : <div className="gxv-empty"><span className="gxv-empty-icon"><Brain /></span><h2>No saved facts</h2><p>Add a fact for GXBrain to remember.</p></div>}
    </>}
  </div>;
}

function historyGroup(stamp: number) {
  if (!Number.isFinite(stamp)) return 'Date unavailable';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const week = new Date(today);
  week.setDate(today.getDate() - (today.getDay() + 6) % 7);
  if (stamp >= +today) return 'Today';
  if (stamp >= +yesterday) return 'Yesterday';
  if (stamp >= +week) return 'This week';
  return monthFormat.format(stamp);
}

function Highlight({ text, query }: { text: string; query: string }) {
  const term = query.trim();
  if (!term) return text;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${escaped})`, 'gi')).map((piece, index) =>
    index % 2 ? <mark key={index}>{piece}</mark> : <Fragment key={index}>{piece}</Fragment>);
}

type DisplayTurn = HistoryTurn | VaultHistoryTurn;

function ConversationHistory({ onToast, encrypted }: MemoryDataProps) {
  useVault();
  const [query, setQuery] = useState('');
  const [legacyTurns, setTurns] = useState<HistoryTurn[]>();
  const turns = encrypted ? vault.getHistory(query) : legacyTurns;
  const [loading, setLoading] = useState(!encrypted);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState<DisplayTurn['id']>();
  const dialog = useRef<HTMLDialogElement>(null);
  const lifecycle = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => () => { lifecycle.current++; }, []);

  useEffect(() => {
    if (encrypted) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    const delay = setTimeout(async () => {
      try {
        const result = await fetchHistory(query);
        if (active) setTurns(result.turns);
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) setLoading(false);
      }
    }, query.trim() ? 200 : 0);
    return () => {
      active = false;
      clearTimeout(delay);
    };
  }, [query, refresh, encrypted]);

  async function remove(id?: DisplayTurn['id']) {
    if (busy) return;
    const at = lifecycle.current;
    setBusy(true);
    try {
      if (encrypted) {
        if (id === undefined) await vault.clearHistory();
        else await vault.deleteHistoryTurn(String(id));
      } else {
        const result = id === undefined ? await clearAllHistory() : await deleteHistoryTurn(Number(id));
        if (!result.ok) throw new Error('Deletion failed');
      }
      if (at !== lifecycle.current) return;
      if (id === undefined) {
        dialog.current?.close();
        setTurns([]);
      } else setTurns(items => items?.filter(item => item.id !== id));
      setExpanded(undefined);
      setRefresh(value => value + 1);
      onToast(id === undefined ? 'History cleared' : 'Conversation turn deleted');
    } catch {
      if (at === lifecycle.current) onToast("Couldn't delete history", 'error');
    } finally {
      if (at === lifecycle.current) setBusy(false);
    }
  }

  const groups = new Map<string, DisplayTurn[]>();
  for (const turn of [...(turns ?? [])].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))) {
    const group = historyGroup(Date.parse(turn.at));
    const rows = groups.get(group);
    if (rows) rows.push(turn);
    else groups.set(group, [turn]);
  }

  return <div className="gxv-stack">
    <div className="gxv-history-bar">
      <Search size={19} className="gxv-search-icon" />
      <input ref={input} type="search" value={query} aria-label="Search history" placeholder="Search history"
        onChange={event => { setQuery(event.target.value); setExpanded(undefined); }} />
      {query && <button className="gxv-icon-button" aria-label="Clear search" onClick={() => {
        setQuery('');
        input.current?.focus();
      }}><CircleX size={18} /></button>}
    </div>
    <div className="gxv-section-head">
      <h2>Conversation history</h2>
      <button className="gxv-button gxv-delete" disabled={busy || (!query && turns?.length === 0 && !failed)}
        onClick={() => dialog.current?.showModal()}><Trash2 size={16} /> Clear all</button>
    </div>
    {loading ? <p role="status" className="gxv-muted">Loading history…</p>
      : failed ? <LoadError message="Couldn’t load conversation history." retry={() => setRefresh(value => value + 1)} />
        : !groups.size ? <div className="gxv-empty"><span className="gxv-empty-icon"><History /></span>
          <h3>{query.trim() ? `No conversations match “${query.trim()}”.` : 'No conversations yet'}</h3></div>
          : [...groups.entries()].map(([group, items]) => <section key={group}>
            <h3 className="gxv-caption">{group}</h3>
            <div className="gxv-stack">
              {items.map(turn => {
                const open = expanded === turn.id;
                const stamp = Date.parse(turn.at);
                return <article className="gxv-card gxv-history-card" key={turn.id}>
                  <div className="gxv-detail-row">
                    <button className="gxv-history-summary gxv-spacer" aria-expanded={open}
                      onClick={() => setExpanded(open ? undefined : turn.id)}>
                      <span className="gxv-history-title"><strong className={open ? undefined : 'gxv-ellipsis'}><Highlight text={turn.user_text} query={query} /></strong>
                        {Number.isFinite(stamp) && <time dateTime={turn.at} className="gxv-caption">{nowFormat.format(stamp)}</time>}</span>
                      <span className={open ? 'gxv-reader-copy gxv-muted' : 'gxv-clamp-two gxv-muted'}><Highlight text={turn.assistant_text} query={query} /></span>
                    </button>
                    <button className="gxv-icon-button gxv-delete" aria-label={`Delete turn ${turn.id}`}
                      disabled={busy} onClick={() => remove(turn.id)}><Trash2 size={17} /></button>
                  </div>
                  {turn.tools?.length > 0 && <div className="gxv-wrap">
                    {turn.tools.map((tool, index) => <span className="gxv-badge" key={`${tool.name}-${index}`}
                      data-tone={tool.ok === false ? 'error' : undefined} title={tool.summary}>{tool.name.replace(/_/g, ' ')}</span>)}
                  </div>}
                </article>;
              })}
            </div>
          </section>)}
    <dialog ref={dialog} className="gxv-confirm" aria-labelledby="gxv-clear-title"
      onCancel={event => { if (busy) event.preventDefault(); }}>
      <div className="gxv-stack">
        <h2 id="gxv-clear-title">Clear all history?</h2>
        <p>This permanently deletes all saved conversation turns.</p>
        <div className="gxv-inline">
          <button className="gxv-button" autoFocus disabled={busy} onClick={() => dialog.current?.close()}>Cancel</button>
          <button className="gxv-button gxv-delete-confirm" disabled={busy} onClick={() => remove()}>{busy ? 'Clearing…' : 'Clear all history'}</button>
        </div>
      </div>
    </dialog>
  </div>;
}

function VoiceSettings({ onToast, onVoiceChanged, encrypted }: MemoryDataProps & Pick<MemoryViewProps, 'onVoiceChanged'>) {
  const staticMode = isStaticMode();
  const [settings, setSettings] = useState<SettingsData>();
  const [voices, setVoices] = useState<VoiceInfo[]>([]);
  const [accent, setAccent] = useState('');
  const [gender, setGender] = useState('');
  const [speed, setSpeed] = useState(1);
  const [persona, setPersona] = useState('');
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [playing, setPlaying] = useState<{ voice: string; loading: boolean }>();
  const lifecycle = useRef(0);
  const audio = useRef<AudioContext | undefined>(undefined);
  const savingRef = useRef(false);
  const previewRequest = useRef<AbortController | null>(null);

  async function load() {
    const at = lifecycle.current;
    setFailed(false);
    try {
      const [stored, catalog] = staticMode
        ? [vault.getSettings(), CHIRP3_VOICES] as const
        : await Promise.all([encrypted ? vault.getSettings() : fetchSettings(), fetchVoices().then(result => result.voices)]);
      const preferences = staticMode
        ? { ...stored, kokoro_voice: resolveChirp3Voice(stored.kokoro_voice), persona: stored.persona.trim() || DEFAULT_PERSONA }
        : stored;
      if (at !== lifecycle.current) return;
      setSettings(preferences);
      setVoices(catalog);
      setSpeed(preferences.kokoro_speed);
      setPersona(preferences.persona);
    } catch {
      if (at === lifecycle.current) setFailed(true);
    }
  }

  function stopAudio() {
    previewRequest.current?.abort();
    previewRequest.current = null;
    const context = audio.current;
    audio.current = undefined;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }

  useEffect(() => {
    void load();
    const view = document.getElementById('gxv-memory-panel-Voice')?.closest('.view');
    const stopIfHidden = () => {
      if (document.hidden || view?.hasAttribute('hidden')) {
        stopAudio();
        setPlaying(undefined);
      }
    };
    const observer = view ? new MutationObserver(stopIfHidden) : undefined;
    if (view) observer?.observe(view, { attributes: true, attributeFilter: ['hidden'] });
    document.addEventListener('visibilitychange', stopIfHidden);
    return () => {
      lifecycle.current++;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', stopIfHidden);
      stopAudio();
    };
  }, []);

  async function save(patch: Partial<SettingsData>, message?: string) {
    if (!settings || savingRef.current) return;
    const at = lifecycle.current;
    savingRef.current = true;
    setSaving(true);
    try {
      const updated = await (encrypted ? vault.updateSettings(patch) : patchSettings(patch));
      if (patch.kokoro_voice !== undefined || patch.kokoro_speed !== undefined) {
        onVoiceChanged?.(updated.kokoro_voice, updated.kokoro_speed);
      }
      if (at !== lifecycle.current) return;
      setSettings(staticMode ? {
        ...updated, kokoro_voice: resolveChirp3Voice(updated.kokoro_voice), persona: updated.persona.trim() || DEFAULT_PERSONA,
      } : updated);
      if (patch.kokoro_speed !== undefined) setSpeed(updated.kokoro_speed);
      if (message) onToast(message);
    } catch {
      if (at !== lifecycle.current) return;
      if (patch.kokoro_speed !== undefined) setSpeed(settings.kokoro_speed);
      onToast("Couldn't save voice settings", 'error');
    } finally {
      savingRef.current = false;
      if (at === lifecycle.current) setSaving(false);
    }
  }

  async function sample(voice: string) {
    const toggleOff = playing?.voice === voice;
    stopAudio();
    if (toggleOff) {
      setPlaying(undefined);
      return;
    }
    const { gcpTtsApiKey } = vault.getCredentials();
    if (staticMode && !gcpTtsApiKey.trim()) {
      onToast('Add your Google Cloud TTS key in Status to preview Chirp 3 voices', 'error');
      return;
    }
    const controller = new AbortController();
    previewRequest.current = controller;
    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      audio.current = context;
      setPlaying({ voice, loading: true });
      // Unlock Safari audio while the click still has user activation.
      const resume = context.resume();
      const text = "Hi, I'm GXBrain. Here's how I sound.";
      const synthesis = staticMode ? synthesizeChirp3(text, {
        apiKey: gcpTtsApiKey, voice, speed, signal: controller.signal,
      }).then(result => result.buffer) : synthesizeTts(text, voice, speed);
      const [, bytes] = await Promise.all([resume, synthesis]);
      if (audio.current !== context) return;
      const buffer = await context.decodeAudioData(bytes);
      if (audio.current !== context) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (audio.current !== context) return;
        stopAudio();
        setPlaying(undefined);
      };
      source.start();
      setPlaying({ voice, loading: false });
    } catch (error) {
      if (controller.signal.aborted || (context && audio.current !== context)) return;
      stopAudio();
      setPlaying(undefined);
      onToast(staticMode && error instanceof Error ? error.message : "Couldn't play the voice preview", 'error');
    }
  }

  if (failed) return <LoadError message="Couldn’t load voice settings." retry={load} />;
  if (!settings) return <p role="status" className="gxv-muted">Loading voice settings…</p>;

  const accents = [...new Set(voices.map(voice => voice.accent))].filter(Boolean).sort();
  const genders = [...new Set(voices.map(voice => voice.gender))].filter(Boolean).sort();
  const filtered = voices.filter(voice => (!accent || voice.accent === accent) && (!gender || voice.gender === gender));
  const selectedPreview = playing?.voice === settings.kokoro_voice;

  function commitSpeed(value: number) {
    if (value !== settings?.kokoro_speed) void save({ kokoro_speed: value });
  }

  function savePersona(value: string) {
    setPersona(value);
    void save({ persona: value }, value === DEFAULT_PERSONA ? 'Default persona restored' : 'Persona saved');
  }

  return <div className="gxv-stack">
    {staticMode && <GeminiModelPicker onToast={onToast} />}
    <section>
      <h2>{staticMode ? 'Chirp 3: HD voices' : 'Kokoro voices'}</h2>
      {staticMode && <p className="gxv-caption">1M free chars/mo via Google Cloud TTS</p>}
      <div className="gxv-voice-filters">
        <div className="gxv-select">
          <select aria-label="Filter voices by accent" value={accent} onChange={event => setAccent(event.target.value)}>
            <option value="">All accents</option>
            {accents.map(item => <option key={item}>{item}</option>)}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </div>
        <div className="gxv-select">
          <select aria-label="Filter voices by gender" value={gender} onChange={event => setGender(event.target.value)}>
            <option value="">All genders</option>
            {genders.map(item => <option key={item} value={item}>{item.charAt(0).toUpperCase() + item.slice(1)}</option>)}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </div>
      </div>
      <div className="gxv-card gxv-list">
        {filtered.length ? filtered.map(voice => {
          const active = settings.kokoro_voice === voice.id;
          const previewing = playing?.voice === voice.id;
          return <div className="gxv-list-row gxv-voice-row" data-selected={active} key={voice.id}>
            <button className="gxv-voice-select gxv-spacer" aria-pressed={active} aria-label={`Select ${voice.name}`}
              disabled={saving} onClick={() => { if (!active) void save({ kokoro_voice: voice.id }, `Voice set to ${voice.name}`); }}>
              <span>
                <strong>{voice.name}</strong>
                <span className="gxv-wrap gxv-caption">
                  {!staticMode && <span className="gxv-mono">{voice.id.includes(',')
                    ? voice.id.split(',').map(part => {
                        const [vid, w] = part.split(':');
                        const label = vid.includes('_') ? vid.slice(3).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : vid;
                        return w ? `${label} ${w}%` : label;
                      }).join(' · ')
                    : voice.id}</span>}
                  <span className="gxv-badge">{[voice.accent, voice.gender].filter(Boolean).join(' · ')}</span>
                </span>
              </span>
              <span className="gxv-radio">{active && <Check size={15} />}</span>
            </button>
            <button className="gxv-icon-button" aria-label={previewing ? `Stop ${voice.name} preview` : `Try ${voice.name}`} onClick={() => sample(voice.id)}>
              {previewing ? playing.loading ? <RefreshCw size={17} className="gxv-spin" /> : <Square size={15} /> : <Play size={17} />}
            </button>
          </div>;
        }) : <p className="gxv-list-row gxv-muted">No voices match these filters.</p>}
      </div>
    </section>
    <section className="gxv-card gxv-stack">
      <label className="gxv-slim-label">
        <span className="gxv-section-head"><strong>Speed</strong><output>{speedText(speed)}</output></span>
        <input type="range" className="gxv-slim-slider" min={speedMin} max={speedMax} step={0.05}
          value={speed} disabled={saving} aria-label="Voice speed" aria-valuetext={speedText(speed)}
          onChange={event => setSpeed(Number(event.currentTarget.value))}
          onPointerUp={event => commitSpeed(Number(event.currentTarget.value))}
          onPointerCancel={event => commitSpeed(Number(event.currentTarget.value))}
          onKeyUp={event => commitSpeed(Number(event.currentTarget.value))}
          onBlur={event => commitSpeed(Number(event.currentTarget.value))} />
      </label>
      <label className="gxv-switch-row">
        <span>Auto-speak</span>
        <input className="gxv-switch" type="checkbox" role="switch" checked={settings.auto_speak} {...{ switch: '' }}
          disabled={saving} onChange={event => { void save({ auto_speak: event.target.checked }); }} />
      </label>
      <button className="gxv-button gxv-primary" onClick={() => sample(settings.kokoro_voice)}>
        {selectedPreview ? <Square size={16} /> : <Play size={17} />}
        {selectedPreview ? playing.loading ? 'Stop loading preview' : 'Stop preview' : 'Try voice'}
      </button>
    </section>
    <form className="gxv-card gxv-stack" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      savePersona(staticMode ? persona.trim() || DEFAULT_PERSONA : persona);
    }}>
      <label htmlFor="gxv-persona"><strong>Persona</strong></label>
      <textarea id="gxv-persona" rows={5} value={persona} placeholder={staticMode ? DEFAULT_PERSONA : undefined}
        onChange={event => setPersona(event.target.value)} />
      <div className="gxv-wrap">
        <button className="gxv-button" disabled={saving || persona === settings.persona}>Save persona</button>
        {staticMode && (persona !== DEFAULT_PERSONA || settings.persona !== DEFAULT_PERSONA) &&
          <button type="button" className="gxv-button" disabled={saving} onClick={() => {
            if (settings.persona === DEFAULT_PERSONA) setPersona(DEFAULT_PERSONA);
            else savePersona(DEFAULT_PERSONA);
          }}>Reset to default</button>}
      </div>
    </form>
  </div>;
}

function GeminiModelPicker({ onToast }: Pick<MemoryViewProps, 'onToast'>) {
  useVault();
  const saved = vault.getCredentials().geminiModel || DEFAULT_GEMINI_MODEL;
  const known = GEMINI_MODELS.some(model => model.id === saved);
  const [custom, setCustom] = useState(!known);
  const [draft, setDraft] = useState(known ? '' : saved);
  const [saving, setSaving] = useState(false);

  async function save(model: string) {
    setSaving(true);
    try {
      await vault.updateCredentials({ geminiModel: model });
      setCustom(!GEMINI_MODELS.some(item => item.id === model));
      onToast('AI model saved');
    } catch {
      onToast('Couldn’t save the AI model', 'error');
    } finally {
      setSaving(false);
    }
  }

  return <form className="gxv-card gxv-stack" onSubmit={event => {
    event.preventDefault();
    if (!saving && draft.trim()) void save(draft.trim());
  }}>
    <label htmlFor="gxv-ai-model"><strong>AI Model</strong></label>
    <div className="gxv-select">
      <select id="gxv-ai-model" value={custom || !known ? 'custom' : saved} disabled={saving}
        onChange={event => {
          const value = event.target.value;
          if (value === 'custom') setCustom(true);
          else void save(value);
        }}>
        {GEMINI_MODELS.map(model => <option key={model.id} value={model.id}>{model.name} · {model.tag}</option>)}
        <option value="custom">Custom…</option>
      </select>
      <ChevronDown size={16} aria-hidden="true" />
    </div>
    {(custom || !known) && <>
      <label htmlFor="gxv-custom-model">Custom model ID</label>
      <div className="gxv-input-row">
        <input id="gxv-custom-model" value={draft} onChange={event => setDraft(event.target.value)}
          autoCapitalize="none" spellCheck={false} placeholder="gemini-…" required />
        <button className="gxv-button" disabled={saving || !draft.trim()}>Save</button>
      </div>
    </>}
  </form>;
}

function SecretInput({ id, label, value, onChange }: {
  id: string; label: string; value: string; onChange: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  return <>
    <label htmlFor={id}>{label}</label>
    <div className="gxv-input-row">
      <input id={id} type={visible ? 'text' : 'password'} value={value} onChange={event => onChange(event.target.value)}
        autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <button type="button" className="gxv-icon-button" aria-label={`${visible ? 'Hide' : 'Show'} ${label}`}
        onClick={() => setVisible(value => !value)}>
        {visible ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </div>
  </>;
}

type ConnectionCheck = { ok: boolean; error?: string };
type ConnectionField = 'geminiApiKey' | 'gcpTtsApiKey' | 'folUrl' | 'folToken';
type ConnectionTest = Exclude<ConnectionField, 'folToken'>;
type TestState = ConnectionCheck | 'pending';

function ApiConnections({ onToast, onCredentialsChanged }: Pick<MemoryViewProps, 'onToast' | 'onCredentialsChanged'>) {
  const [draft, setDraft] = useState(() => vault.getCredentials());
  const [tests, setTests] = useState<Partial<Record<ConnectionTest, TestState>>>({});
  const [saving, setSaving] = useState(false);
  const requests = useRef<Partial<Record<ConnectionTest, AbortController>>>({});

  useEffect(() => () => {
    for (const request of Object.values(requests.current)) request.abort();
  }, []);

  function change(field: ConnectionField, value: string) {
    const test = field === 'folToken' ? 'folUrl' : field;
    requests.current[test]?.abort();
    setTests(current => ({ ...current, [test]: undefined }));
    setDraft(current => ({ ...current, [field]: value }));
  }

  async function test(field: ConnectionTest, check: (signal: AbortSignal) => Promise<ConnectionCheck>) {
    requests.current[field]?.abort();
    const controller = new AbortController();
    requests.current[field] = controller;
    setTests(current => ({ ...current, [field]: 'pending' }));
    let result: ConnectionCheck;
    try {
      result = await check(controller.signal);
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : 'Connection failed.' };
    }
    if (controller.signal.aborted) return;
    delete requests.current[field];
    setTests(current => ({ ...current, [field]: result }));
  }

  function controls(field: ConnectionTest, label: string, enabled: boolean, check: (signal: AbortSignal) => Promise<ConnectionCheck>) {
    const result = tests[field];
    return <div className="gxv-wrap">
      <button type="button" className="gxv-button" aria-label={`Test ${label}`}
        disabled={!enabled || result === 'pending'} onClick={() => void test(field, check)}>
        {result === 'pending' ? 'Testing…' : 'Test'}
      </button>
      {result && result !== 'pending' && <span className="gxv-caption gxv-connection-result" role="status"
        data-tone={result.ok ? 'ok' : 'error'}>{result.ok ? '✓ Connected' : result.error || 'Connection failed.'}</span>}
    </div>;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const { geminiApiKey, gcpTtsApiKey, folUrl, folToken } = draft;
    setSaving(true);
    try {
      const saved = await vault.updateCredentials({
        geminiApiKey, gcpTtsApiKey, folUrl: folUrl.trim() ? normalizeFolUrl(folUrl) : '', folToken,
      });
      setDraft(saved);
      onCredentialsChanged();
      onToast('Keys saved in the vault');
    } catch (error) {
      onToast(error instanceof Error ? error.message : 'Couldn’t save keys', 'error');
    } finally {
      setSaving(false);
    }
  }

  return <form className="gxv-card gxv-stack gxv-connections" onSubmit={save} autoComplete="off">
    <div><h2>API &amp; Connections</h2><p className="gxv-caption">Encrypted in Vault</p></div>
    <fieldset disabled={saving}>
      <SecretInput id="gxv-gemini-key" label="Gemini API Key" value={draft.geminiApiKey}
        onChange={value => change('geminiApiKey', value)} />
      <div className="gxv-wrap">
        <a className="gxv-button" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Google AI Studio</a>
        {controls('geminiApiKey', 'Gemini API key', Boolean(draft.geminiApiKey.trim()),
          signal => testGeminiKey(draft.geminiApiKey, vault.getCredentials().geminiModel, signal))}
      </div>
    </fieldset>
    <fieldset disabled={saving}>
      <SecretInput id="gxv-chirp-key" label="Google Cloud TTS API Key" value={draft.gcpTtsApiKey}
        onChange={value => change('gcpTtsApiKey', value)} />
      <p className="gxv-caption">Chirp 3: HD · 1M free chars/mo</p>
      <div className="gxv-wrap">
        <a className="gxv-button" href="https://console.cloud.google.com/apis/library/texttospeech.googleapis.com"
          target="_blank" rel="noreferrer">Google Cloud Console</a>
        {controls('gcpTtsApiKey', 'Google Cloud TTS API key', Boolean(draft.gcpTtsApiKey.trim()),
          signal => testChirpTtsKey(draft.gcpTtsApiKey, signal))}
      </div>
    </fieldset>
    <fieldset disabled={saving}>
      <label htmlFor="gxv-fol-url">FanshaweOnline Server (Optional)</label>
      <input type="url" id="gxv-fol-url" value={draft.folUrl} placeholder="https://…"
        autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={event => change('folUrl', event.target.value)} />
      <SecretInput id="gxv-fol-token" label="Pairing Token" value={draft.folToken}
        onChange={value => change('folToken', value)} />
      {controls('folUrl', 'FanshaweOnline connection', Boolean(draft.folUrl.trim() && draft.folToken.trim()), signal => testFolConnection(draft, signal))}
    </fieldset>
    <button className="gxv-button gxv-primary" disabled={saving}>{saving ? 'Saving…' : 'Save keys'}</button>
  </form>;
}

function VaultBackup({ onToast, onImported }: Pick<MemoryViewProps, 'onToast'> & { onImported: () => void }) {
  const { phase } = useVault();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);

  async function exportBackup(credentialsOnly = false) {
    setBusy(true);
    try {
      const backup = await (credentialsOnly ? vault.exportCredentialsSeed() : vault.exportBackup());
      const json = JSON.stringify(backup);
      if (window.gxbrainNative?.shareVaultBackup) {
        await window.gxbrainNative.shareVaultBackup(json);
        return;
      }
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = credentialsOnly ? 'vault-seed.json' : `gxbrain-vault-${backup.exported_at.slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      onToast(error instanceof Error ? error.message : 'Couldn’t export the vault.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function loadSeed() {
    setBusy(true);
    try {
      await vault.loadBundledSeed();
      onImported();
      onToast('Shared keys seed loaded. Unlock with your global passphrase.');
    } catch (error) {
      onToast(error instanceof Error ? error.message : 'Couldn’t load the shared keys seed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function importBackup(selected: File) {
    setBusy(true);
    try {
      await vault.importBackup(JSON.parse(await selected.text()));
      setFile(undefined);
      onImported();
      onToast('Backup imported. Unlock it with its passphrase.');
    } catch (error) {
      onToast(error instanceof Error ? error.message : 'Couldn’t import the vault.', 'error');
    } finally {
      setBusy(false);
    }
  }

  return <section className="gxv-card gxv-stack">
    <div><h2>Encrypted Vault Backup</h2><p className="gxv-caption">Keep your passphrase to unlock the backup on another device.</p></div>
    <div className="gxv-wrap">
      <button type="button" className="gxv-button" disabled={busy || !['locked', 'unlocked'].includes(phase)}
        onClick={() => void exportBackup(false)}><Download size={16} /> Export .json</button>
      <button type="button" className="gxv-button" disabled={busy || phase !== 'unlocked'}
        onClick={() => void exportBackup(true)}><Download size={16} /> Export keys seed</button>
      <button type="button" className="gxv-button" disabled={busy || phase === 'checking'}
        onClick={() => fileInput.current?.click()}><Upload size={16} /> Import .json</button>
      <button type="button" className="gxv-button" disabled={busy || phase === 'checking'}
        onClick={() => void loadSeed()}><RefreshCw size={16} /> Load site seed</button>
      <input hidden ref={fileInput} type="file" accept="application/json,.json" aria-label="Choose encrypted vault backup"
        onChange={event => {
          setFile(event.target.files?.[0]);
          event.target.value = '';
        }} />
    </div>
    {file && <div className="gxv-stack">
      <p>Replace the vault on this device with <strong>{file.name}</strong>? Import requires the backup’s passphrase.</p>
      <div className="gxv-wrap">
        <button type="button" className="gxv-button gxv-primary" disabled={busy} onClick={() => void importBackup(file)}>
          {busy ? 'Importing…' : 'Replace vault'}
        </button>
        <button type="button" className="gxv-button" disabled={busy} onClick={() => setFile(undefined)}>Cancel</button>
      </div>
    </div>}
  </section>;
}

type StatusProps = Pick<MemoryViewProps, 'onOpenVault' | 'onLockVault' | 'onSecretsUnlocked' | 'onToast' | 'onCredentialsChanged'>;
type NativeBluetooth = Awaited<ReturnType<NonNullable<Window['gxbrainNative']>['bluetoothStatus']>>;

function ServiceStatus({ onOpenVault, onLockVault, onSecretsUnlocked, onToast, onCredentialsChanged }: StatusProps) {
  const staticMode = isStaticMode();
  const { phase } = useVault();
  const [transport, setTransport] = useState(() => lightTransport.getTransportInfo());
  const [bluetooth, setBluetooth] = useState<NativeBluetooth>();
  const [passphrase, setPassphrase] = useState('');
  const [secretError, setSecretError] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [status, setStatus] = useState<SystemStatus>();
  const [checked, setChecked] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  async function refresh() {
    const id = ++request.current;
    setLoading(true);
    setTransport(lightTransport.getTransportInfo());
    if (typeof window.gxbrainNative?.bluetoothStatus === 'function') {
      void window.gxbrainNative.bluetoothStatus().then(value => {
        if (id === request.current) setBluetooth(value);
      }).catch(() => {});
    }
    if (staticMode) {
      setLoading(false);
      return;
    }
    try {
      const result = await fetchStatus();
      if (id !== request.current) return;
      setStatus(result);
      setChecked(Date.now());
      setFailed(false);
    } catch {
      if (id === request.current) setFailed(true);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    const view = document.getElementById('gxv-memory-panel-Status')?.closest('.view');
    const poll = () => {
      if (!document.hidden && !view?.hasAttribute('hidden')) void refresh();
    };
    const observer = view ? new MutationObserver(poll) : undefined;
    if (view) observer?.observe(view, { attributes: true, attributeFilter: ['hidden'] });
    const timer = setInterval(poll, 30_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      request.current++;
      observer?.disconnect();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, []);

  async function unlockSecrets(event: FormEvent) {
    event.preventDefault();
    if (!passphrase || unlocking) return;
    setUnlocking(true);
    setSecretError('');
    try {
      const result = await unlockSealedSecrets(passphrase);
      if (!result.ok || !result.unlocked) throw new Error('Couldn’t unlock the sealed secrets.');
      setPassphrase('');
      onToast('Sealed secrets unlocked');
      onSecretsUnlocked();
      void refresh();
    } catch (error) {
      setSecretError(error instanceof Error ? error.message : 'Couldn’t unlock the sealed secrets.');
    } finally {
      setUnlocking(false);
    }
  }

  const vaultRow = <div className="gxv-security-row">
    <span className="gxv-security-badge" data-active={phase === 'unlocked'}><ShieldCheck size={19} aria-hidden="true" /></span>
    <div><strong>Zero-Knowledge E2EE Vault</strong>
      <p className="gxv-caption">{{ checking: 'Checking…', unavailable: 'Unavailable on this server', error: 'Couldn’t check vault', uninitialized: 'Ready to set up', locked: 'Locked', unlocked: 'Unlocked on this device' }[phase]}</p>
    </div>
    {phase !== 'checking' && phase !== 'unavailable' && <button className="gxv-button" onClick={phase === 'unlocked' ? onLockVault : onOpenVault}>
      {phase === 'unlocked' ? 'Lock Vault' : phase === 'uninitialized' ? 'Set Up' : 'Unlock Vault'}
    </button>}
  </div>;

  const bluetoothValue = transport.label
    + (transport.mode === 'web-ble' && transport.paired ? ' · Paired' : '')
    + (transport.mode === 'native' && bluetooth ? ({
      poweredOn: ` · ${bluetooth.connectedDevice ?? 'Ready'}`, poweredOff: ' · Off',
      unauthorized: ' · Permission needed', unsupported: ' · Unavailable', unknown: '',
    }[bluetooth.state]) : '');
  const bluetoothRow = <div className="gxv-security-row">
    <span className="gxv-security-badge"><Bluetooth size={19} aria-hidden="true" /></span>
    <div><strong>Phone Bluetooth</strong><p className="gxv-caption">{bluetoothValue}</p></div>
  </div>;

  if (staticMode) {
    const { geminiApiKey, geminiModel, gcpTtsApiKey, folUrl, folToken } = vault.getCredentials();
    const { kokoro_voice, kokoro_speed } = vault.getSettings();
    const voice = CHIRP3_VOICES.find(item => item.id === resolveChirp3Voice(kokoro_voice))?.name ?? resolveChirp3Voice(kokoro_voice).split('-').at(-1);
    const unlocked = phase === 'unlocked';
    const folConnected = Boolean(folUrl && folToken);
    const bluetoothReady = bluetooth?.state === 'poweredOn' || (transport.mode === 'web-ble' && transport.paired);
    return <div className="gxv-stack gxv-static-status">
      <section className="gxv-card gxv-security">{vaultRow}{bluetoothRow}</section>
      {unlocked && <ApiConnections onToast={onToast} onCredentialsChanged={onCredentialsChanged} />}
      <VaultBackup onToast={onToast} onImported={() => {
        onLockVault();
        onCredentialsChanged();
        onOpenVault();
      }} />
      <StatusRows rows={[
        { id: 'gemini', name: 'Gemini AI', tone: geminiApiKey ? 'ok' : 'warn',
          value: geminiApiKey ? geminiModel || DEFAULT_GEMINI_MODEL : 'Add API key' },
        { id: 'chirp', name: 'Chirp 3: HD TTS', tone: gcpTtsApiKey ? 'ok' : 'warn',
          value: gcpTtsApiKey ? `${voice} · ${speedText(kokoro_speed)}` : 'Add GCP TTS key' },
        { id: 'vault', name: 'Local E2EE Vault', tone: unlocked ? 'ok' : 'warn', value: unlocked
          ? `AES-256-GCM · IndexedDB · ${vault.getFacts().length} facts · ${vault.getHistory().length} turns`
          : phase === 'uninitialized' ? 'Set up vault' : phase === 'checking' ? 'Checking…' : 'Locked' },
        { id: 'bluetooth', name: 'Phone Bluetooth', tone: bluetoothReady ? 'ok' : 'neutral', value: bluetoothValue },
        { id: 'fol', name: 'FanshaweOnline', tone: folConnected ? 'ok' : 'neutral',
          value: folConnected ? 'Connection configured' : 'Optional · Not connected' },
      ]} />
    </div>;
  }

  if (!status) return <div className="gxv-stack"><section className="gxv-card gxv-security">{vaultRow}</section>
    {failed ? <LoadError message="Couldn’t load service status." retry={refresh} />
    : <p className="gxv-muted" role="status">Checking services…</p>}</div>;

  const sync = Date.parse(status.fol.last_sync_at ?? '');
  const stale = !Number.isFinite(sync) || (checked ?? Date.now()) - sync > 6 * 60 * 60 * 1000;
  const rows = [
    { id: 'claude', name: 'Claude Haiku 5.5', tone: status.claude.reachable ? 'ok' : 'error',
      value: status.claude.reachable ? 'Ready' : status.claude.problem || 'Unavailable' },
    { id: 'kokoro', name: 'Kokoro TTS (GX10)', tone: status.kokoro.ready ? 'ok' : 'error',
      value: status.kokoro.ready ? `${status.kokoro.voices_count} voices · ${speedText(status.kokoro.speed)}` : 'Unavailable' },
    { id: 'whisper', name: 'Whisper STT (GX10)', tone: status.stt.ready ? 'ok' : 'error',
      value: status.stt.ready ? status.stt.model || 'Ready' : 'Unavailable' },
    { id: 'fol', name: 'FOL Sync', tone: status.fol.available ? stale ? 'warn' : 'ok' : 'error',
      value: status.fol.available ? `${stale ? 'Sync overdue · ' : ''}${status.fol.courses_count} courses · ${status.fol.upcoming_count} due` : 'Snapshot unavailable' },
    { id: 'search', name: 'SearXNG Search', tone: status.searxng.reachable ? 'ok' : 'error',
      value: status.searxng.reachable ? 'Reachable' : 'Unavailable' },
    ...(status.lights.mode === 'client' ? [] : [{
      id: 'lights', name: 'KeepSmile BLE Lights', tone: status.lights.address ? 'neutral' : 'warn',
      value: status.lights.address ? `Configured · ${status.lights.state.on ? 'On' : 'Off'}` : 'Address unavailable',
    }]),
    ...(status.e2ee?.required || status.e2ee?.vault_initialized || phase === 'unlocked' ? [] : [{
      id: 'knowledge', name: 'Knowledge Base', tone: 'ok',
      value: `${status.knowledge.facts_count} facts · ${status.knowledge.turns_count} turns`,
    }]),
  ];
  const issues = rows.filter(row => row.tone === 'warn' || row.tone === 'error').length;
  return <div className="gxv-stack">
    <section className="gxv-card gxv-hero gxv-section-head">
      <span className="gxv-status-emblem" data-tone={issues ? 'warn' : undefined}><Activity size={24} /></span>
      <div className="gxv-spacer">
        <h2>{failed ? 'Status check failed' : issues ? `${issues} ${issues === 1 ? 'service needs' : 'services need'} attention` : 'All reported services healthy'}</h2>
        {checked && <p className="gxv-caption">{loading ? 'Checking services…' : `Checked at ${nowFormat.format(checked)}`}</p>}
      </div>
      <button className="gxv-icon-button" aria-label="Refresh service status" disabled={loading} onClick={refresh}>
        <RefreshCw size={19} className={loading ? 'gxv-spin' : ''} />
      </button>
    </section>
    <section className="gxv-card gxv-security">
      {vaultRow}
      {bluetoothRow}
      {status.e2ee?.secrets_sealed && <div className="gxv-security-secrets">
        <strong>Sealed Secrets</strong>
        {status.e2ee.secrets_unlocked ? <p className="gxv-caption">Unlocked on server</p> :
          <form className="gxv-form" onSubmit={unlockSecrets}>
            <label htmlFor="gxv-sealed-passphrase">Server secrets passphrase</label>
            <div className="gxv-input-row">
              <input id="gxv-sealed-passphrase" type="password" required autoComplete="off" value={passphrase}
                onChange={event => { setPassphrase(event.target.value); setSecretError(''); }} />
              <button className="gxv-button" disabled={unlocking || !passphrase}>{unlocking ? 'Unlocking…' : 'Unlock'}</button>
            </div>
            {secretError && <p className="gxv-secrets-error" role="alert">{secretError}</p>}
          </form>}
      </div>}
    </section>
    <StatusRows rows={rows} />
    <p className="gxv-caption">Version <span className="gxv-mono">{status.version}</span></p>
  </div>;
}

function StatusRows({ rows }: { rows: { id: string; name: string; tone: string; value: string }[] }) {
  return <div className="gxv-card gxv-list">
    {rows.map(row => <div className="gxv-list-row gxv-status-row" tabIndex={-1} id={`gxv-service-${row.id}`} key={row.id}>
      <span className="gxv-dot" data-tone={row.tone} /><strong>{row.name}</strong>
      <span className="gxv-status-value" data-tone={row.tone}>{row.value}</span>
    </div>)}
  </div>;
}

export function MemoryView({ initialSection, onToast, onVoiceChanged, mustUnlock, onOpenVault, onLockVault,
  onSecretsUnlocked, onCredentialsChanged }: MemoryViewProps) {
  const { phase } = useVault();
  const encrypted = phase === 'unlocked';
  const showData = encrypted || (!mustUnlock && (phase === 'uninitialized' || phase === 'unavailable'));
  const [tab, setTab] = useState(() => initialSection ?? initialTab());
  const index = tabs.indexOf(tab);

  function select(next: Segment) {
    if (next !== tab && Reflect.has(HTMLInputElement.prototype, 'switch')) document.getElementById('app-haptic')?.click();
    setTab(next);
    if (isStaticMode()) return;
    try {
      localStorage.setItem('gxbrain.memory.segment', next);
    } catch {
      // Private mode or storage restrictions can disable persistence.
    }
  }

  return <div className="gxv gxv-memory">
    <div className="gxv-memory-tabs">
      <div className="gxv-segments" style={{ '--segments': tabs.length, '--segment-index': index } as CSSProperties}
        role="tablist" aria-label="Memory">
        {tabs.map((item, tabIndex) => <button key={item} type="button" role="tab" id={`gxv-memory-tab-${item}`}
          aria-selected={item === tab} aria-controls={`gxv-memory-panel-${item}`} tabIndex={item === tab ? 0 : -1}
          onClick={() => select(item)} onKeyDown={event => {
            const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : step ? (tabIndex + step + tabs.length) % tabs.length : undefined;
            if (next === undefined) return;
            event.preventDefault();
            select(tabs[next]);
            document.getElementById(`gxv-memory-tab-${tabs[next]}`)?.focus();
          }}>{item}</button>)}
      </div>
    </div>
    <div className="gxv-memory-panel" role="tabpanel" id={`gxv-memory-panel-${tab}`} aria-labelledby={`gxv-memory-tab-${tab}`}>
      {tab === 'Status' ? <ServiceStatus {...{ onOpenVault, onLockVault, onSecretsUnlocked, onToast, onCredentialsChanged }} /> :
        showData ? <Fragment key={encrypted ? 'vault' : 'legacy'}>
          {tab === 'Facts' && <Facts onToast={onToast} encrypted={encrypted} />}
          {tab === 'History' && <ConversationHistory onToast={onToast} encrypted={encrypted} />}
          {tab === 'Voice' && <VoiceSettings onToast={onToast} onVoiceChanged={onVoiceChanged} encrypted={encrypted} />}
        </Fragment> : <div className="gxv-card gxv-stack">
          <p role="status">{phase === 'checking' ? 'Checking vault…' : 'Open your vault to see your saved data.'}</p>
          {phase !== 'checking' && <button className="gxv-button" onClick={onOpenVault}>
            <ShieldCheck size={18} /> {phase === 'uninitialized' ? 'Set Up Vault' : 'Open Vault'}
          </button>}
        </div>}
    </div>
  </div>;
}
