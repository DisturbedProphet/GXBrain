"""Authenticated encryption for server credentials, unlocked in process memory."""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

log = logging.getLogger(__name__)
KEYS = frozenset({"claude_oauth_token", "fol_url", "fol_token"})
VERSION = 1
ITERATIONS = 600_000
PASSPHRASE_ENV = "GXBRAIN_SECRETS_PASSPHRASE"


def _key(passphrase: str, salt: bytes) -> bytes:
    if not isinstance(passphrase, str) or not passphrase or len(passphrase) > 4096:
        raise ValueError("A passphrase of 1 to 4096 characters is required")
    try:
        encoded = passphrase.encode("utf-8")
    except UnicodeError:
        raise ValueError("Invalid passphrase encoding") from None
    return hashlib.pbkdf2_hmac("sha256", encoded, salt, ITERATIONS, dklen=32)


def _checked_secrets(values: dict) -> dict[str, str]:
    if not isinstance(values, dict) or values.keys() - KEYS:
        raise ValueError("Only claude_oauth_token, fol_url, and fol_token may be sealed")
    if any(not isinstance(value, str) or len(value) > 16_000 for value in values.values()):
        raise ValueError("Secret values must be strings of at most 16000 characters")
    return values.copy()


def _aad(keys: list[str]) -> bytes:
    return f"gxbrain-secrets-v{VERSION}:{','.join(keys)}".encode("ascii")


class SealedSecretsStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._lock = Lock()
        self._secrets: dict[str, str] | None = None
        passphrase = os.environ.pop(PASSPHRASE_ENV, None)
        if self.path.is_file():
            if passphrase is None and (directory := os.environ.get("CREDENTIALS_DIRECTORY")):
                try:
                    passphrase = (Path(directory) / PASSPHRASE_ENV).read_text(encoding="utf-8").rstrip("\r\n")
                except (OSError, ValueError):
                    pass
            if passphrase:
                try:
                    self.unlock(passphrase)
                except (OSError, ValueError):
                    log.warning("Could not unlock server credentials at startup")

    def _envelope(self) -> dict:
        data = json.loads(self.path.read_bytes())
        if not isinstance(data, dict) or data.get("version") != VERSION:
            raise ValueError("Invalid secrets envelope")
        keys = data.get("keys")
        if not isinstance(keys, list) or not all(isinstance(key, str) and key in KEYS for key in keys):
            raise ValueError("Invalid secrets envelope")
        return data

    def status(self) -> dict:
        with self._lock:
            sealed = self.path.is_file()
            keys = sorted(self._secrets or {})
            if sealed and self._secrets is None:
                try:
                    keys = self._envelope()["keys"]
                except (OSError, ValueError):
                    pass
            return {"sealed": sealed, "unlocked": self._secrets is not None, "keys": keys}

    def unlock(self, passphrase: str) -> None:
        with self._lock:
            try:
                data = self._envelope()
                salt, nonce, ciphertext = (bytes.fromhex(data[name]) for name in ("salt", "iv", "ciphertext"))
                if len(salt) != 16 or len(nonce) != 12:
                    raise ValueError("Invalid secrets envelope")
                raw = AESGCM(_key(passphrase, salt)).decrypt(nonce, ciphertext, _aad(data["keys"]))
                values = _checked_secrets(json.loads(raw))
                if sorted(values) != data["keys"]:
                    raise ValueError("Invalid secrets envelope")
            except FileNotFoundError:
                raise ValueError("Server credentials have not been sealed") from None
            except (InvalidTag, KeyError, TypeError, ValueError):
                raise ValueError("Could not unlock server credentials") from None
            self._secrets = values

    def seal(self, passphrase: str, secrets: dict, *, current_passphrase: str | None = None) -> None:
        incoming = _checked_secrets(secrets)
        with self._lock:
            existing: dict[str, str] = {}
            if self.path.is_file():
                if self._secrets is not None:
                    existing = dict(self._secrets)
                else:
                    if not isinstance(current_passphrase, str) or not current_passphrase:
                        raise ValueError("Unlock server credentials or provide current_passphrase before updating sealed secrets")
                    try:
                        data = self._envelope()
                        salt, nonce, ciphertext = (bytes.fromhex(data[name]) for name in ("salt", "iv", "ciphertext"))
                        raw = AESGCM(_key(current_passphrase, salt)).decrypt(nonce, ciphertext, _aad(data["keys"]))
                        existing = _checked_secrets(json.loads(raw))
                    except (OSError, InvalidTag, KeyError, TypeError, ValueError):
                        raise ValueError("Could not verify current_passphrase for existing sealed secrets") from None
            values = {**existing, **incoming}
            keys = sorted(values)
            salt, nonce = os.urandom(16), os.urandom(12)
            raw = json.dumps(values).encode("utf-8")
            ciphertext = AESGCM(_key(passphrase, salt)).encrypt(nonce, raw, _aad(keys))
            envelope = {"version": VERSION, "keys": keys, "salt": salt.hex(),
                        "iv": nonce.hex(), "ciphertext": ciphertext.hex()}
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent, delete=False) as file:
                tmp = Path(file.name)
                try:
                    os.fchmod(file.fileno(), 0o600)
                    json.dump(envelope, file)
                    file.flush()
                    os.fsync(file.fileno())
                    file.close()
                    tmp.replace(self.path)
                finally:
                    tmp.unlink(missing_ok=True)
            self._secrets = values

    def get(self, key: str) -> str | None:
        values = self._secrets
        return values.get(key) if values is not None else None
