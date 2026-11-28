import type {
  ChatRequest,
  ChatStreamCallbacks,
  CipherPacket,
  ClientAction,
  VaultItem,
  VaultMeta,
  VaultMetaInput,
  VaultNamespace,
  FolCourseDetail,
  FolSummary,
  FolTopicContent,
  HistoryTurn,
  LightsSnapshot,
  LightState,
  SettingsData,
  SystemStatus,
  VoicesResponse,
} from './types';

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) {
    window.location.reload();
    throw new ApiError(401, 'Authentication required');
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) msg = String(data.error);
      else if (data?.message) msg = String(data.message);
    } catch {
      const txt = await res.text().catch(() => '');
      if (txt) msg = txt.slice(0, 200);
    }
    throw new ApiError(res.status, msg);
  }
  return (await res.json()) as T;
}

export function fetchStatus(): Promise<SystemStatus> {
  return requestJson<SystemStatus>('/api/status');
}

export function fetchSettings(): Promise<SettingsData> {
  return requestJson<SettingsData>('/api/settings');
}

export function patchSettings(patch: Partial<SettingsData>): Promise<SettingsData> {
  return requestJson<SettingsData>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function fetchVoices(): Promise<VoicesResponse> {
  return requestJson<VoicesResponse>('/api/voices');
}

export async function synthesizeTts(text: string, voice?: string, speed?: number): Promise<ArrayBuffer> {
  const res = await fetch('/api/tts', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, ...(voice ? { voice } : {}), ...(speed ? { speed } : {}) }),
  });
  if (res.status === 401) {
    window.location.reload();
    throw new ApiError(401, 'Authentication required');
  }
  if (!res.ok) {
    const err = await res.text().catch(() => `TTS failed (${res.status})`);
    throw new ApiError(res.status, err);
  }
  return res.arrayBuffer();
}

export async function transcribeAudio(blob: Blob): Promise<{ text: string; stt_ms: number }> {
  const form = new FormData();
  const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  form.append('audio', blob, `recording.${ext}`);
  return requestJson<{ text: string; stt_ms: number }>('/api/transcribe', {
    method: 'POST',
    body: form,
  });
}

export async function streamChat(
  payload: ChatRequest,
  callbacks: ChatStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload),
    signal,
  });

  if (res.status === 401) {
    window.location.reload();
    throw new ApiError(401, 'Authentication required');
  }
  if (!res.ok || !res.body) {
    const msg = await res.text().catch(() => `Chat failed (${res.status})`);
    throw new ApiError(res.status, msg || `Chat failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    switch (eventName) {
      case 'session':
        if (typeof parsed.session_id === 'string') callbacks.onSession?.(parsed.session_id);
        break;
      case 'tool_start':
        callbacks.onToolStart?.({
          id: String(parsed.id ?? ''),
          name: String(parsed.name ?? ''),
          arguments: (parsed.arguments as Record<string, unknown>) ?? {},
        });
        break;
      case 'tool_result':
        callbacks.onToolResult?.({
          id: String(parsed.id ?? ''),
          name: String(parsed.name ?? ''),
          ok: Boolean(parsed.ok),
          summary: String(parsed.summary ?? ''),
        });
        break;
      case 'client_action': {
        if (typeof parsed?.id !== 'string') break;
        const lights = parsed.target === 'lights' && Array.isArray(parsed.frames_hex) && parsed.state;
        const fact = parsed.target === 'vault' && parsed.op === 'add_fact' && typeof parsed.fact === 'string';
        const forget = parsed.target === 'vault' && parsed.op === 'forget_fact' && typeof parsed.query === 'string';
        if (lights || fact || forget) callbacks.onClientAction?.(parsed as unknown as ClientAction);
        break;
      }
      case 'delta':
        if (typeof parsed.text === 'string') callbacks.onDelta?.(parsed.text);
        break;
      case 'audio_chunk':
        callbacks.onAudioChunk?.({
          seq: Number(parsed.seq ?? 0),
          text: String(parsed.text ?? ''),
          audio_b64: String(parsed.audio_b64 ?? ''),
          mime: String(parsed.mime ?? 'audio/wav'),
        });
        break;
      case 'done':
        callbacks.onDone?.({
          turn_id: typeof parsed.turn_id === 'number' ? parsed.turn_id : undefined,
          text: String(parsed.text ?? ''),
          tools: Array.isArray(parsed.tools) ? (parsed.tools as any[]) : [],
          timings: parsed.timings as any,
        });
        break;
      case 'error':
        callbacks.onError?.(String(parsed.message ?? 'Assistant error'));
        break;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      dispatchBlock(block);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    dispatchBlock(buffer);
  }
}

export function fetchLights(): Promise<LightsSnapshot> {
  return requestJson<LightsSnapshot>('/api/lights');
}

export function sendLightAction(body: {
  action: 'on' | 'off' | 'colour' | 'brightness' | 'mode' | 'scene' | 'save_scene';
  colour?: string;
  brightness?: number;
  mode?: string;
  scene?: string;
}): Promise<{ ok: boolean; message: string; state: LightState }> {
  return requestJson('/api/lights', { method: 'POST', body: JSON.stringify(body) });
}

export function fetchFolSummary(): Promise<FolSummary> {
  return requestJson<FolSummary>('/api/fol/summary');
}

export function fetchFolCourse(courseId: string): Promise<FolCourseDetail> {
  return requestJson<FolCourseDetail>(`/api/fol/course/${encodeURIComponent(courseId)}`);
}

export function fetchFolTopicContent(courseId: string, topicId: string): Promise<FolTopicContent> {
  return requestJson<FolTopicContent>('/api/fol/topic-content', {
    method: 'POST',
    body: JSON.stringify({ course_id: courseId, topic_id: topicId }),
  });
}

export function fetchKnowledge(): Promise<{ facts: string[] }> {
  return requestJson<{ facts: string[] }>('/api/knowledge');
}

export function addKnowledge(fact: string): Promise<{ ok: boolean; facts: string[] }> {
  return requestJson('/api/knowledge', { method: 'POST', body: JSON.stringify({ fact }) });
}

export function deleteKnowledge(fact: string): Promise<{ ok: boolean; facts: string[] }> {
  return requestJson('/api/knowledge', { method: 'DELETE', body: JSON.stringify({ fact }) });
}

export function fetchHistory(query = '', limit = 40): Promise<{ turns: HistoryTurn[] }> {
  const qs = new URLSearchParams();
  if (query.trim()) qs.set('q', query.trim());
  qs.set('limit', String(limit));
  return requestJson<{ turns: HistoryTurn[] }>(`/api/history?${qs.toString()}`);
}

export function deleteHistoryTurn(id: number): Promise<{ ok: boolean }> {
  return requestJson(`/api/history/${id}`, { method: 'DELETE' });
}

export function clearAllHistory(): Promise<{ ok: boolean; deleted: number }> {
  return requestJson('/api/history', { method: 'DELETE' });
}

export function fetchVaultMeta(): Promise<VaultMeta> {
  return requestJson('/api/vault/meta', { cache: 'no-store' });
}

export function putVaultMeta(meta: VaultMetaInput): Promise<VaultMeta> {
  return requestJson('/api/vault/meta', { method: 'PUT', body: JSON.stringify(meta) });
}

export function fetchVaultItems(namespace: VaultNamespace): Promise<{ namespace: VaultNamespace; items: VaultItem[] }> {
  return requestJson(`/api/vault/${namespace}`, { cache: 'no-store' });
}

export function putVaultItem(namespace: VaultNamespace, id: string, packet: CipherPacket): Promise<{ ok: boolean }> {
  return requestJson(`/api/vault/${namespace}/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(packet),
  });
}

export function deleteVaultItems(namespace: VaultNamespace, id?: string): Promise<{ ok: boolean }> {
  const path = id === undefined ? '' : `/${encodeURIComponent(id)}`;
  return requestJson(`/api/vault/${namespace}${path}`, { method: 'DELETE' });
}

export function unlockSealedSecrets(passphrase: string): Promise<{ ok: boolean; unlocked: boolean }> {
  return requestJson('/api/secrets/unlock', { method: 'POST', body: JSON.stringify({ passphrase }) });
}
