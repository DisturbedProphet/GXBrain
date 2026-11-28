import { VAULT_ITERATIONS } from './crypto';
import type { CipherPacket, VaultBackupPayload, VaultItem, VaultMeta, VaultMetaInput, VaultNamespace } from './types';

type InitializedMeta = Extract<VaultMeta, { initialized: true }>;
type StoredItem = VaultBackupPayload['items'][number];

const namespaces = new Set<VaultNamespace>(['facts', 'history', 'scenes', 'settings', 'credentials']);
const unavailableErrors = new Set(['SecurityError', 'InvalidStateError', 'NotSupportedError', 'UnknownError']);
let memoryMeta: InitializedMeta | undefined;
let memoryItems = new Map<string, StoredItem>();
let database: Promise<IDBDatabase | undefined> | undefined;

function openDatabase(): Promise<IDBDatabase | undefined> {
  if (database) return database;
  database = new Promise<IDBDatabase | undefined>((resolve, reject) => {
    let request: IDBOpenDBRequest | undefined;
    try {
      request = globalThis.indexedDB?.open('gxbrain-e2ee-v1', 1);
    } catch (error) {
      if (error instanceof DOMException && unavailableErrors.has(error.name)) resolve(undefined);
      else reject(error);
      return;
    }
    if (!request) {
      resolve(undefined);
      return;
    }

    const opening = request;
    let blocked = false;
    opening.onblocked = () => {
      blocked = true;
      reject(new Error('Close other GXBrain tabs and retry opening the vault.'));
    };
    opening.onupgradeneeded = () => {
      const db = opening.result;
      db.createObjectStore('meta');
      db.createObjectStore('items', { keyPath: ['namespace', 'id'] })
        .createIndex('by_namespace', 'namespace');
    };
    opening.onerror = () => {
      if (opening.error && unavailableErrors.has(opening.error.name)) resolve(undefined);
      else reject(opening.error);
    };
    opening.onsuccess = () => {
      const db = opening.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      db.onclose = () => { database = undefined; };
      resolve(db);
    };
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

function transact<T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    transaction.onabort = () => reject(transaction.error ?? new Error('Vault transaction was aborted.'));
    try {
      const result = run(transaction);
      transaction.oncomplete = () => resolve(result);
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function itemKey(namespace: VaultNamespace, id: string) {
  return JSON.stringify([namespace, id]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isBase64Url(value: unknown, minimum: number, maximum = Infinity): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  try {
    const length = atob(value.replace(/-/g, '+').replace(/_/g, '/')).length;
    return length >= minimum && length <= maximum;
  } catch {
    return false;
  }
}

function isMetaInput(value: unknown): value is VaultMetaInput {
  return isRecord(value) && value.iterations === VAULT_ITERATIONS &&
    isBase64Url(value.salt, 16, 16) && isBase64Url(value.canary_iv, 12, 12) && isBase64Url(value.canary_ct, 16);
}

function isItem(value: unknown): value is StoredItem {
  return isRecord(value) && namespaces.has(value.namespace as VaultNamespace) &&
    typeof value.id === 'string' && value.id.trim().length > 0 && isTimestamp(value.updated_at) &&
    isBase64Url(value.iv, 12, 12) && isBase64Url(value.ciphertext, 16);
}

function validateBackup(payload: unknown): VaultBackupPayload {
  if (!isRecord(payload) || payload.version !== 1 || !isTimestamp(payload.exported_at) ||
      !Array.isArray(payload.items)) {
    throw new Error('Invalid vault backup.');
  }
  const { meta } = payload;
  if (!isRecord(meta) || !isMetaInput(meta) || meta.initialized !== true ||
      meta.version !== 1 || !isTimestamp(meta.updated_at)) {
    throw new Error('Invalid vault backup metadata.');
  }

  const keys = new Set<string>();
  const items: StoredItem[] = [];
  for (const entry of payload.items) {
    if (!isItem(entry)) throw new Error('Invalid encrypted item in vault backup.');
    const { namespace, id, iv, ciphertext, updated_at } = entry;
    const key = itemKey(namespace, id);
    if (keys.has(key)) throw new Error('Duplicate item in vault backup.');
    keys.add(key);
    items.push({ namespace, id, iv, ciphertext, updated_at });
  }
  const { salt, iterations, canary_iv, canary_ct, updated_at } = meta;
  return {
    version: 1,
    exported_at: payload.exported_at,
    meta: { initialized: true, version: 1, salt, iterations, canary_iv, canary_ct, updated_at },
    items,
  };
}

export async function getLocalVaultMeta(): Promise<VaultMeta> {
  const db = await openDatabase();
  if (!db) return memoryMeta ? { ...memoryMeta } : { initialized: false };
  const request = await transact(db, ['meta'], 'readonly', transaction =>
    transaction.objectStore('meta').get('vault'));
  return request.result ?? { initialized: false };
}

export async function putLocalVaultMeta(input: VaultMetaInput): Promise<InitializedMeta> {
  if (!isMetaInput(input)) throw new Error('Invalid vault metadata.');
  const { salt, iterations, canary_iv, canary_ct } = input;
  const meta: InitializedMeta = {
    initialized: true, version: 1, salt, iterations, canary_iv, canary_ct, updated_at: new Date().toISOString(),
  };
  const db = await openDatabase();
  if (!db) {
    if (memoryMeta) throw new Error('Vault is already initialized.');
    memoryMeta = meta;
  } else {
    try {
      await transact(db, ['meta'], 'readwrite', transaction => transaction.objectStore('meta').add(meta, 'vault'));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'ConstraintError') {
        throw new Error('Vault is already initialized.');
      }
      throw error;
    }
  }
  return { ...meta };
}

export async function getLocalVaultItems(namespace: VaultNamespace): Promise<{ namespace: VaultNamespace; items: VaultItem[] }> {
  const db = await openDatabase();
  const rows: StoredItem[] = db
    ? (await transact(db, ['items'], 'readonly', transaction =>
        transaction.objectStore('items').index('by_namespace').getAll(namespace))).result
    : [...memoryItems.values()].filter(item => item.namespace === namespace);
  const items = rows.map(({ id, iv, ciphertext, updated_at }) => ({ id, iv, ciphertext, updated_at }));
  items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  return { namespace, items };
}

export async function putLocalVaultItem(namespace: VaultNamespace, id: string, packet: CipherPacket): Promise<{ ok: true; updated_at: string }> {
  const { iv, ciphertext } = packet;
  const updated_at = new Date().toISOString();
  const item = { namespace, id, iv, ciphertext, updated_at };
  if (!isItem(item)) throw new Error('Invalid encrypted vault item.');
  const db = await openDatabase();
  if (db) {
    await transact(db, ['items'], 'readwrite', transaction => transaction.objectStore('items').put(item));
  } else {
    memoryItems.set(itemKey(namespace, id), item);
  }
  return { ok: true, updated_at };
}

export async function deleteLocalVaultItems(namespace: VaultNamespace, id?: string): Promise<{ ok: true }> {
  const db = await openDatabase();
  if (!db) {
    if (id === undefined) {
      for (const [key, item] of memoryItems) {
        if (item.namespace === namespace) memoryItems.delete(key);
      }
    } else {
      memoryItems.delete(itemKey(namespace, id));
    }
  } else {
    await transact(db, ['items'], 'readwrite', transaction => {
      const items = transaction.objectStore('items');
      if (id !== undefined) {
        items.delete([namespace, id]);
        return;
      }
      const request = items.index('by_namespace').openCursor(namespace);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
    });
  }
  return { ok: true };
}

export async function exportLocalVaultBackup(): Promise<VaultBackupPayload> {
  const db = await openDatabase();
  let meta: InitializedMeta | undefined;
  let items: StoredItem[];
  if (db) {
    const requests = await transact(db, ['meta', 'items'], 'readonly', transaction => ({
      meta: transaction.objectStore('meta').get('vault'),
      items: transaction.objectStore('items').getAll(),
    }));
    meta = requests.meta.result;
    items = requests.items.result;
  } else {
    meta = memoryMeta;
    items = [...memoryItems.values()].map(item => ({ ...item }));
  }
  if (!meta) throw new Error('Set up the vault before exporting a backup.');
  return { version: 1, exported_at: new Date().toISOString(), meta: { ...meta }, items };
}

export async function importLocalVaultBackup(payload: unknown): Promise<void> {
  const { meta, items } = validateBackup(payload);
  const db = await openDatabase();
  if (!db) {
    memoryItems = new Map(items.map(item => [itemKey(item.namespace, item.id), item]));
    memoryMeta = meta;
    return;
  }
  await transact(db, ['meta', 'items'], 'readwrite', transaction => {
    const metaStore = transaction.objectStore('meta');
    const itemStore = transaction.objectStore('items');
    metaStore.clear();
    itemStore.clear();
    metaStore.put(meta, 'vault');
    for (const item of items) itemStore.add(item);
  });
}
