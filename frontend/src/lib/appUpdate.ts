export function watchAppUpdates() {
  let version: string | undefined;
  let pending = false;
  let checking = false;

  function reloadWhenReady() {
    if (
      pending &&
      !document.hidden &&
      !document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')
    ) {
      window.location.reload();
    }
  }

  async function check() {
    if (checking || document.hidden) return;
    if (pending) {
      reloadWhenReady();
      return;
    }
    checking = true;
    try {
      const response = await fetch('./version.json', { cache: 'no-store' });
      if (!response.ok) return;
      const data: { version?: string; hash?: string } = await response.json();
      const next = data.version ?? data.hash;
      if (typeof next !== 'string' || !next) return;
      if (version && next !== version) {
        pending = true;
        reloadWhenReady();
      }
      version = next;
    } catch {
      // The next foreground or timer check can recover after a network failure.
    } finally {
      checking = false;
    }
  }

  void check();
  document.addEventListener('visibilitychange', check);
  document.addEventListener('focusout', () => setTimeout(reloadWhenReady, 0));
  window.setInterval(check, 60_000);
}
