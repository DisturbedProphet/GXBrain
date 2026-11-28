import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ShieldCheck, LockKeyhole, X } from 'lucide-react';
import { Emblem } from './Header';
import { useVault, vault } from '../lib/vault';

interface VaultUnlockModalProps {
  onClose: () => void;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function VaultUnlockModal({ onClose, onToast }: VaultUnlockModalProps) {
  const { phase } = useVault();
  const dialog = useRef<HTMLDialogElement>(null);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const setup = phase === 'uninitialized';
  const ready = setup || phase === 'locked';
  const native = typeof window.gxbrainNative?.keychainSet === 'function';

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    setError('');
    if (setup && passphrase !== confirm) {
      setError('The passphrases don’t match.');
      return;
    }
    setBusy(true);
    try {
      const keychainUpdated = await (setup ? vault.setup(passphrase, remember) : vault.unlock(passphrase, remember));
      setPassphrase('');
      setConfirm('');
      if (!keychainUpdated) onToast('Vault unlocked. Couldn’t update Face ID settings.', 'error');
      else onToast(setup ? 'Vault created and unlocked' : 'Vault unlocked');
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Couldn’t open the vault.');
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="vault-dialog" aria-labelledby="vault-heading" onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <div className="vault-dialog-heading">
      <span className="vault-dialog-emblem" aria-hidden="true"><Emblem size={44} /><LockKeyhole size={18} /></span>
      <button type="button" className="vault-close" aria-label="Close vault dialog" disabled={busy} onClick={onClose}><X size={20} /></button>
    </div>
    <h2 id="vault-heading">{setup ? 'Set up your vault' : 'Unlock your vault'}</h2>
    <p>Your vault passphrase never leaves this device.</p>
    {phase === 'checking' && <p role="status">Checking vault…</p>}
    {phase === 'error' && <div className="vault-form">
      <p role="alert">Couldn’t check the vault. Try again when you’re connected.</p>
      <button className="secondary-btn" onClick={() => void vault.initialize(false)}>Retry</button>
    </div>}
    {phase === 'unavailable' && <p role="status">This server doesn’t offer a vault.</p>}
    {ready && <form className="vault-form" onSubmit={submit}>
      <label>Vault passphrase {setup && <small style={{ opacity: 0.7 }}>(12+ characters)</small>}
        <input type="password" autoComplete={setup ? 'new-password' : 'current-password'} autoCapitalize="none" required
          minLength={setup ? 12 : 1} placeholder={setup ? 'At least 12 characters' : 'Enter vault passphrase'}
          value={passphrase} onChange={event => { setPassphrase(event.target.value); setError(''); }} />
      </label>
      {setup && <label>Confirm passphrase
        <input type="password" autoComplete="new-password" autoCapitalize="none" required
          minLength={12} placeholder="Re-enter passphrase"
          value={confirm} onChange={event => { setConfirm(event.target.value); setError(''); }} />
      </label>}
      {native && <label className="vault-remember">
        <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
        Remember with Face ID
      </label>}
      {error && <p className="vault-error" role="alert">{error}</p>}
      <button className="primary-btn" disabled={busy || !passphrase.trim() || (setup && (passphrase.normalize('NFC').length < 12 || !confirm))}>
        <ShieldCheck size={18} /> {busy ? 'Opening vault…' : setup ? 'Create vault' : 'Unlock vault'}
      </button>
    </form>}
  </dialog>;
}
