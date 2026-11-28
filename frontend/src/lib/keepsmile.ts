import type { LightScene, LightState } from './types';

export const WAKE_Q = new Uint8Array([0xfa, 0x01, 0x00, 0xef]);
export const STATE_Q = new Uint8Array([0x5f, 0x01, 0x00, 0xf5]);
export const ON = new Uint8Array([0x5b, 0xf0, 0x00, 0xb5]);
export const OFF = new Uint8Array([0x5b, 0x0f, 0x00, 0xb5]);
export const MODE_RESET = new Uint8Array([0x5a, 0x0a, 0x0f, 0x03, 0x05, 0xa5]);
export const MODES = { solid: 0, fade: 1, pulse: 2, rainbow: 3, strobe: 4, flow: 5 };
const SERVICE = '0000afd0-0000-1000-8000-00805f9b34fb';
const WRITE = '0000afd1-0000-1000-8000-00805f9b34fb';
const UNREACHABLE = 'Could not reach the light strip. Check that it has power and is in range.';
const UNSUPPORTED = 'Open in GXBrain App or Bluefy for Bluetooth';

export const DEFAULT_LIGHT_STATE: LightState = {
  on: false, rgb: [255, 255, 255], hex: '#ffffff', brightness: 60, mode: 'solid', active_scene: null,
};

export const DEFAULT_LIGHT_SCENES: Record<string, LightScene> = {
  focus: { rgb: [255, 255, 255], hex: '#ffffff', brightness: 100, mode: 'solid' },
  relax: { rgb: [255, 180, 110], hex: '#ffb46e', brightness: 40, mode: 'solid' },
  movie: { rgb: [0, 0, 255], hex: '#0000ff', brightness: 15, mode: 'solid' },
  night: { rgb: [255, 100, 0], hex: '#ff6400', brightness: 5, mode: 'solid' },
  ice: { rgb: [125, 211, 252], hex: '#7dd3fc', brightness: 70, mode: 'solid' },
};

export function usesPhoneLights(serverMode: 'client' | 'local_ble' | undefined) {
  return serverMode === 'client';
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function timeSyncFrame(now: Date) {
  return new Uint8Array([0xa0, 0, now.getFullYear() % 100, now.getMonth() + 1, now.getDate(),
    now.getHours(), now.getMinutes(), now.getSeconds(), now.getDay(), 0, 0x0a]);
}

export function colorFrame(red: number, green: number, blue: number, brightness: number) {
  return new Uint8Array([0x5a, 0x00, 0x01, clamp(red, 0, 255), clamp(green, 0, 255),
    clamp(blue, 0, 255), 0x00, clamp(brightness, 1, 100), 0x00, 0xa5]);
}

export function modeFrame(modeId: number, tempo = 4) {
  return new Uint8Array([0x5a, 0x0a, 0xf0, modeId, 8 - clamp(tempo - 1, 0, 7), 0xa5]);
}

type StripState = Pick<LightState, 'on' | 'rgb' | 'brightness' | 'mode'>;

export function buildFramesForState(previous: StripState | undefined, next: StripState, now = new Date()) {
  const handshake = [WAKE_Q, timeSyncFrame(now), STATE_Q];
  if (!next.on) return [...handshake, OFF];
  if (next.mode !== 'solid') {
    if (!Object.hasOwn(MODES, next.mode)) throw new Error('Unsupported KeepSmile effect.');
    return [...handshake, ON, modeFrame(MODES[next.mode as keyof typeof MODES])];
  }
  const reset = previous && previous.mode !== 'solid' ? [MODE_RESET] : [];
  return [...handshake, ON, ...reset, colorFrame(...next.rgb, next.brightness)];
}

export function toHexList(frames: readonly Uint8Array[]): string[] {
  return frames.map(frame => Array.from(frame, byte => byte.toString(16).padStart(2, '0')).join(''));
}

interface StripGatt {
  connect(): Promise<StripGatt>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<{
    getCharacteristic(uuid: string): Promise<{ writeValueWithoutResponse(frame: BufferSource): Promise<void> }>;
  }>;
}

interface StripDevice { name?: string; gatt?: StripGatt }
type DeviceFilter = { namePrefix: string } | { services: number[] };
interface WebBluetooth {
  requestDevice(options: { optionalServices: (number | string)[] } & (
    { filters: DeviceFilter[]; acceptAllDevices?: false } | { acceptAllDevices: true }
  )): Promise<StripDevice>;
}

function webBluetooth() {
  return (navigator as Navigator & { bluetooth?: WebBluetooth }).bluetooth;
}

export class HybridLightTransport {
  private device?: StripDevice;
  private deviceName?: string;
  private queue = Promise.resolve();

  getTransportInfo() {
    if (typeof window.gxbrainNative?.sendLightFrames === 'function') {
      return { mode: 'native', label: 'iPhone Bluetooth', deviceName: this.deviceName } as const;
    }
    if (typeof webBluetooth()?.requestDevice === 'function') {
      return { mode: 'web-ble', label: 'Web Bluetooth', deviceName: this.device?.name, paired: !!this.device } as const;
    }
    return { mode: 'unsupported', label: UNSUPPORTED } as const;
  }

  async pairDevice(acceptAllDevices = false) {
    const info = this.getTransportInfo();
    if (info.mode === 'native') return info;
    if (info.mode === 'unsupported') throw new Error(UNSUPPORTED);
    // Both chooser paths run directly from a tap to preserve browser user activation.
    this.device = await webBluetooth()!.requestDevice({
      optionalServices: [0xafd0, SERVICE],
      ...(acceptAllDevices ? { acceptAllDevices: true } : {
        filters: [{ namePrefix: 'KS03' }, { namePrefix: 'KeepSmile' }, { namePrefix: 'ELK-BLEDOM' }, { services: [0xafd0] }],
      }),
    });
    return this.getTransportInfo();
  }

  sendState(previous: StripState | undefined, next: StripState): Promise<void> {
    return this.enqueue(() => toHexList(buildFramesForState(previous, next)));
  }

  sendRawFramesHex(framesHex: string[]): Promise<void> {
    return this.enqueue(() => framesHex);
  }

  private enqueue(frames: () => string[]) {
    const work = this.queue.then(() => this.send(frames()));
    this.queue = work.catch(() => {});
    return work;
  }

  private async send(framesHex: string[]) {
    if (!framesHex.length) return;
    if (framesHex.some(hex => typeof hex !== 'string' || !/^(?:[a-f\d]{2})+$/i.test(hex))) {
      throw new Error('Invalid KeepSmile frame.');
    }
    const info = this.getTransportInfo();
    if (info.mode === 'unsupported') throw new Error(UNSUPPORTED);
    if (info.mode === 'native') {
      const result = await window.gxbrainNative!.sendLightFrames(framesHex);
      if (!result.ok) throw new Error(result.error || UNREACHABLE);
      this.deviceName = result.deviceName;
      return;
    }
    if (!this.device) throw new Error('Tap Connect Strip in Lights to pair over Bluetooth.');
    const gatt = this.device.gatt;
    if (!gatt) throw new Error(UNREACHABLE);
    try {
      const server = await gatt.connect();
      const service = await server.getPrimaryService(SERVICE);
      const characteristic = await service.getCharacteristic(WRITE);
      for (const hex of framesHex) {
        const frame = Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));
        await characteristic.writeValueWithoutResponse(frame);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    } catch {
      throw new Error(UNREACHABLE);
    } finally {
      gatt.disconnect();
    }
  }
}

export const lightTransport = new HybridLightTransport();
