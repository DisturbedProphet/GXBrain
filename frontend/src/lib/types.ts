export type TabId = 'talk' | 'lights' | 'school' | 'memory';

export type AssistantPhase = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error';

export interface LightState {
  on: boolean;
  rgb: [number, number, number];
  hex: string;
  brightness: number;
  mode: string;
  active_scene: string | null;
}

export interface LightScene {
  rgb: [number, number, number];
  hex: string;
  brightness: number;
  mode: string;
}

export interface LightsSnapshot {
  state: LightState;
  scenes: Record<string, LightScene>;
  modes: string[];
  colours: Array<{ name: string; hex: string }>;
}

export interface ToolTrace {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
  mode?: 'voice' | 'text';
  tools?: ToolTrace[];
  streaming?: boolean;
  turnId?: number;
}

export interface VoiceInfo {
  id: string;
  name: string;
  accent: string;
  gender: string;
}

export interface VoicesResponse {
  current: string;
  speed: number;
  voices: VoiceInfo[];
}

export interface SettingsData {
  kokoro_voice: string;
  kokoro_speed: number;
  auto_speak: boolean;
  persona: string;
}

export interface SystemStatus {
  version: string;
  claude: {
    reachable: boolean;
    installed: boolean;
    signed_in: boolean;
    model: string;
    source?: string;
    problem?: string;
  };
  kokoro: {
    ready: boolean;
    voice: string;
    speed: number;
    voices_count: number;
  };
  stt: {
    ready: boolean;
    model: string;
  };
  fol: {
    available: boolean;
    courses_count: number;
    upcoming_count: number;
    last_sync_at: string | null;
  };
  searxng: {
    reachable: boolean;
  };
  e2ee?: {
    required: boolean;
    vault_initialized: boolean;
    secrets_sealed: boolean;
    secrets_unlocked: boolean;
  };
  lights: {
    mode?: 'client' | 'local_ble';
    address: string;
    state: LightState;
  };
  knowledge: {
    facts_count: number;
    turns_count: number;
  };
}

export interface FolCourseSummary {
  id: string;
  code: string;
  name: string;
  semester?: string;
  instructor?: string;
  final_grade_percent?: number | null;
  final_grade_display?: string | null;
  completed_topics?: number;
  total_topics?: number;
  is_pinned?: boolean;
}

export interface FolUpcomingItem {
  id: string;
  kind: 'assignment' | 'quiz';
  course_id: string;
  course_code: string;
  course_name: string;
  title: string;
  due_date: string;
  status: string;
  out_of?: number | null;
  weight_percent?: number | null;
}

export interface FolAnnouncement {
  id: string;
  course_id: string;
  course_code: string;
  course_name: string;
  title: string;
  body: string;
  published_at: string;
  author?: string;
  is_read?: boolean;
}

export interface FolSummary {
  available: boolean;
  last_sync_at: string | null;
  courses: FolCourseSummary[];
  upcoming: FolUpcomingItem[];
  announcements: FolAnnouncement[];
  grades_summary: Array<{
    course_id: string;
    course_code: string;
    course_name: string;
    grade_display: string | null;
    grade_percent: number | null;
  }>;
}

export interface FolTopicItem {
  id: string;
  title: string;
  type: string;
  url?: string | null;
  file_ext?: string | null;
  is_completed?: boolean;
  due_date?: string | null;
}

export interface FolModuleItem {
  id: string;
  title: string;
  topics: FolTopicItem[];
  modules: FolModuleItem[];
}

export interface FolCourseDetail {
  course: FolCourseSummary;
  modules: FolModuleItem[];
  assignments: Array<{
    id: string;
    name: string;
    due_date: string | null;
    status: string;
    score: number | null;
    out_of: number | null;
    weight_percent?: number | null;
    instructions?: string;
    feedback?: string;
  }>;
  quizzes: Array<{
    id: string;
    name: string;
    due_date: string | null;
    status: string;
    best_score: number | null;
    out_of: number | null;
    time_limit_minutes?: number | null;
  }>;
  grades: Array<{
    id: string;
    name: string;
    category?: string;
    displayed_grade: string;
    percentage: number | null;
    is_final?: boolean;
  }>;
  announcements: FolAnnouncement[];
}

export interface FolTopicContent {
  title: string;
  kind: string;
  text: string;
  url?: string | null;
}

export interface HistoryTurn {
  id: number;
  session_id: string;
  at: string;
  user_text: string;
  assistant_text: string;
  tools: Array<{ name: string; ok?: boolean; summary?: string }>;
  mode: string;
}

export interface ChatStreamCallbacks {
  onClientAction?: (action: ClientAction) => void;
  onSession?: (sessionId: string) => void;
  onToolStart?: (tool: { id: string; name: string; arguments: Record<string, unknown> }) => void;
  onToolResult?: (result: { id: string; name: string; ok: boolean; summary: string }) => void;
  onDelta?: (text: string) => void;
  onAudioChunk?: (chunk: { seq: number; text: string; audio_b64: string; mime: string }) => void;
  onDone?: (payload: {
    turn_id?: number;
    text: string;
    tools: Array<{ id?: string; name: string; ok?: boolean; summary?: string }>;
    timings?: { llm_ms?: number; tts_ms?: number; total_ms?: number };
  }) => void;
  onError?: (message: string) => void;
}

export type VaultNamespace = 'facts' | 'history' | 'scenes' | 'settings' | 'credentials';
export interface CipherPacket { iv: string; ciphertext: string }
export interface VaultItem extends CipherPacket { id: string; updated_at: string }
export interface VaultMetaInput {
  salt: string;
  iterations: 600000;
  canary_iv: string;
  canary_ct: string;
}
export type VaultMeta = { initialized: false } | (VaultMetaInput & {
  initialized: true;
  version: 1;
  updated_at: string;
});

export interface VaultCredentials {
  geminiApiKey: string;
  gcpTtsApiKey: string;
  geminiModel: string;
  folUrl: string;
  folToken: string;
}

export interface VaultBackupPayload {
  version: 1;
  exported_at: string;
  meta: Extract<VaultMeta, { initialized: true }>;
  items: Array<VaultItem & { namespace: VaultNamespace }>;
}

export interface VaultHistoryTurn extends Omit<HistoryTurn, 'id' | 'mode'> {
  id: string;
  mode: 'text' | 'voice';
}

export interface ChatRequest {
  message: string;
  session_id?: string;
  voice_mode?: boolean;
  speak?: boolean;
  e2ee_mode?: boolean;
  ephemeral_facts?: string[];
  recent_turns?: Pick<HistoryTurn, 'user_text' | 'assistant_text'>[];
  client_preferences?: Pick<SettingsData, 'kokoro_voice' | 'kokoro_speed' | 'persona'>;
  light_state?: LightState;
  light_scenes?: Record<string, LightScene>;
}

export type ClientAction =
  | { id: string; target: 'lights'; action: string; state: LightState; frames_hex: string[];
      saved_scene?: { name: string; scene: LightScene } | null }
  | { id: string; target: 'vault'; op: 'add_fact'; fact: string }
  | { id: string; target: 'vault'; op: 'forget_fact'; query: string };

export interface GXBrainNativeBridge {
  readonly platform: 'ios';
  readonly version: string;
  sendLightFrames(framesHex: string[], deviceNamePrefix?: string): Promise<{ ok: boolean; deviceName?: string; error?: string }>;
  bluetoothStatus(): Promise<{
    state: 'poweredOn' | 'poweredOff' | 'unauthorized' | 'unsupported' | 'unknown';
    connectedDevice?: string;
  }>;
  shareVaultBackup?(json: string): Promise<boolean>;
  keychainGet(key: string): Promise<string | null>;
  keychainSet(key: string, value: string): Promise<boolean>;
  keychainDelete(key: string): Promise<boolean>;
}

declare global {
  interface Window { gxbrainNative?: GXBrainNativeBridge }
}
