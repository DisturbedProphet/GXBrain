export interface AudioMeter {
  rms: number;
  spectrum: Float32Array;
}

let sharedContext: AudioContext | undefined;

function unlockContext() {
  const Context = window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  sharedContext ??= new Context();
  if (sharedContext.state !== 'running') void sharedContext.resume().catch(() => {});
  return sharedContext;
}

class Meter {
  readonly node: AnalyserNode;
  private readonly wave = new Float32Array(512);
  private readonly bins = new Uint8Array(256);
  private readonly result: AudioMeter = { rms: 0, spectrum: new Float32Array(30) };

  constructor(private readonly context: AudioContext) {
    this.node = context.createAnalyser();
    this.node.fftSize = 512;
    this.node.smoothingTimeConstant = 0.6;
  }

  sample(): AudioMeter {
    this.node.getFloatTimeDomainData(this.wave);
    this.node.getByteFrequencyData(this.bins);
    let energy = 0;
    for (const value of this.wave) energy += value * value;
    const rms = Math.sqrt(energy / this.wave.length);
    this.result.rms = Math.min(1, Math.pow(Math.max(0, (rms - 0.02) / 0.98), 0.6));
    this.result.spectrum.forEach((previous, index, spectrum) => {
      const hz = 90 * Math.pow(6000 / 90, index / (spectrum.length - 1));
      const bin = Math.min(this.bins.length - 1, Math.max(1, Math.round(hz * 512 / this.context.sampleRate)));
      const target = this.bins[bin] / 255;
      spectrum[index] = previous + (target - previous) * (target > previous ? 0.55 : 0.12);
    });
    return this.result;
  }
}

export class VoiceAudioController {
  private context?: AudioContext;
  private output?: Meter;
  private gain?: GainNode;
  private generation = 0;
  private decodeQueue: Promise<void> = Promise.resolve();
  private sources = new Set<AudioBufferSourceNode>();
  private nextStart = 0;
  private playing = false;
  onPlayingChange?: (playing: boolean) => void;

  unlock() {
    this.context = unlockContext();
    if (!this.output) {
      this.output = new Meter(this.context);
      this.output.node.connect(this.context.destination);
    }
  }

  sample() {
    return this.playing ? this.output?.sample() : undefined;
  }

  enqueueBase64Wav(b64: string) {
    const binary = atob(b64);
    return this.playArrayBuffer(Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer);
  }

  playArrayBuffer(buffer: ArrayBuffer): Promise<void> {
    this.unlock();
    const context = this.context!;
    const generation = this.generation;
    const task = this.decodeQueue.then(async () => {
      if (generation !== this.generation) return;
      const decoded = await context.decodeAudioData(buffer);
      if (generation !== this.generation) return;

      if (!this.gain) {
        this.gain = context.createGain();
        this.gain.connect(this.output!.node);
      }
      const source = context.createBufferSource();
      source.buffer = decoded;
      source.connect(this.gain);
      const start = Math.max(context.currentTime, this.nextStart);
      this.nextStart = start + decoded.duration;
      this.sources.add(source);
      source.onended = () => {
        source.disconnect();
        if (!this.sources.delete(source)) return;
        if (!this.sources.size) this.setPlaying(false);
      };
      source.start(start);
      this.setPlaying(true);
    });
    this.decodeQueue = task.catch(() => {});
    return task;
  }

  stopPlayback(fade = 0) {
    this.generation++;
    this.decodeQueue = Promise.resolve();
    const gain = this.gain;
    const stopAt = (this.context?.currentTime ?? 0) + fade;
    if (gain && fade) {
      gain.gain.cancelScheduledValues(this.context!.currentTime);
      gain.gain.setValueAtTime(gain.gain.value, this.context!.currentTime);
      gain.gain.linearRampToValueAtTime(0, stopAt);
    }
    for (const source of this.sources) source.stop(stopAt);
    this.sources.clear();
    this.gain = undefined;
    if (gain) {
      if (fade) window.setTimeout(() => gain.disconnect(), fade * 1000 + 20);
      else gain.disconnect();
    }
    this.nextStart = 0;
    this.setPlaying(false);
  }

  private setPlaying(playing: boolean) {
    if (this.playing === playing) return;
    this.playing = playing;
    this.onPlayingChange?.(playing);
  }
}

export class MicRecorder {
  private stream?: MediaStream;
  private recorder?: MediaRecorder;
  private input?: MediaStreamAudioSourceNode;
  private meter?: Meter;
  private result?: Promise<Blob>;
  private generation = 0;

  async start() {
    const context = unlockContext();
    const generation = ++this.generation;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    if (generation !== this.generation) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    try {
      const webM = 'audio/webm;codecs=opus';
      const safari = /iPad|iPhone|iPod/.test(navigator.userAgent) || navigator.vendor === 'Apple Computer, Inc.';
      const preferred = safari ? ['audio/mp4', webM] : [webM, 'audio/mp4'];
      const mimeType = [...preferred, 'audio/webm', 'audio/ogg;codecs=opus']
        .find((mime) => MediaRecorder.isTypeSupported?.(mime));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      this.recorder = recorder;
      this.result = new Promise<Blob>((resolve, reject) => {
        recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
        recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type }));
        recorder.onerror = () => reject(new Error('Microphone recording failed'));
      });
      void this.result.catch(() => {});
      this.meter = new Meter(context);
      this.input = context.createMediaStreamSource(stream);
      this.input.connect(this.meter.node);
      recorder.start();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  sample() {
    return this.meter?.sample();
  }

  async stop(): Promise<Blob> {
    this.generation++;
    const result = this.result;
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } finally {
      this.release();
    }
    return (await result) ?? new Blob();
  }

  private release() {
    this.input?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    this.input = undefined;
    this.meter = undefined;
    this.recorder = undefined;
    this.result = undefined;
  }
}
