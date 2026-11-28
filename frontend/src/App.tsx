import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { BottomDock } from './components/BottomDock';
import { Header } from './components/Header';
import { VaultUnlockModal } from './components/VaultUnlockModal';
import { Toast } from './components/Toast';
import { runningToolLabel } from './components/ToolPill';
import { fetchFolSummary, fetchStatus, streamChat, synthesizeTts, transcribeAudio } from './lib/api';
import { resolveChirp3Voice, synthesizeChirp3 } from './lib/chirpTts';
import { fetchStaticFolSummary, invalidateFolCache } from './lib/folClient';
import { streamGeminiChat, transcribeWithGemini } from './lib/geminiAgent';
import { isStaticMode } from './lib/staticConfig';
import { MicRecorder, VoiceAudioController } from './lib/audio';
import type { CoreState } from './components/ApertureCore';
import { DEFAULT_LIGHT_SCENES, DEFAULT_LIGHT_STATE, lightTransport, usesPhoneLights } from './lib/keepsmile';
import { useVault, vault } from './lib/vault';
import type { ChatRequest, ChatStreamCallbacks, ClientAction, LightState, SystemStatus, TabId, VaultHistoryTurn } from './lib/types';
import { LightsView } from './views/LightsView';
import { SchoolView } from './views/SchoolView';
import { MemoryView } from './views/MemoryView';
import { TalkView, type TalkContext, type TalkMessage } from './views/TalkView';

const phases: Record<CoreState, string> = {
  idle: 'Tap to talk · hold for push-to-talk',
  arming: 'Tap to talk · hold for push-to-talk',
  listening: 'Listening…',
  thinking: 'Thinking',
  tool: 'Using a tool',
  speaking: 'Speaking · tap to interrupt',
  error: 'Try again',
  disabled: 'Microphone unavailable in this browser',
};

function haptic(error = false) {
  const label = document.getElementById('app-haptic');
  if (!label || !Reflect.has(HTMLInputElement.prototype, 'switch')) return;
  label.click();
  if (error) window.setTimeout(() => label.click(), 60);
}

const friendlyCourse = (code: string) => {
  const key = code.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ({ comp1471: 'Computers', math1188: 'Math', laws1038: 'Laws', elec1130: 'Electricity', skls1021: 'Applied Project' } as Record<string, string>)[key] || code;
};

function shortCountdown(dueIso: string) {
  const diff = Math.max(0, Date.parse(dueIso) - Date.now());
  const hours = Math.round(diff / 3_600_000);
  if (hours < 1) return 'soon';
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function statusPill(status: SystemStatus | undefined, offline: boolean) {
  if (offline) return { label: 'Offline', tone: 'danger' } as const;
  if (!status) return { label: 'Connecting…', tone: 'checking' } as const;
  if (!status.claude.reachable) return { label: 'Claude offline', tone: 'warn' } as const;
  if (!status.fol.available || !status.fol.last_sync_at || Date.now() - Date.parse(status.fol.last_sync_at) > 21_600_000) {
    return { label: 'FOL stale', tone: 'warn' } as const;
  }
  if (!status.stt.ready) return { label: 'Mic offline', tone: 'warn' } as const;
  if (!status.kokoro.ready) return { label: 'Voice offline', tone: 'warn' } as const;
  if (!status.searxng.reachable) return { label: 'Search offline', tone: 'warn' } as const;
  return { label: 'Online', tone: 'ok' } as const;
}

function transition(update: () => void, type: 'tabs' | 'core') {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    update();
    return Promise.resolve();
  }
  document.documentElement.dataset.transition = type;
  const result = document.startViewTransition(() => flushSync(update));
  void result.finished.catch(() => {}).finally(() => {
    if (document.documentElement.dataset.transition === type) delete document.documentElement.dataset.transition;
  });
  return result.updateCallbackDone;
}

interface Operation {
  controller: AbortController;
  assistant: string;
}

export function App() {
  const staticMode = isStaticMode();
  const [tab, setTab] = useState<TabId>('talk');
  const [visited, setVisited] = useState<Set<TabId>>(() => new Set(['talk']));
  const [messages, setMessages] = useState<TalkMessage[]>([]);
  const [composer, setComposer] = useState('');
  const [textMode, setTextMode] = useState(false);
  const [focusSequence, setFocusSequence] = useState(0);
  const [context, setContext] = useState<TalkContext | null>(null);
  const [phase, setPhaseState] = useState<CoreState>('idle');
  const [phaseDetail, setPhaseDetail] = useState('');
  const [holding, setHolding] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [playbackId, setPlaybackId] = useState<string | null>(null);
  const [playedIds, setPlayedIds] = useState<Set<string>>(() => new Set());
  const [status, setStatus] = useState<SystemStatus>();
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const [lightState, setLightState] = useState<LightState>();
  const lightStateRef = useRef<LightState | undefined>(undefined);
  const [vaultDialog, setVaultDialog] = useState(false);
  const manuallyLocked = useRef(false);
  const { phase: vaultPhase } = useVault();
  const credentials = vault.getCredentials();
  const folUrl = credentials.folUrl;
  const folToken = credentials.folToken;
  const mustUnlock = staticMode || Boolean(status?.e2ee?.required || status?.e2ee?.vault_initialized);
  const [scrolled, setScrolled] = useState(false);
  const [due, setDue] = useState(0);
  const [nextGlance, setNextGlance] = useState<{ label: string; meta: string } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [schoolRevision, setSchoolRevision] = useState(0);
  const [memoryRoute, setMemoryRoute] = useState<{ section: 'Status' | 'History'; revision: number }>();
  const [toast, setToast] = useState<{ message: string; error?: boolean }>();
  const talk = useRef<HTMLElement>(null);
  const lights = useRef<HTMLElement>(null);
  const school = useRef<HTMLElement>(null);
  const memory = useRef<HTMLElement>(null);
  const views = { talk, lights, school, memory };
  const [audio] = useState(() => new VoiceAudioController());
  const [mic] = useState(() => new MicRecorder());
  const phaseRef = useRef<CoreState>('idle');
  const operation = useRef<Operation | null>(null);
  const playback = useRef<string | null>(null);
  const playbackRequest = useRef(0);
  const session = useRef<string | undefined>(undefined);
  const recording = useRef<{ hold: boolean; started: number; voiceAt: number; ready: boolean; timeout?: number } | null>(null);
  const transcribing = useRef(0);
  const statusRequest = useRef(0);
  const dueRequest = useRef(0);
  const voiceRequest = useRef<AbortController | null>(null);
  const toastTimer = useRef(0);
  const meterActive = useRef(false);

  function setPhase(next: CoreState, detail = '') {
    phaseRef.current = next;
    setPhaseState(next);
    setPhaseDetail(detail);
  }

  const showToast = useCallback((message: string, tone?: 'info' | 'error') => {
    window.clearTimeout(toastTimer.current);
    setToast({ message, error: tone === 'error' });
    toastTimer.current = window.setTimeout(() => setToast(undefined), 2600);
  }, []);

  const refreshStatus = useCallback(async () => {
    if (staticMode) {
      setOffline(!navigator.onLine);
      return;
    }
    const request = ++statusRequest.current;
    try {
      const next = await fetchStatus();
      if (request !== statusRequest.current) return;
      setStatus(next);
      setOffline(false);
    } catch {
      if (request === statusRequest.current) setOffline(true);
    }
  }, [staticMode]);

  const publishLightState = useCallback((next: LightState) => {
    lightStateRef.current = next;
    setLightState(next);
  }, []);

  useEffect(() => {
    void vault.initialize();
  }, []);

  useEffect(() => {
    if (vaultPhase === 'unlocked') manuallyLocked.current = false;
    if ((vaultPhase === 'locked' && !manuallyLocked.current) || (vaultPhase === 'uninitialized' && mustUnlock)) {
      setVaultDialog(true);
    }
  }, [vaultPhase, mustUnlock]);

  const refreshDue = useCallback(async (forceRefresh = false) => {
    const request = ++dueRequest.current;
    const creds = vault.getCredentials();
    if (staticMode && (!vault.isUnlocked || !creds.folUrl || !creds.folToken)) {
      setDue(0);
      setNextGlance(null);
      return false;
    }
    const summary = staticMode ? await fetchStaticFolSummary(creds, forceRefresh) : await fetchFolSummary();
    if (request !== dueRequest.current || (staticMode &&
      (!vault.isUnlocked || creds.folUrl !== vault.getCredentials().folUrl || creds.folToken !== vault.getCredentials().folToken))) {
      return false;
    }
    const now = Date.now();
    const open = summary.upcoming.filter(({ due_date, status }) => {
      const date = Date.parse(due_date);
      return date >= now && !/complete|submitted|graded/i.test(status);
    });
    setDue(open.filter(({ due_date }) => Date.parse(due_date) <= now + 86_400_000).length);
    const soonest = open[0];
    setNextGlance(soonest ? {
      label: `${friendlyCourse(soonest.course_code)} · ${soonest.title}`,
      meta: shortCountdown(soonest.due_date),
    } : null);
    return summary.available;
  }, [staticMode]);

  useEffect(() => {
    const refresh = () => {
      if (staticMode) {
        setOffline(!navigator.onLine);
        return;
      }
      if (document.hidden) return;
      void refreshStatus();
      void refreshDue().catch(() => {});
    };
    refresh();
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [refreshStatus, refreshDue, staticMode]);

  useEffect(() => {
    if (!staticMode) return;
    if (vaultPhase !== 'unlocked') invalidateFolCache();
    setDue(0);
    setNextGlance(null);
    const refresh = () => { void refreshDue().catch(() => {}); };
    refresh();
    window.addEventListener('online', refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      dueRequest.current++;
      window.removeEventListener('online', refresh);
      window.clearInterval(timer);
    };
  }, [staticMode, vaultPhase, folUrl, folToken, refreshDue]);

  useEffect(() => {
    function viewport() {
      const vv = window.visualViewport;
      const height = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      const keyboard = vv && window.innerHeight - vv.height > 120;
      const editor = document.activeElement?.matches('input, textarea, select, [contenteditable="true"]');
      if (keyboard && editor) document.body.dataset.kb = 'open';
      else delete document.body.dataset.kb;
      document.documentElement.style.setProperty('--keyboard-inset', `${keyboard && editor ? height : 0}px`);
    }
    viewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', viewport);
    vv?.addEventListener('scroll', viewport);
    document.addEventListener('focusin', viewport);
    const afterFocus = () => queueMicrotask(viewport);
    document.addEventListener('focusout', afterFocus);
    return () => {
      vv?.removeEventListener('resize', viewport);
      vv?.removeEventListener('scroll', viewport);
      document.removeEventListener('focusin', viewport);
      document.removeEventListener('focusout', afterFocus);
    };
  }, []);

  useEffect(() => {
    audio.onPlayingChange = (playing) => {
      setSpeaking(playing);
      if (playing) {
        setPlaybackId(playback.current);
        const id = playback.current;
        if (id) setPlayedIds((old) => new Set(old).add(id));
      } else {
        setPlaybackId(null);
        if (!operation.current) playback.current = null;
      }
    };
    return () => { audio.onPlayingChange = undefined; };
  }, [audio]);

  function focusTab(next: TabId, restore = false) {
    if (tab === next) {
      if (restore) return;
      const view = views[next].current;
      view?.scrollTo({ top: next === 'talk' ? view.scrollHeight : 0, behavior: 'smooth' });
      return;
    }
    haptic();
    const update = () => {
      setTab(next);
      setVisited((current) => new Set(current).add(next));
      setScrolled((views[next].current?.scrollTop ?? 0) > 4);
    };
    if (restore) update();
    else void transition(update, 'tabs').catch(() => {});
  }

  function patchMessage(id: string, update: (message: TalkMessage) => TalkMessage) {
    setMessages((current) => current.map((message) => message.id === id ? update(message) : message));
  }

  function unlock() {
    try { audio.unlock(); } catch { /* Text remains available without Web Audio. */ }
  }

  function stop(fade = 0) {
    const ongoing = operation.current;
    if (ongoing) {
      operation.current = null;
      ongoing.controller.abort();
      patchMessage(ongoing.assistant, (message) => ({
        ...message,
        streaming: false,
        stopped: true,
        tools: message.tools?.map((tool) => tool.status === 'running'
          ? { ...tool, status: 'error', summary: 'Stopped' } : tool),
      }));
    }
    playbackRequest.current++;
    voiceRequest.current?.abort();
    voiceRequest.current = null;
    playback.current = null;
    audio.stopPlayback(fade);
    setPhase('idle');
  }

  function lockVault() {
    manuallyLocked.current = true;
    void endRecording(true);
    transcribing.current++;
    stop();
    session.current = undefined;
    setMessages([]);
    setContext(null);
    setComposer('');
    if (lightStateRef.current?.active_scene) publishLightState({ ...lightStateRef.current, active_scene: null });
    vault.lock();
  }

  async function handleClientAction(action: ClientAction, isCurrent: () => boolean) {
    if (action.target === 'vault') {
      if (action.op === 'add_fact') await vault.addFact(action.fact);
      else await vault.forgetFactsMatching(action.query);
      return;
    }
    await lightTransport.sendRawFramesHex(action.frames_hex);
    if (!isCurrent()) return;
    publishLightState(action.state);
    if (action.saved_scene) {
      await vault.saveScene(action.saved_scene.name, action.saved_scene.scene);
    }
  }

  function requireStaticGemini() {
    if (!vault.isUnlocked) {
      setVaultDialog(true);
      return false;
    }
    if (!vault.getCredentials().geminiApiKey.trim()) {
      showToast('Add your Gemini API key in Memory → Status', 'error');
      goToMemory('Status');
      return false;
    }
    return true;
  }

  function send(value: string, mode: 'text' | 'voice' = 'text') {
    const text = value.trim();
    if (!text || (staticMode && !requireStaticGemini())) return;
    const creds = staticMode ? vault.getCredentials() : undefined;
    const { phase: currentVaultPhase } = vault.getSnapshot();
    if (!vault.isUnlocked && (mustUnlock || !['uninitialized', 'unavailable'].includes(currentVaultPhase))) {
      setVaultDialog(true);
      return;
    }
    if (recording.current) void endRecording(true);
    stop();
    transcribing.current++;
    unlock();
    const id = crypto.randomUUID();
    const assistant = `${id}-assistant`;
    const ongoing: Operation = { controller: new AbortController(), assistant };
    operation.current = ongoing;
    const current = () => operation.current === ongoing;
    const at = new Date().toISOString();
    const append = () => {
      if (!current()) return;
      setMessages((old) => [...old,
        { id, role: 'user', at, text, mode },
        { id: assistant, role: 'assistant', at, text: '', tools: [], streaming: true },
      ]);
    };
    const ready = !messages.length && !textMode ? transition(append, 'core') : Promise.resolve(append());
    setComposer('');
    setContext(null);
    setPhase('thinking');
    haptic();

    let historySync = Promise.resolve();
    let partial = '';
    let completed = false;
    let actionWork = Promise.resolve();
    const actionIds = new Set<string>();
    const secure = vault.isUnlocked;
    let chatSession = session.current ?? (secure ? crypto.randomUUID() : undefined);
    let failure = '';
    let audioFailure = false;
    void ready.then(() => {
      if (!current()) return;
      const request: ChatRequest = { message: text, session_id: chatSession, voice_mode: mode === 'voice' };
      if (secure) {
        const { kokoro_voice, kokoro_speed, auto_speak, persona } = vault.getSettings();
        Object.assign(request, {
          e2ee_mode: true,
          speak: auto_speak && (!creds || Boolean(creds.gcpTtsApiKey.trim())),
          ephemeral_facts: vault.getFacts(),
          recent_turns: vault.getHistory().slice(0, 8).reverse().map(({ user_text, assistant_text }) => ({ user_text, assistant_text })),
          client_preferences: { kokoro_voice, kokoro_speed, persona },
        });
      }
      if (secure || phoneLights) {
        request.light_state = lightStateRef.current ?? status?.lights.state ?? DEFAULT_LIGHT_STATE;
        request.light_scenes = { ...DEFAULT_LIGHT_SCENES, ...(secure ? vault.getScenes() : {}) };
      }
      const callbacks: ChatStreamCallbacks = {
        onSession: (next) => { if (current()) chatSession = session.current = next; },
        onClientAction: (action) => {
          if (!current() || actionIds.has(action.id)) return;
          actionIds.add(action.id);
          actionWork = actionWork.then(async () => {
            if (current()) await handleClientAction(action, current);
          }).catch((error: unknown) => {
            if (current()) showToast(error instanceof Error ? error.message : 'Couldn’t apply the phone action.', 'error');
          });
        },
        onToolStart: (tool) => {
          if (!current()) return;
          setPhase('tool', runningToolLabel(tool.name));
          const started = performance.now();
          patchMessage(assistant, (message) => ({
            ...message,
            tools: [...(message.tools ?? []), { ...tool, offset: message.text.length, started, status: 'running' }],
          }));
        },
        onToolResult: (result) => {
          if (!current()) return;
          setPhase('thinking');
          const finished = performance.now();
          patchMessage(assistant, (message) => ({
            ...message,
            tools: message.tools?.map((tool) => tool.id === result.id ? {
              ...tool, status: result.ok ? 'done' : 'error', summary: result.summary, duration: finished - tool.started,
            } : tool),
          }));
          if (!phoneLights && result.ok && (result.name === 'lights' || result.name.startsWith('lights_'))) window.dispatchEvent(new Event('gxbrain:lights-refresh'));
        },
        onDelta: (delta) => {
          if (!current()) return;
          partial += delta;
          patchMessage(assistant, (message) => ({ ...message, text: message.text + delta }));
        },
        onAudioChunk: (chunk) => {
          if (!current() || !chunk.audio_b64) return;
          playback.current = assistant;
          const reportAudioFailure = () => {
            if (!current() && playback.current !== assistant) return;
            if (!audioFailure) showToast('Voice playback failed. Try playing the response again.', 'error');
            audioFailure = true;
          };
          try {
            void audio.enqueueBase64Wav(chunk.audio_b64).catch(reportAudioFailure);
          } catch {
            reportAudioFailure();
          }
        },
        onDone: (result) => {
          if (!current()) return;
          completed = true;
          const answer = result.text || partial;
          if (secure) {
            const turn: VaultHistoryTurn = {
              id, session_id: chatSession ?? id, at, user_text: text, assistant_text: answer, mode, tools: result.tools,
            };
            historySync = vault.addHistoryTurn(turn).catch(() => {
              if (current()) showToast('Couldn’t sync this turn to the vault.', 'error');
            });
          }
          patchMessage(assistant, (message) => ({ ...message, text: answer, streaming: false, turnId: result.turn_id }));
        },
        onError: (message) => { if (current()) failure = message; },
      };
      const signal = ongoing.controller.signal;
      return creds ? streamGeminiChat(request, {
        geminiApiKey: creds.geminiApiKey, geminiModel: creds.geminiModel,
        gcpTtsApiKey: creds.gcpTtsApiKey, folUrl: creds.folUrl, folToken: creds.folToken,
        recallHistory: (query, limit) => vault.getHistory(query).slice(0, limit),
      }, callbacks, signal) : streamChat(request, callbacks, signal);
    }).then(async () => {
      await actionWork;
      if (!current()) return;
      if (failure || !completed) throw new Error(failure || 'The connection ended before GXBrain finished.');
      await historySync;
      if (!current()) return;
      operation.current = null;
      setPhase('idle');
    }).catch((error: unknown) => {
      if (!current()) return;
      operation.current = null;
      audio.stopPlayback();
      const message = error instanceof Error ? error.message : 'GXBrain could not respond.';
      setPhase('error', message);
      haptic(true);
      patchMessage(assistant, (turn) => ({ ...turn, streaming: false, problem: message }));
    });
  }

  async function startRecording(hold: boolean, fade = 0) {
    if (recording.current || (staticMode && !requireStaticGemini())) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setPhase('disabled');
      return;
    }
    stop(fade);
    transcribing.current++;
    const attempt = { hold, started: 0, voiceAt: 0, ready: false, timeout: undefined as number | undefined };
    recording.current = attempt;
    setHolding(hold);
    setPhase('listening', 'Opening microphone…');
    haptic();
    try {
      await mic.start();
      if (recording.current !== attempt) return;
      attempt.ready = true;
      attempt.started = performance.now();
      setPhase('listening');
      attempt.timeout = window.setTimeout(() => { void endRecording(false); }, 45_000);
    } catch (error) {
      if (recording.current !== attempt) return;
      recording.current = null;
      setHolding(false);
      const denied = error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name);
      setPhase('error', denied ? 'Microphone blocked. Enable it in Settings › Safari' : 'Could not open the microphone.');
      haptic(true);
    }
  }

  async function endRecording(cancel: boolean) {
    const attempt = recording.current;
    if (!attempt) return;
    recording.current = null;
    window.clearTimeout(attempt.timeout);
    setHolding(false);
    const request = ++transcribing.current;
    setPhase(cancel || !attempt.ready ? 'idle' : 'thinking', cancel || !attempt.ready ? '' : 'Transcribing…');
    if (!cancel && attempt.ready) haptic();
    try {
      const blob = await mic.stop();
      if (cancel || request !== transcribing.current) return;
      if (!blob.size) {
        setPhase('idle');
        return;
      }
      if (staticMode && !requireStaticGemini()) {
        setPhase('idle');
        return;
      }
      const controller = new AbortController();
      voiceRequest.current = controller;
      const { geminiApiKey, geminiModel } = vault.getCredentials();
      const result = await (staticMode
        ? transcribeWithGemini(blob, { apiKey: geminiApiKey, model: geminiModel, signal: controller.signal })
        : transcribeAudio(blob)).finally(() => {
        if (voiceRequest.current === controller) voiceRequest.current = null;
      });
      if (request !== transcribing.current || controller.signal.aborted) return;
      if (result.text.trim()) send(result.text, 'voice');
      else setPhase('error', 'No speech detected.');
    } catch (error) {
      if (request !== transcribing.current || cancel || (error instanceof DOMException && error.name === 'AbortError')) return;
      setPhase('error', staticMode && error instanceof Error ? error.message : 'Could not transcribe the recording.');
      haptic(true);
    }
  }

  function tapCore() {
    switch (phaseRef.current) {
      case 'listening': void endRecording(false); return;
      case 'thinking':
      case 'tool':
        if (!speaking) {
          transcribing.current++;
          stop();
          return;
        }
    }
    void startRecording(false, speaking ? 0.08 : 0);
  }

  function sample() {
    const signal = phaseRef.current === 'listening' ? mic.sample() : audio.sample();
    document.documentElement.style.setProperty('--meter-rms', String(signal?.rms ?? 0));
    meterActive.current = Boolean(signal);
    const attempt = recording.current;
    if (attempt?.ready && !attempt.hold && signal) {
      const now = performance.now();
      if (signal.rms > 0.13) attempt.voiceAt = now;
      if (attempt.voiceAt ? now - attempt.voiceAt > 1150 : now - attempt.started > 9500) {
        void endRecording(!attempt.voiceAt);
      }
    }
    return signal;
  }

  useEffect(() => {
    if (phase !== 'listening' && !speaking && meterActive.current) {
      document.documentElement.style.removeProperty('--meter-rms');
      meterActive.current = false;
    }
  }, [phase, speaking]);

  async function playMessage(message: TalkMessage) {
    if (speaking && playbackId === message.id) {
      stop();
      return;
    }
    const { gcpTtsApiKey } = vault.getCredentials();
    if (staticMode && !vault.isUnlocked) {
      setVaultDialog(true);
      return;
    }
    if (staticMode && !gcpTtsApiKey.trim()) {
      showToast('Add your Google Cloud TTS key in Memory → Status for Chirp 3 voices', 'error');
      goToMemory('Status');
      return;
    }
    if (recording.current) void endRecording(true);
    stop();
    const request = playbackRequest.current;
    unlock();
    const controller = new AbortController();
    voiceRequest.current = controller;
    const settings = vault.isUnlocked ? vault.getSettings() : undefined;
    try {
      const buffer = staticMode
        ? (await synthesizeChirp3(message.text, {
          apiKey: gcpTtsApiKey, voice: settings?.kokoro_voice, speed: settings?.kokoro_speed, signal: controller.signal,
        })).buffer
        : await synthesizeTts(message.text, settings?.kokoro_voice, settings?.kokoro_speed);
      if (request !== playbackRequest.current) return;
      playback.current = message.id;
      await audio.playArrayBuffer(buffer);
    } catch (error) {
      if (request === playbackRequest.current) showToast(
        staticMode && error instanceof Error ? error.message : 'Could not play that response.', 'error',
      );
    } finally {
      if (voiceRequest.current === controller) voiceRequest.current = null;
    }
  }

  function newConversation() {
    void endRecording(true);
    transcribing.current++;
    stop();
    session.current = undefined;
    setMessages([]);
    setComposer('');
    setContext(null);
    setTextMode(false);
  }

  function handleAskAbout(prompt: string, label: string) {
    flushSync(() => {
      setContext({ label, prompt });
      setComposer(prompt);
      setTextMode(true);
      setFocusSequence((n) => n + 1);
      focusTab('talk', true);
    });
  }

  function handleVoiceChanged() {
    playbackRequest.current++;
    void refreshStatus();
  }

  function goToMemory(section: 'Status' | 'History') {
    if (!staticMode) {
      try { localStorage.setItem('gxbrain.memory.segment', section); } catch { /* Navigation still works. */ }
    }
    setMemoryRoute(current => ({ section, revision: (current?.revision ?? 0) + 1 }));
    if (tab !== 'memory') focusTab('memory');
    else memory.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function handleCredentialsChanged() {
    invalidateFolCache();
    setDue(0);
    setNextGlance(null);
    void refreshDue().catch(() => {});
    setSchoolRevision(n => n + 1);
  }

  async function refreshSchool() {
    if (staticMode) {
      if (!vault.isUnlocked) { setVaultDialog(true); return; }
      if (!folUrl || !folToken) { goToMemory('Status'); return; }
    }
    if (syncing) return;
    setSyncing(true);
    try {
      if (!await refreshDue(true) && staticMode) return;
      setSchoolRevision((n) => n + 1);
      showToast('School refreshed');
    } catch {
      showToast('Could not refresh school', 'error');
    } finally {
      setSyncing(false);
    }
  }

  const phoneLights = staticMode || usesPhoneLights(status?.lights.mode);
  const headerStatus = !staticMode ? statusPill(status, offline)
    : offline ? { label: 'Offline', tone: 'danger' } as const
    : vaultPhase === 'checking' ? { label: 'Checking…', tone: 'checking' } as const
    : vaultPhase === 'uninitialized' ? { label: 'Set up vault', tone: 'warn' } as const
    : vaultPhase !== 'unlocked' ? { label: vaultPhase === 'locked' ? 'Vault locked' : 'Vault unavailable', tone: 'warn' } as const
    : !credentials.geminiApiKey.trim() ? { label: 'Add API key', tone: 'warn' } as const
    : { label: 'Ready', tone: 'ok' } as const;
  const preferences = vaultPhase === 'unlocked' ? vault.getSettings() : undefined;
  const activity = phase === 'listening' ? 'listening' : speaking ? 'speaking' : undefined;
  const displayedPhase = speaking ? 'speaking' : phase;
  const phaseLabel = speaking ? phases.speaking : phaseDetail || (holding && phase === 'listening'
    ? 'Release to send · slide ← to cancel' : phases[phase]);

  return (
    <div className="app" data-scrolled={scrolled || undefined} data-lights={lightState?.on ? 'on' : undefined}>
      <label id="app-haptic" className="haptic" aria-hidden="true">
        <input type="checkbox" tabIndex={-1} {...{ switch: '' }} />
      </label>
      <Header tab={tab} engine={staticMode ? 'Gemini' : undefined} status={headerStatus} activity={activity} syncing={syncing}
        onNew={newConversation} onRefreshSchool={() => void refreshSchool()} onActivity={() => {
          if (speaking) stop();
          else if (phase === 'listening') focusTab('talk');
          else if (staticMode) {
            if (vaultPhase === 'unlocked') goToMemory('Status');
            else setVaultDialog(true);
          } else if (offline || !status) void refreshStatus();
          else goToMemory('Status');
        }} />
      <TalkView viewRef={talk} active={tab === 'talk'} messages={messages} composer={composer} setComposer={setComposer}
        textMode={textMode} setTextMode={setTextMode} focusSequence={focusSequence} context={context}
        clearContext={() => setContext(null)} phase={displayedPhase} phaseLabel={phaseLabel} holding={holding} sample={sample}
        unlock={unlock} tapCore={tapCore} holdCore={() => void startRecording(true)} releaseCore={(cancel) => void endRecording(cancel)}
        cancelThreshold={() => haptic()} onSend={send} onStop={() => { transcribing.current++; stop(); }}
        onRetry={(id) => {
          const index = messages.findIndex((message) => message.id === id);
          const previous = messages[index - 1];
          if (previous) send(previous.text, previous.mode);
        }}
        onPlayback={(message) => void playMessage(message)} playbackId={playbackId}
        playedIds={playedIds} nextGlance={nextGlance} voiceLabel={staticMode ? resolveChirp3Voice(preferences?.kokoro_voice) : preferences?.kokoro_voice ?? status?.kokoro.voice}
        onOpenSchool={() => focusTab('school')} onLights={() => focusTab('lights')} onHistory={() => goToMemory('History')} onScroll={setScrolled} />
      <section id="lights" ref={lights} className="view sibling-view" role="tabpanel" aria-labelledby="tab-lights" hidden={tab !== 'lights'}
        tabIndex={0} onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 4)}>
        {visited.has('lights') && <LightsView onToast={showToast} onLightStateChange={publishLightState} phoneLights={phoneLights}
          lightState={lightState ?? status?.lights.state} onOpenVault={() => setVaultDialog(true)} />}
      </section>
      <section id="school" ref={school} className="view sibling-view" role="tabpanel" aria-labelledby="tab-school" hidden={tab !== 'school'}
        tabIndex={0} onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 4)}>
        {visited.has('school') && <SchoolView key={schoolRevision} onAskAbout={handleAskAbout} onToast={showToast}
          onOpenVault={() => setVaultDialog(true)} onOpenSetup={() => goToMemory('Status')} />}
      </section>
      <section id="memory" ref={memory} className="view sibling-view" role="tabpanel" aria-labelledby="tab-memory" hidden={tab !== 'memory'}
        tabIndex={0} onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 4)}>
        {visited.has('memory') && <MemoryView key={memoryRoute?.revision} initialSection={memoryRoute?.section} onToast={showToast} onVoiceChanged={handleVoiceChanged}
          mustUnlock={mustUnlock} onOpenVault={() => setVaultDialog(true)} onLockVault={lockVault}
          onSecretsUnlocked={() => void refreshStatus()} onCredentialsChanged={handleCredentialsChanged} />}
      </section>
      {vaultDialog && <VaultUnlockModal onClose={() => setVaultDialog(false)} onToast={showToast} />}
      <BottomDock active={tab} due={due} onSelect={focusTab} />
      {toast && <Toast {...toast} onDismiss={() => setToast(undefined)} />}
    </div>
  );
}
