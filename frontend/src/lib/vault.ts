import { useSyncExternalStore } from 'react';
import {
  ApiError, deleteVaultItems, fetchKnowledge, fetchSettings, fetchVaultItems, fetchVaultMeta, putVaultItem, putVaultMeta,
} from './api';
import {
  createCanary, createVaultSalt, decryptJson, deleteSavedPassphrase, deriveVaultKey, encryptJson,
  getSavedPassphrase, savePassphrase, VAULT_ITERATIONS, verifyCanary,
} from './crypto';
import type { CipherPacket, LightScene, SettingsData, VaultHistoryTurn, VaultMeta, VaultNamespace } from './types';

type VaultPhase = 'checking' | 'unavailable' | 'error' | 'uninitialized' | 'locked' | 'unlocked';
const DEFAULT_SETTINGS: SettingsData = {
  kokoro_voice: 'am_michael:55,bm_george:30,bm_lewis:15', kokoro_speed: 1, auto_speak: true, persona: '',
};

interface VaultContents {
  facts: string[];
  settings: SettingsData;
  scenes: Record<string, LightScene>;
  history: VaultHistoryTurn[];
}

function emptyContents(): VaultContents {
  return { facts: [], settings: { ...DEFAULT_SETTINGS }, scenes: {}, history: [] };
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
  private snapshot = { phase: 'checking' as VaultPhase };
  private listeners = new Set<() => void>();
  private initializing?: Promise<void>;
  private writes = Promise.resolve();
  private generation = 0;
  private pendingMigration?: { namespace: 'facts' | 'settings'; id: string; packet: CipherPacket }[];

  get isUnlocked() { return this.key !== undefined; }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(phase = this.snapshot.phase) {
    this.snapshot = { phase };
    this.listeners.forEach(listener => listener());
  }

  initialize(autoUnlock = true): Promise<void> {
    if (this.initializing) return this.initializing;
    if (this.isUnlocked) return Promise.resolve();
    this.publish('checking');
    const generation = this.generation;
    this.initializing = (async () => {
      try {
        const meta = await fetchVaultMeta();
        this.assertCurrent(generation);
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

  async setup(passphrase: string, remember: boolean): Promise<boolean> {
    if (this.snapshot.phase !== 'uninitialized') throw new Error('Vault setup is unavailable.');
    if (passphrase.normalize('NFC').length < 12) throw new Error('Use a passphrase of at least 12 characters.');
    const generation = ++this.generation;
    const salt = createVaultSalt();
    const [key, facts, settings] = await Promise.all([
      deriveVaultKey(passphrase, salt),
      legacyData(fetchKnowledge, { facts: [] }),
      legacyData(fetchSettings, DEFAULT_SETTINGS),
    ]);
    const [canary, factsPacket, settingsPacket] = await Promise.all([
      createCanary(key),
      encryptJson(key, 'facts', 'all', facts),
      encryptJson(key, 'settings', 'main', settings),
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
    this.publish('locked');
    await this.finishMigration(generation);
    this.assertCurrent(generation);
    this.open(key, { ...emptyContents(), facts: facts.facts, settings });
    return this.remember(passphrase, remember);
  }

  async unlock(passphrase: string, remember?: boolean): Promise<boolean> {
    const meta = this.meta;
    if (!meta?.initialized) throw new Error('Set up the vault first.');
    if (meta.version !== 1 || meta.iterations !== VAULT_ITERATIONS) throw new Error('Unsupported vault configuration.');
    const generation = this.generation;
    const key = await deriveVaultKey(passphrase, meta.salt);
    if (!await verifyCanary(key, meta.canary_iv, meta.canary_ct)) throw new Error('Incorrect vault passphrase.');
    this.assertCurrent(generation);
    await this.writes;
    await this.finishMigration(generation);
    this.assertCurrent(generation);
    const [facts, settings, scenes, history] = await Promise.all([
      this.readItem<{ facts: string[] }>(key, 'facts', 'all'),
      this.readItem<SettingsData>(key, 'settings', 'main'),
      this.readItem<{ scenes: Record<string, LightScene> }>(key, 'scenes', 'all'),
      this.readHistory(key),
    ]);
    this.assertCurrent(generation);
    this.open(key, {
      facts: facts?.facts ?? [],
      settings: { ...DEFAULT_SETTINGS, ...settings },
      scenes: scenes?.scenes ?? {},
      history,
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
    for (const outcome of results) {
      if (outcome.status === 'fulfilled') turns.push(outcome.value);
    }
    return turns;
  }

  private write<T>(update: (key: CryptoKey, generation: number) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const work = this.writes.then(async () => {
      this.assertCurrent(generation);
      if (!this.key) throw new Error('Unlock the vault first.');
      const result = await update(this.key, generation);
      this.assertCurrent(generation);
      this.publish();
      return result;
    });
    this.writes = work.then(() => {}, () => {});
    return work;
  }

  private async persist(key: CryptoKey, generation: number, namespace: VaultNamespace, id: string, data: unknown) {
    const packet = await encryptJson(key, namespace, id, data);
    this.assertCurrent(generation);
    if (!(await putVaultItem(namespace, id, packet)).ok) throw new Error('Vault sync failed.');
    this.assertCurrent(generation);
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
    });
  }

  private removeHistory(id?: string) {
    return this.write(async (_key, generation) => {
      if (!(await deleteVaultItems('history', id)).ok) throw new Error('Could not delete encrypted history.');
      this.assertCurrent(generation);
      this.data.history = id === undefined ? [] : this.data.history.filter(turn => turn.id !== id);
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
