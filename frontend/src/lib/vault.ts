import { useSyncExternalStore } from 'react';
import {
  ApiError, fetchKnowledge, fetchSettings,
  deleteVaultItems as deleteServerVaultItems, fetchVaultItems as fetchServerVaultItems,
  fetchVaultMeta as fetchServerVaultMeta, putVaultItem as putServerVaultItem, putVaultMeta as putServerVaultMeta,
} from './api';
import {
  createCanary, createVaultSalt, decryptJson, deleteSavedPassphrase, deriveVaultKey, encryptJson,
  getSavedPassphrase, savePassphrase, VAULT_ITERATIONS, verifyCanary,
} from './crypto';
import {
  deleteLocalVaultItems, exportLocalVaultBackup, getLocalVaultItems, getLocalVaultMeta,
  importLocalVaultBackup, putLocalVaultItem, putLocalVaultMeta,
} from './localVaultStore';
import type {
  CipherPacket, LightScene, SettingsData, VaultBackupPayload, VaultCredentials, VaultHistoryTurn, VaultMeta, VaultNamespace,
} from './types';

const STATIC_MODE = import.meta.env.VITE_BACKEND_MODE !== '1';
export const isStaticVault = () => STATIC_MODE;

const fetchVaultMeta = STATIC_MODE ? getLocalVaultMeta : fetchServerVaultMeta;
const putVaultMeta = STATIC_MODE ? putLocalVaultMeta : putServerVaultMeta;
const fetchVaultItems = STATIC_MODE ? getLocalVaultItems : fetchServerVaultItems;
const putVaultItem = STATIC_MODE ? putLocalVaultItem : putServerVaultItem;
const deleteVaultItems = STATIC_MODE ? deleteLocalVaultItems : deleteServerVaultItems;

type VaultPhase = 'checking' | 'unavailable' | 'error' | 'uninitialized' | 'locked' | 'unlocked';
const DEFAULT_SETTINGS: SettingsData = {
  kokoro_voice: STATIC_MODE ? 'en-US-Chirp3-HD-Charon' : 'am_michael:55,bm_george:30,bm_lewis:15',
  kokoro_speed: 1, auto_speak: true, persona: '',
};
const DEFAULT_CREDENTIALS: VaultCredentials = {
  geminiApiKey: '', gcpTtsApiKey: '', geminiModel: 'gemini-3.5-flash-lite', folUrl: '', folToken: '',
};

interface VaultContents {
  facts: string[];
  settings: SettingsData;
  scenes: Record<string, LightScene>;
  history: VaultHistoryTurn[];
  credentials: VaultCredentials;
  failedHistoryIds: Set<string>;
}

function emptyContents(): VaultContents {
  return {
    facts: [], settings: { ...DEFAULT_SETTINGS }, scenes: {}, history: [],
    credentials: { ...DEFAULT_CREDENTIALS }, failedHistoryIds: new Set(),
  };
}

function wordsMatch(text: string, query: string) {
  const haystack = text.toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => haystack.includes(word));
}

async function legacyData<T>(get: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await get();
  } catch (error) {
    if (error instanceof ApiError && [403, 404, 405, 410].includes(error.status)) return fallback;
    throw error;
  }
}

export class E2EEVault {
  private key?: CryptoKey;
  private data = emptyContents();
  private meta?: VaultMeta;
  private snapshot = { phase: 'checking' as VaultPhase, failedHistoryCount: 0 };
  private listeners = new Set<() => void>();
  private initializing?: Promise<void>;
  private writes = Promise.resolve();
  private generation = 0;
  private pendingMigration?: { namespace: VaultNamespace; id: string; packet: CipherPacket }[];

  get isUnlocked() { return this.key !== undefined; }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(phase = this.snapshot.phase) {
    this.snapshot = { phase, failedHistoryCount: this.data.failedHistoryIds.size };
    this.listeners.forEach(listener => listener());
  }

  initialize(autoUnlock = true): Promise<void> {
    if (this.initializing) return this.initializing;
    if (this.isUnlocked) return Promise.resolve();
    this.publish('checking');
    const generation = this.generation;
    this.initializing = (async () => {
      try {
        let meta = await fetchVaultMeta();
        this.assertCurrent(generation);
        if (STATIC_MODE && !meta.initialized) {
          const seeded = await this.tryBootstrapSeed(generation);
          if (seeded) {
            meta = await fetchVaultMeta();
            this.assertCurrent(generation);
          }
        }
        this.meta = meta;
        if (!meta.initialized) {
          this.publish('uninitialized');
          return;
        }
        if (autoUnlock) {
          try {
            const saved = await getSavedPassphrase();
            if (saved && this.generation === generation) await this.unlock(saved);
          } catch {
            // A dismissed Face ID prompt or stale saved key leaves the manual unlock available.
          }
        }
        if (this.generation === generation && !this.isUnlocked) this.publish('locked');
      } catch (error) {
        if (this.generation !== generation) return;
        this.publish(error instanceof ApiError && error.status === 404 ? 'unavailable' : 'error');
      }
    })().finally(() => { this.initializing = undefined; });
    return this.initializing;
  }

  setup(passphrase: string, remember: boolean): Promise<boolean> {
    const generation = this.generation;
    return this.enqueue(async () => {
      this.assertCurrent(generation);
      return this.setupVault(passphrase, remember);
    });
  }

  private async setupVault(passphrase: string, remember: boolean): Promise<boolean> {
    if (this.snapshot.phase !== 'uninitialized') throw new Error('Vault setup is unavailable.');
    if (passphrase.normalize('NFC').length < 12) throw new Error('Use a passphrase of at least 12 characters.');
    const generation = ++this.generation;
    const salt = createVaultSalt();
    const [key, facts, settings] = await Promise.all([
      deriveVaultKey(passphrase, salt),
      STATIC_MODE ? { facts: [] } : legacyData(fetchKnowledge, { facts: [] }),
      STATIC_MODE ? { ...DEFAULT_SETTINGS } : legacyData(fetchSettings, DEFAULT_SETTINGS),
    ]);
    const [canary, factsPacket, settingsPacket, credentialsPacket] = await Promise.all([
      createCanary(key),
      encryptJson(key, 'facts', 'all', facts),
      encryptJson(key, 'settings', 'main', settings),
      STATIC_MODE ? encryptJson(key, 'credentials', 'main', DEFAULT_CREDENTIALS) : undefined,
    ]);
    this.assertCurrent(generation);
    try {
      this.meta = await putVaultMeta({
        salt, iterations: VAULT_ITERATIONS, canary_iv: canary.iv, canary_ct: canary.ciphertext,
      });
    } catch (error) {
      await this.initialize(false);
      throw error;
    }
    this.pendingMigration = [
      { namespace: 'facts', id: 'all', packet: factsPacket },
      { namespace: 'settings', id: 'main', packet: settingsPacket },
    ];
    if (credentialsPacket) {
      this.pendingMigration.push({ namespace: 'credentials', id: 'main', packet: credentialsPacket });
    }
    this.publish('locked');
    await this.finishMigration(generation);
    this.assertCurrent(generation);
    this.open(key, { ...emptyContents(), facts: facts.facts, settings });
    return this.remember(passphrase, remember);
  }

  async unlock(passphrase: string, remember?: boolean): Promise<boolean> {
    let meta = this.meta;
    if (!meta?.initialized) throw new Error('Set up the vault first.');
    if (meta.version !== 1 || meta.iterations !== VAULT_ITERATIONS) throw new Error('Unsupported vault configuration.');
    const generation = this.generation;
    let key = await deriveVaultKey(passphrase, meta.salt);
    let matchedLocal = await verifyCanary(key, meta.canary_iv, meta.canary_ct);
    if (!matchedLocal && STATIC_MODE) {
      const switched = await this.tryUnlockFromBundledSeed(passphrase, generation, meta.salt);
      if (switched) {
        meta = switched.meta;
        key = switched.key;
        matchedLocal = true;
      }
    }
    if (!matchedLocal) throw new Error('Incorrect vault passphrase.');
    await this.enqueue(async () => {
      this.assertCurrent(generation);
      await this.finishMigration(generation);
    });
    this.assertCurrent(generation);
    let [facts, settings, scenes, history, credentials] = await Promise.all([
      this.readItem<{ facts: string[] }>(key, 'facts', 'all'),
      this.readItem<SettingsData>(key, 'settings', 'main'),
      this.readItem<{ scenes: Record<string, LightScene> }>(key, 'scenes', 'all'),
      this.readHistory(key),
      STATIC_MODE ? this.readItem<Partial<VaultCredentials>>(key, 'credentials', 'main') : undefined,
    ]);
    this.assertCurrent(generation);
    const mergedCreds = { ...DEFAULT_CREDENTIALS, ...credentials };
    const isEmptyShell = !mergedCreds.geminiApiKey && !mergedCreds.folUrl &&
      !(facts?.facts?.length) && !history.turns.length;
    if (STATIC_MODE && isEmptyShell) {
      const switched = await this.tryUnlockFromBundledSeed(passphrase, generation, meta.salt);
      if (switched) {
        meta = switched.meta;
        key = switched.key;
        credentials = await this.readItem<Partial<VaultCredentials>>(key, 'credentials', 'main');
        this.assertCurrent(generation);
      }
    }
    this.open(key, {
      facts: facts?.facts ?? [],
      settings: { ...DEFAULT_SETTINGS, ...settings },
      scenes: scenes?.scenes ?? {},
      history: history.turns,
      failedHistoryIds: history.failedIds,
      credentials: { ...DEFAULT_CREDENTIALS, ...credentials },
    });
    return this.remember(passphrase, remember);
  }

  lock() {
    this.generation++;
    this.key = undefined;
    this.data = emptyContents();
    this.publish(this.meta?.initialized ? 'locked' : this.snapshot.phase);
  }

  private open(key: CryptoKey, data: VaultContents) {
    this.key = key;
    this.data = data;
    this.publish('unlocked');
  }

  private assertCurrent(generation: number) {
    if (generation !== this.generation) throw new Error('Vault operation was cancelled.');
  }

  private async finishMigration(generation: number) {
    while (this.pendingMigration?.length) {
      this.assertCurrent(generation);
      const [entry] = this.pendingMigration;
      const result = await putVaultItem(entry.namespace, entry.id, entry.packet);
      if (!result.ok) throw new Error('Could not migrate the existing vault data. Unlock to retry.');
      this.pendingMigration.shift();
    }
  }

  private async remember(passphrase: string, remember?: boolean) {
    if (remember === undefined) return true;
    try {
      const result = remember ? savePassphrase(passphrase) : deleteSavedPassphrase();
      if (result === undefined) return !remember;
      return await result;
    } catch {
      return false;
    }
  }

  private async readItem<T>(key: CryptoKey, namespace: VaultNamespace, id: string) {
    const { items } = await fetchVaultItems(namespace);
    const entry = items.find(item => item.id === id);
    return entry && decryptJson<T>(key, namespace, id, entry.iv, entry.ciphertext);
  }

  private async readHistory(key: CryptoKey) {
    const { items } = await fetchVaultItems('history');
    const results = await Promise.allSettled(
      items.map(item => decryptJson<VaultHistoryTurn>(key, 'history', item.id, item.iv, item.ciphertext)),
    );
    const turns: VaultHistoryTurn[] = [];
    const failedIds = new Set<string>();
    results.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') turns.push(outcome.value);
      else failedIds.add(items[index].id);
    });
    return { turns, failedIds };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.writes.then(operation);
    this.writes = work.then(() => {}, () => {});
    return work;
  }

  private write<T>(update: (key: CryptoKey, generation: number) => Promise<T>): Promise<T> {
    const generation = this.generation;
    return this.enqueue(async () => {
      this.assertCurrent(generation);
      if (!this.key) throw new Error('Unlock the vault first.');
      const result = await update(this.key, generation);
      this.assertCurrent(generation);
      this.publish();
      return result;
    });
  }

  private async persist(key: CryptoKey, generation: number, namespace: VaultNamespace, id: string, data: unknown) {
    const packet = await encryptJson(key, namespace, id, data);
    this.assertCurrent(generation);
    if (!(await putVaultItem(namespace, id, packet)).ok) throw new Error('Vault sync failed.');
    this.assertCurrent(generation);
  }

  getCredentials(): VaultCredentials { return this.data.credentials; }

  async updateCredentials(patch: Partial<VaultCredentials>): Promise<VaultCredentials> {
    if (!STATIC_MODE) throw new Error('The credentials vault is available in static mode.');
    return this.write(async (key, generation) => {
      const latest = await this.readItem<Partial<VaultCredentials>>(key, 'credentials', 'main');
      const credentials = { ...DEFAULT_CREDENTIALS, ...latest };
      for (const field of Object.keys(DEFAULT_CREDENTIALS) as (keyof VaultCredentials)[]) {
        const value = patch[field];
        if (value !== undefined) credentials[field] = value.trim();
      }
      await this.persist(key, generation, 'credentials', 'main', credentials);
      this.data.credentials = credentials;
      return credentials;
    });
  }

  private async fetchBundledSeed(): Promise<unknown> {
    const response = await fetch('./vault-seed.json', { cache: 'no-store' });
    if (!response.ok) return undefined;
    return response.json();
  }

  private async tryUnlockFromBundledSeed(
    passphrase: string,
    generation: number,
    currentSalt: string,
  ): Promise<{ meta: Extract<VaultMeta, { initialized: true }>; key: CryptoKey } | undefined> {
    try {
      const payload = await this.fetchBundledSeed() as { meta?: VaultMeta } | undefined;
      const seedMeta = payload?.meta;
      if (!seedMeta?.initialized || seedMeta.salt === currentSalt || seedMeta.version !== 1 || seedMeta.iterations !== VAULT_ITERATIONS) {
        return undefined;
      }
      const seedKey = await deriveVaultKey(passphrase, seedMeta.salt);
      if (!await verifyCanary(seedKey, seedMeta.canary_iv, seedMeta.canary_ct)) return undefined;
      this.assertCurrent(generation);
      await this.enqueue(async () => {
        this.assertCurrent(generation);
        await importLocalVaultBackup(payload);
      });
      this.assertCurrent(generation);
      const nextMeta = await fetchVaultMeta();
      this.assertCurrent(generation);
      if (!nextMeta.initialized) return undefined;
      this.meta = nextMeta;
      return { meta: nextMeta, key: seedKey };
    } catch {
      return undefined;
    }
  }

  private async tryBootstrapSeed(generation: number): Promise<boolean> {
    try {
      const payload = await this.fetchBundledSeed();
      if (!payload) return false;
      this.assertCurrent(generation);
      await importLocalVaultBackup(payload);
      return true;
    } catch {
      return false;
    }
  }

  async loadBundledSeed(): Promise<void> {
    if (!STATIC_MODE) throw new Error('Shared vault seeds are available in static mode.');
    const payload = await this.fetchBundledSeed();
    if (!payload) throw new Error('No bundled vault-seed.json was found on this site.');
    await this.importBackup(payload);
  }

  async exportBackup(): Promise<VaultBackupPayload> {
    if (!STATIC_MODE) throw new Error('Vault backups are available in static mode.');
    return this.enqueue(exportLocalVaultBackup);
  }

  async exportCredentialsSeed(): Promise<VaultBackupPayload> {
    if (!STATIC_MODE) throw new Error('Vault seeds are available in static mode.');
    const backup = await this.enqueue(exportLocalVaultBackup);
    const items = backup.items.filter(item => item.namespace === 'credentials' && item.id === 'main');
    if (!items.length) throw new Error('Save your API keys before exporting a keys seed.');
    return { ...backup, items };
  }

  async importBackup(payload: unknown): Promise<void> {
    if (!STATIC_MODE) throw new Error('Vault backups are available in static mode.');
    await this.enqueue(async () => {
      await importLocalVaultBackup(payload);
      this.generation++;
      this.key = undefined;
      this.data = emptyContents();
      this.pendingMigration = undefined;
      this.meta = undefined;
      this.publish('checking');
      try {
        const meta = await getLocalVaultMeta();
        if (!meta.initialized) throw new Error('Could not load the imported vault.');
        this.meta = meta;
        this.publish('locked');
      } catch (error) {
        this.publish('error');
        throw error;
      }
    });
  }

  getFacts() { return this.data.facts; }

  private updateFacts(update: (facts: string[]) => string[]) {
    return this.write(async (key, generation) => {
      const latest = await this.readItem<{ facts?: string[] }>(key, 'facts', 'all').catch(() => undefined);
      this.assertCurrent(generation);
      const base = Array.isArray(latest?.facts) ? latest.facts : this.data.facts;
      const facts = update(base);
      if (facts === base && latest) {
        this.data.facts = base;
        return base;
      }
      await this.persist(key, generation, 'facts', 'all', { facts });
      this.data.facts = facts;
      return facts;
    });
  }

  addFact(value: string) {
    const fact = value.trim();
    return this.updateFacts(facts => !fact || facts.some(item => item.toLowerCase() === fact.toLowerCase())
      ? facts : [...facts, fact]);
  }

  replaceFact(previous: string, next: string) {
    return this.updateFacts(facts => facts.map(fact => fact === previous ? next : fact));
  }

  deleteFact(fact: string) {
    return this.updateFacts(facts => facts.filter(item => item !== fact));
  }

  forgetFactsMatching(query: string) {
    return this.updateFacts(facts => query.trim() ? facts.filter(fact => !wordsMatch(fact, query)) : facts);
  }

  getHistory(query = '') {
    return this.data.history.filter(turn => wordsMatch(`${turn.user_text} ${turn.assistant_text}`, query))
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  addHistoryTurn(turn: VaultHistoryTurn) {
    return this.write(async (key, generation) => {
      await this.persist(key, generation, 'history', turn.id, turn);
      this.data.history = [...this.data.history.filter(item => item.id !== turn.id), turn];
      this.data.failedHistoryIds.delete(turn.id);
    });
  }

  private removeHistory(id?: string) {
    return this.write(async (_key, generation) => {
      if (!(await deleteVaultItems('history', id)).ok) throw new Error('Could not delete encrypted history.');
      this.assertCurrent(generation);
      this.data.history = id === undefined ? [] : this.data.history.filter(turn => turn.id !== id);
      if (id === undefined) this.data.failedHistoryIds.clear();
      else this.data.failedHistoryIds.delete(id);
    });
  }

  deleteHistoryTurn(id: string) { return this.removeHistory(id); }
  clearHistory() { return this.removeHistory(); }

  getSettings() { return this.data.settings; }

  updateSettings(patch: Partial<SettingsData>) {
    return this.write(async (key, generation) => {
      const latest = await this.readItem<Partial<SettingsData>>(key, 'settings', 'main').catch(() => undefined);
      this.assertCurrent(generation);
      const base = latest ? { ...this.data.settings, ...latest } : this.data.settings;
      const settings = { ...base, ...patch };
      await this.persist(key, generation, 'settings', 'main', settings);
      this.data.settings = settings;
      return settings;
    });
  }

  getScenes() { return this.data.scenes; }

  private updateScenes(update: (scenes: Record<string, LightScene>) => Record<string, LightScene>) {
    return this.write(async (key, generation) => {
      const latest = await this.readItem<{ scenes?: Record<string, LightScene> }>(key, 'scenes', 'all').catch(() => undefined);
      this.assertCurrent(generation);
      const base = latest?.scenes ?? this.data.scenes;
      const scenes = update(base);
      await this.persist(key, generation, 'scenes', 'all', { scenes });
      this.data.scenes = scenes;
    });
  }

  saveScene(name: string, { rgb, hex, brightness, mode }: LightScene) {
    return this.updateScenes(scenes => ({ ...scenes, [name]: { rgb, hex, brightness, mode } }));
  }

  deleteScene(name: string) {
    return this.updateScenes(scenes => {
      const next = { ...scenes };
      delete next[name];
      return next;
    });
  }
}

export const vault = new E2EEVault();

export function useVault() {
  return useSyncExternalStore(vault.subscribe, vault.getSnapshot);
}
