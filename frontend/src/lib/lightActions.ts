import { buildFramesForState, DEFAULT_LIGHT_SCENES, DEFAULT_LIGHT_STATE, MODES, toHexList } from './keepsmile';
import type { LightScene, LightState } from './types';

export const LIGHT_COLOURS: Record<string, LightState['rgb']> = {
  red: [255, 0, 0], orange: [255, 100, 0], yellow: [255, 210, 0],
  green: [0, 255, 0], cyan: [0, 255, 255], blue: [0, 0, 255],
  purple: [160, 32, 240], pink: [255, 60, 150], white: [255, 255, 255],
  'warm white': [255, 180, 110], ice: [186, 230, 253],
};

const hexOf = (rgb: LightState['rgb']) =>
  '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');

export function parseColour(value: string): LightState['rgb'] {
  const name = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (Object.hasOwn(LIGHT_COLOURS, name)) return [...LIGHT_COLOURS[name]];
  if (!/^#?[0-9a-f]{6}$/.test(name)) {
    throw new Error('Use a colour name or a six-digit hex colour.');
  }
  const code = name.replace(/^#/, '');
  return [parseInt(code.slice(0, 2), 16), parseInt(code.slice(2, 4), 16), parseInt(code.slice(4), 16)];
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(message);
  return value.trim();
}

function brightness(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new Error('Brightness must be an integer from 1 to 100.');
  }
  return value;
}

export function buildLightAction(
  args: Record<string, unknown>,
  currentState: LightState = DEFAULT_LIGHT_STATE,
  scenes: Record<string, LightScene> = {},
  now?: Date,
): { spoken: string; nextState: LightState; framesHex: string[]; savedScene: { name: string; scene: LightScene } | null } {
  let nextState = { ...currentState, hex: hexOf(currentState.rgb) };
  let spoken: string;
  switch (args.action) {
    case 'status':
      spoken = nextState.on
        ? `The lights are on at ${nextState.brightness} percent, in ${nextState.mode} mode${nextState.active_scene ? ` with the ${nextState.active_scene} scene` : ''}.`
        : 'The lights are off.';
      return { spoken, nextState, framesHex: [], savedScene: null };
    case 'save_scene': {
      const name = requiredString(args.scene, 'Which scene?').toLowerCase();
      const { rgb, hex, mode, brightness } = nextState;
      return {
        spoken: `Saved the scene ${name}.`, nextState, framesHex: [],
        savedScene: { name, scene: { rgb: [...rgb], hex, mode, brightness } },
      };
    }
    case 'on':
    case 'off':
      nextState.on = args.action === 'on';
      spoken = `The lights are ${args.action}.`;
      break;
    case 'colour': {
      const rgb = parseColour(requiredString(args.colour, 'Which colour?'));
      const hex = hexOf(rgb);
      const level = Object.hasOwn(args, 'brightness') ? brightness(args.brightness) : nextState.brightness;
      nextState = { ...nextState, on: true, rgb, hex, brightness: level, mode: 'solid', active_scene: null };
      const name = Object.keys(LIGHT_COLOURS).find(key => hexOf(LIGHT_COLOURS[key]) === hex) ?? hex;
      spoken = `The lights are now ${name}.`;
      break;
    }
    case 'brightness': {
      const level = brightness(args.brightness);
      nextState = { ...nextState, on: true, brightness: level, mode: 'solid', active_scene: null };
      spoken = `The lights are at ${level} percent.`;
      break;
    }
    case 'mode': {
      const mode = requiredString(args.mode, 'Which mode?').toLowerCase();
      if (!Object.hasOwn(MODES, mode)) throw new Error('Choose one of these modes: ' + Object.keys(MODES).join(', '));
      nextState = { ...nextState, on: true, mode, active_scene: null };
      spoken = `The lights are on ${mode}.`;
      break;
    }
    case 'scene': {
      const name = requiredString(args.scene, 'Which scene?').toLowerCase();
      const available = { ...DEFAULT_LIGHT_SCENES, ...scenes };
      if (!Object.hasOwn(available, name)) throw new Error(`There's no scene called ${name}.`);
      const scene = available[name];
      nextState = { ...scene, hex: hexOf(scene.rgb), on: true, active_scene: name };
      spoken = `The lights are set to ${name}.`;
      break;
    }
    default:
      throw new Error('Choose a valid lights action.');
  }
  return { spoken, nextState, framesHex: toHexList(buildFramesForState(currentState, nextState, now)), savedScene: null };
}
