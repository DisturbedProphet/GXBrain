#!/usr/bin/env node
/**
 * Encrypts GXBrain API credentials into frontend/public/vault-seed.json using
 * the exact WebCrypto PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM contract.
 *
 * Reads secret values from file paths passed via environment variables so keys
 * and passphrases never appear in process arguments or shell history:
 *   SEED_PASSPHRASE_FILE (required, >= 12 chars; 20+ chars / 4+ words recommended)
 *   SEED_GEMINI_KEY_FILE (required)
 *   SEED_GCP_TTS_KEY_FILE (optional; defaults to Gemini key if empty/unset)
 *   SEED_FOL_URL_FILE (optional)
 *   SEED_FOL_TOKEN_FILE (optional)
 *   SEED_GEMINI_MODEL (optional; defaults to gemini-3.5-flash-lite)
 *   SEED_OUT (optional; defaults to frontend/public/vault-seed.json)
 */
import { webcrypto as crypto } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ITERATIONS = 600_000;
const CANARY = 'gxbrain-vault-ok-v1';
const CANARY_AAD = 'gxbrain:v1:canary';
const CREDS_AAD = 'gxbrain:v1:credentials:main';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

async function readSecretFile(envName) {
  const filePath = process.env[envName];
  if (!filePath) return '';
  return (await readFile(filePath, 'utf8')).trim();
}

async function deriveKey(passphrase, saltBytes) {
  const normalized = passphrase.normalize('NFC');
  const material = await crypto.subtle.importKey('raw', encoder.encode(normalized), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function seal(key, aad, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
    key,
    encoder.encode(plaintext),
  );
  return { iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ct)) };
}

async function open(key, aad, iv, ciphertext) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: encoder.encode(aad), tagLength: 128 },
    key,
    fromBase64Url(ciphertext),
  );
  return decoder.decode(plain);
}

const passphrase = await readSecretFile('SEED_PASSPHRASE_FILE');
if (passphrase.normalize('NFC').length < 12) {
  console.error('Passphrase must be at least 12 characters.');
  process.exit(1);
}

const geminiApiKey = await readSecretFile('SEED_GEMINI_KEY_FILE');
const rawTtsKey = await readSecretFile('SEED_GCP_TTS_KEY_FILE');
const gcpTtsApiKey = rawTtsKey || geminiApiKey;
const rawFolUrl = await readSecretFile('SEED_FOL_URL_FILE');
const folUrl = rawFolUrl ? rawFolUrl.replace(/\/+$/, '') : '';
const folToken = await readSecretFile('SEED_FOL_TOKEN_FILE');
const geminiModel = (process.env.SEED_GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

const credentials = { geminiApiKey, gcpTtsApiKey, geminiModel, folUrl, folToken };
const saltBytes = crypto.getRandomValues(new Uint8Array(16));
const key = await deriveKey(passphrase, saltBytes);
const now = new Date().toISOString();

const canary = await seal(key, CANARY_AAD, CANARY);
const credsPacket = await seal(key, CREDS_AAD, JSON.stringify(credentials));

const payload = {
  version: 1,
  exported_at: now,
  meta: {
    initialized: true,
    version: 1,
    salt: toBase64Url(saltBytes),
    iterations: ITERATIONS,
    canary_iv: canary.iv,
    canary_ct: canary.ciphertext,
    updated_at: now,
  },
  items: [
    {
      namespace: 'credentials',
      id: 'main',
      iv: credsPacket.iv,
      ciphertext: credsPacket.ciphertext,
      updated_at: now,
    },
  ],
};

// Self-verify round-trip decryption before writing
const verifyKey = await deriveKey(passphrase, fromBase64Url(payload.meta.salt));
const verifiedCanary = await open(verifyKey, CANARY_AAD, payload.meta.canary_iv, payload.meta.canary_ct);
const verifiedCreds = JSON.parse(await open(verifyKey, CREDS_AAD, payload.items[0].iv, payload.items[0].ciphertext));
if (verifiedCanary !== CANARY || verifiedCreds.geminiApiKey !== geminiApiKey || verifiedCreds.folToken !== folToken) {
  throw new Error('Round-trip verification failed.');
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outPath = process.env.SEED_OUT || path.join(rootDir, 'frontend', 'public', 'vault-seed.json');
await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

console.log(JSON.stringify({
  ok: true,
  outPath,
  hasGeminiKey: Boolean(geminiApiKey),
  hasGcpTtsKey: Boolean(gcpTtsApiKey),
  reusedGeminiForTts: !rawTtsKey && Boolean(geminiApiKey),
  hasFolUrl: Boolean(folUrl),
  hasFolToken: Boolean(folToken),
  geminiModel,
}));
