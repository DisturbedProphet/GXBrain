import type { CipherPacket, VaultNamespace } from './types';

export const VAULT_ITERATIONS = 600_000;
const CANARY = 'gxbrain-vault-ok-v1';
const CANARY_AAD = 'gxbrain:v1:canary';
const KEYCHAIN_KEY = 'vault_passphrase';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

export function createVaultSalt(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export async function deriveVaultKey(passphrase: string, salt: string | Uint8Array): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) throw new Error('Open GXBrain over HTTPS to use the vault.');
  const saltBytes = typeof salt === 'string' ? fromBase64Url(salt) : new Uint8Array(salt);
  if (saltBytes.length !== 16) throw new Error('Invalid vault salt.');
  const normalized = passphrase.normalize('NFC');
  const material = await crypto.subtle.importKey('raw', encoder.encode(normalized), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: VAULT_ITERATIONS },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function seal(key: CryptoKey, aad: string, plaintext: string): Promise<CipherPacket> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
    key, encoder.encode(plaintext),
  );
  return { iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

async function open(key: CryptoKey, aad: string, iv: string, ciphertext: string): Promise<string> {
  const nonce = fromBase64Url(iv);
  if (nonce.length !== 12) throw new Error('Invalid vault IV.');
  return decoder.decode(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(aad), tagLength: 128 },
    key, fromBase64Url(ciphertext),
  ));
}

export function encryptJson(key: CryptoKey, namespace: VaultNamespace, itemId: string, data: unknown): Promise<CipherPacket> {
  return seal(key, `gxbrain:v1:${namespace}:${itemId}`, JSON.stringify(data));
}

export async function decryptJson<T>(key: CryptoKey, namespace: VaultNamespace, itemId: string, iv: string, ciphertext: string): Promise<T> {
  return JSON.parse(await open(key, `gxbrain:v1:${namespace}:${itemId}`, iv, ciphertext)) as T;
}

export function createCanary(key: CryptoKey): Promise<CipherPacket> {
  return seal(key, CANARY_AAD, CANARY);
}

export async function verifyCanary(key: CryptoKey, iv: string, ciphertext: string): Promise<boolean> {
  try {
    return await open(key, CANARY_AAD, iv, ciphertext) === CANARY;
  } catch {
    return false;
  }
}

export const getSavedPassphrase = () => window.gxbrainNative?.keychainGet(KEYCHAIN_KEY);
export const savePassphrase = (value: string) => window.gxbrainNative?.keychainSet(KEYCHAIN_KEY, value);
export const deleteSavedPassphrase = () => window.gxbrainNative?.keychainDelete(KEYCHAIN_KEY);
