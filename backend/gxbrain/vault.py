"""SQLite storage for client-encrypted vault records."""
from __future__ import annotations

import base64
import binascii
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path

NAMESPACES = frozenset({"facts", "history", "scenes", "settings"})
MAX_ITEM_BYTES = 512 * 1024
ITEM_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}")
BASE64URL = re.compile(r"[A-Za-z0-9_-]+={0,2}")


class VaultAlreadyInitialized(ValueError):
    """The client must explicitly confirm a vault reset."""


def _blob(value: str, field: str, minimum: int, maximum: int) -> None:
    if not isinstance(value, str) or len(value) > 4 * ((maximum + 2) // 3):
        raise ValueError(f"Invalid {field} size")
    if not BASE64URL.fullmatch(value) or ("=" in value and len(value) % 4):
        raise ValueError(f"{field} must be base64url")
    try:
        decoded = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        raise ValueError(f"{field} must be base64url") from None
    if not minimum <= len(decoded) <= maximum:
        raise ValueError(f"Invalid {field} size")


def _namespace(namespace: str) -> None:
    if not isinstance(namespace, str) or namespace not in NAMESPACES:
        raise ValueError("Invalid vault namespace")


def _item_id(item_id: str) -> None:
    if not isinstance(item_id, str) or not ITEM_ID.fullmatch(item_id):
        raise ValueError("Invalid vault item ID")


class OpaqueVaultStore:
    def __init__(self, db_path: Path):
        self.path = Path(db_path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS vault_meta (
                    id INTEGER PRIMARY KEY CHECK (id=1),
                    version INT NOT NULL,
                    salt TEXT NOT NULL,
                    iterations INT NOT NULL,
                    canary_iv TEXT NOT NULL,
                    canary_ct TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS vault_items (
                    namespace TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    iv TEXT NOT NULL,
                    ciphertext TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (namespace, item_id)
                );
            """)

    @contextmanager
    def _connect(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def get_meta(self) -> dict:
        with self._connect() as db:
            row = db.execute(
                "SELECT version, salt, iterations, canary_iv, canary_ct, updated_at FROM vault_meta WHERE id=1"
            ).fetchone()
        return {"initialized": True, **dict(row)} if row else {"initialized": False}

    def set_meta(self, salt: str, iterations: int, canary_iv: str, canary_ct: str,
                 reset: bool = False) -> dict:
        _blob(salt, "salt", 16, 16)
        _blob(canary_iv, "canary_iv", 12, 12)
        _blob(canary_ct, "canary_ct", 16, MAX_ITEM_BYTES)
        if type(iterations) is not int or iterations != 600_000:
            raise ValueError("iterations must be 600000")
        if type(reset) is not bool:
            raise ValueError("reset must be a boolean")
        stamp = datetime.now(timezone.utc).isoformat()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if reset:
                db.execute("DELETE FROM vault_items")
                db.execute("DELETE FROM vault_meta")
            cursor = db.execute(
                "INSERT INTO vault_meta VALUES (1, 1, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
                (salt, iterations, canary_iv, canary_ct, stamp),
            )
            if cursor.rowcount == 0:
                raise VaultAlreadyInitialized("Vault is already initialized")
        return {"initialized": True, "version": 1, "salt": salt, "iterations": iterations,
                "canary_iv": canary_iv, "canary_ct": canary_ct, "updated_at": stamp}

    def list_items(self, namespace: str) -> list[dict]:
        _namespace(namespace)
        with self._connect() as db:
            rows = db.execute(
                "SELECT item_id AS id, iv, ciphertext, updated_at FROM vault_items "
                "WHERE namespace=? ORDER BY updated_at DESC, item_id", (namespace,),
            ).fetchall()
        return [dict(row) for row in rows]

    def put_item(self, namespace: str, item_id: str, iv: str, ciphertext: str) -> dict:
        _namespace(namespace)
        _item_id(item_id)
        _blob(iv, "iv", 12, 12)
        _blob(ciphertext, "ciphertext", 16, MAX_ITEM_BYTES)
        stamp = datetime.now(timezone.utc).isoformat()
        with self._connect() as db:
            db.execute(
                "INSERT INTO vault_items VALUES (?, ?, ?, ?, ?) ON CONFLICT(namespace, item_id) "
                "DO UPDATE SET iv=excluded.iv, ciphertext=excluded.ciphertext, updated_at=excluded.updated_at",
                (namespace, item_id, iv, ciphertext, stamp),
            )
        return {"ok": True, "id": item_id, "updated_at": stamp}

    def delete_item(self, namespace: str, item_id: str) -> None:
        _namespace(namespace)
        _item_id(item_id)
        with self._connect() as db:
            db.execute("DELETE FROM vault_items WHERE namespace=? AND item_id=?", (namespace, item_id))

    def clear_namespace(self, namespace: str) -> int:
        _namespace(namespace)
        with self._connect() as db:
            return db.execute("DELETE FROM vault_items WHERE namespace=?", (namespace,)).rowcount

    def is_initialized(self) -> bool:
        return self.get_meta()["initialized"]

    def count_items(self, namespace: str) -> int:
        _namespace(namespace)
        with self._connect() as db:
            return db.execute("SELECT COUNT(*) FROM vault_items WHERE namespace=?", (namespace,)).fetchone()[0]
