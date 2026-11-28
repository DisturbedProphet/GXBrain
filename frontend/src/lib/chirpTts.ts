import { DEFAULT_CHIRP3_VOICE } from './staticConfig';
import type { VoiceInfo } from './types';

function voices(accent: 'US' | 'UK', gender: 'male' | 'female', names: string[]): VoiceInfo[] {
  return names.map(name => ({
    id: 'en-' + (accent === 'UK' ? 'GB' : 'US') + '-Chirp3-HD-' + name,
    name: accent === 'UK' ? name + ' (UK)' : name,
    accent,
    gender,
  }));
}

export const CHIRP3_VOICES: VoiceInfo[] = [
  ...voices('US', 'male', ['Charon', 'Fenrir', 'Orus', 'Puck', 'Algenib', 'Enceladus', 'Iapetus']),
  ...voices('US', 'female', ['Aoede', 'Kore', 'Leda', 'Zephyr', 'Callirrhoe', 'Sulafat']),
  ...voices('UK', 'male', ['Charon', 'Fenrir', 'Orus', 'Puck']),
  ...voices('UK', 'female', ['Aoede', 'Kore', 'Zephyr']),
];

export function resolveChirp3Voice(voiceId?: string): string {
  return voiceId && /^[a-z]{2}-[A-Z]{2}-Chirp3-HD-[A-Za-z]+$/.test(voiceId)
    ? voiceId : DEFAULT_CHIRP3_VOICE;
}

export function languageFromVoice(voiceId: string): string {
  return voiceId.split('-', 2).join('-');
}

export function cleanForSpeech(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/gi, url => url.match(/[.!?,;:]*$/)?.[0] ?? '')
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gm, '')
    .replace(/[\x60*_~#]/g, '')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim().replace(/\s+/g, ' ');
}

export class SentenceSplitter {
  private buffer = '';

  feed(text: string): string[] {
    this.buffer += text;
    const chunks: string[] = [];
    let end = 0;
    for (const boundary of this.buffer.matchAll(/[.!?]["'”’*_~\x60]*(?=\s)|\n/g)) {
      const next = boundary.index + boundary[0].length;
      const sentence = this.buffer.slice(end, next).trim();
      if (Array.from(sentence).length >= 28) {
        chunks.push(sentence);
        end = next;
      }
    }
    this.buffer = this.buffer.slice(end).trimStart();
    return chunks;
  }

  flush(): string {
    const remainder = this.buffer.trim();
    this.buffer = '';
    return remainder;
  }
}

function requestError(status: number): Error {
  switch (status) {
    case 400: return new Error('Cloud Text-to-Speech rejected the request. Check your API key and selected Chirp voice.');
    case 401: return new Error('Cloud Text-to-Speech could not authenticate. Check your Google Cloud API key.');
    case 403: return new Error('Cloud Text-to-Speech was denied. Enable the Cloud Text-to-Speech API in your Google Cloud project and check the key restrictions.');
    case 429: return new Error('Cloud Text-to-Speech reached its quota or rate limit. Try again shortly or check your Google Cloud quota.');
    default: return new Error('Cloud Text-to-Speech failed (HTTP ' + status + ').');
  }
}

export async function synthesizeChirp3(
  text: string,
  opts: { apiKey: string; voice?: string; speed?: number; signal?: AbortSignal },
): Promise<{ audioBase64: string; buffer: ArrayBuffer; mime: 'audio/mpeg' }> {
  const key = opts.apiKey.trim();
  if (!key) throw new Error('Add a Google Cloud Text-to-Speech API key first.');
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error('Enter some text to speak.');
  const name = resolveChirp3Voice(opts.voice);
  const speed = opts.speed ?? 1;
  const speakingRate = Number.isNaN(speed) ? 1 : Math.max(0.75, Math.min(1.35, speed));
  const url = 'https://texttospeech.googleapis.com/v1/text:synthesize';
  const send = (includeRate: boolean) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    signal: opts.signal,
    body: JSON.stringify({
      input: { text: clean },
      voice: { languageCode: languageFromVoice(name), name },
      audioConfig: { audioEncoding: 'MP3', ...(includeRate ? { speakingRate } : {}) },
    }),
  });

  let response = await send(true);
  if (response.status === 400 && /speaking_?rate/i.test(await response.text())) {
    response = await send(false);
  }
  if (!response.ok) throw requestError(response.status);
  const payload: { audioContent?: unknown } = await response.json();
  if (typeof payload.audioContent !== 'string' || !payload.audioContent) {
    throw new Error('Cloud Text-to-Speech returned no audio.');
  }
  const decoded = atob(payload.audioContent);
  const buffer = new ArrayBuffer(decoded.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return { audioBase64: payload.audioContent, buffer, mime: 'audio/mpeg' };
}

export async function testChirpTtsKey(apiKey: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
  try {
    await synthesizeChirp3('Hi.', { apiKey, signal });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Cloud Text-to-Speech connection failed.' };
  }
}
