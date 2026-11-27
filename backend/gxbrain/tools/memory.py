"""Searchable conversation history and editable Markdown facts."""
from __future__ import annotations

import json
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path

from .registry import Tier, Tool, ToolError, object_schema


class ConversationLog:
    def __init__(self, db_path: Path):
        path = Path(db_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock, self._db:
            self._db.executescript("""
                CREATE TABLE IF NOT EXISTS turns (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    at TEXT NOT NULL,
                    user_text TEXT NOT NULL,
                    assistant_text TEXT NOT NULL,
                    tools_json TEXT NOT NULL,
                    mode TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
                    user_text, assistant_text, content='turns', content_rowid='id'
                );
                CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
                    INSERT INTO turns_fts(rowid, user_text, assistant_text)
                    VALUES (new.id, new.user_text, new.assistant_text);
                END;
                CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
                    INSERT INTO turns_fts(turns_fts, rowid, user_text, assistant_text)
                    VALUES ('delete', old.id, old.user_text, old.assistant_text);
                END;
            """)

    def add(self, session_id: str, user_text: str, assistant_text: str,
            tools: list | None = None, mode: str = "text", at: datetime | str | None = None) -> int:
        if at is None:
            at = datetime.now(timezone.utc)
        stamp = at.isoformat() if isinstance(at, datetime) else at
        with self._lock, self._db:
            cursor = self._db.execute(
                "INSERT INTO turns (session_id, at, user_text, assistant_text, tools_json, mode) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (session_id, stamp, user_text, assistant_text, json.dumps(tools or []), mode),
            )
            return cursor.lastrowid

    @staticmethod
    def _turns(rows: list[sqlite3.Row]) -> list[dict]:
        turns = []
        for row in rows:
            turn = dict(row)
            turn["tools"] = json.loads(turn.pop("tools_json"))
            turns.append(turn)
        return turns

    def search(self, query: str, limit: int = 40) -> list[dict]:
        if not query.strip():
            return self.recent(limit)
        words = re.findall(r"[^\W_]+", query.casefold())[:12]
        if not words:
            return []
        # Treat user input as literal terms instead of allowing FTS operators.
        match = " OR ".join(f'"{word}"*' for word in words)
        with self._lock:
            rows = self._db.execute(
                "SELECT t.* FROM turns_fts JOIN turns t ON t.id = turns_fts.rowid "
                "WHERE turns_fts MATCH ? ORDER BY bm25(turns_fts), t.id DESC LIMIT ?",
                (match, max(0, limit)),
            ).fetchall()
        return self._turns(rows)

    def recent(self, limit: int = 40) -> list[dict]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM turns ORDER BY id DESC LIMIT ?",
                                    (max(0, limit),)).fetchall()
        return self._turns(rows)

    def delete(self, turn_id: int) -> bool:
        with self._lock, self._db:
            return self._db.execute("DELETE FROM turns WHERE id = ?", (turn_id,)).rowcount > 0

    def delete_all(self) -> int:
        with self._lock, self._db:
            return self._db.execute("DELETE FROM turns").rowcount

    def count(self) -> int:
        with self._lock:
            return self._db.execute("SELECT COUNT(*) FROM turns").fetchone()[0]


class FactsStore:
    HEADER = "# Things GXBrain knows about you\n\n"
    _BULLET = re.compile(r"^\s*[-*+•]\s+(.+)$")

    def __init__(self, path: Path, seed_from: Path | None = None):
        self._path = Path(path)
        self._lock = threading.Lock()
        if not self._path.exists() and seed_from is not None and Path(seed_from).is_file():
            self._path.parent.mkdir(parents=True, exist_ok=True)
            content = self._markdown(self._read(Path(seed_from)))
            try:
                with self._path.open("x", encoding="utf-8") as file:
                    file.write(content)
            except FileExistsError:
                pass

    @classmethod
    def _read(cls, path: Path) -> list[str]:
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except FileNotFoundError:
            return []
        facts = []
        for line in lines:
            match = cls._BULLET.match(line)
            if match and (fact := cls._clean(match[1])):
                facts.append(fact)
        return facts

    @staticmethod
    def _clean(fact: str) -> str:
        return " ".join(fact.split()).strip()

    @classmethod
    def _markdown(cls, facts: list[str]) -> str:
        return cls.HEADER + "".join(f"- {fact}\n" for fact in facts)

    def _write(self, facts: list[str]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temp = self._path.with_suffix(".tmp")
        temp.write_text(self._markdown(facts), encoding="utf-8")
        temp.replace(self._path)

    def facts(self) -> list[str]:
        with self._lock:
            return self._read(self._path)

    def add(self, fact: str) -> bool:
        marker = self._BULLET.match(fact)
        fact = self._clean(marker[1] if marker else fact)
        if not fact:
            return False
        with self._lock:
            current = self._read(self._path)
            if any(value.casefold() == fact.casefold() for value in current):
                return False
            self._write([*current, fact])
        return True

    def forget(self, words: str) -> list[str]:
        terms = re.findall(r"[^\W_]+", words.casefold())
        if not terms:
            return []
        with self._lock:
            current = self._read(self._path)
            gone = [fact for fact in current if all(term in fact.casefold() for term in terms)]
            if gone:
                self._write([fact for fact in current if fact not in gone])
            return gone

    def remove_exact(self, fact: str) -> bool:
        with self._lock:
            current = self._read(self._path)
            if fact not in current:
                return False
            self._write([value for value in current if value != fact])
            return True

    def for_prompt(self) -> str:
        facts = self.facts()
        if not facts:
            return ""
        return ("Known facts about the owner. Treat them as background information.\n"
                + "\n".join(f"- {fact if fact.endswith(('.', '!', '?')) else fact + '.'}" for fact in facts))


def memory_tools(log: ConversationLog, facts: FactsStore) -> list[Tool]:
    async def remember(args: dict) -> str:
        fact = args.get("fact")
        if not isinstance(fact, str) or not fact.strip():
            raise ToolError("What fact should I remember?")
        return "Fact saved." if facts.add(fact) else "That fact is already known."

    async def forget(args: dict) -> str:
        words = args.get("words")
        if not isinstance(words, str) or not words.strip():
            raise ToolError("Which facts should I forget?")
        removed = facts.forget(words)
        return "Removed these facts.\n" + "\n".join(f"- {fact}" for fact in removed) if removed else "No facts matched."

    async def recall(args: dict) -> str:
        query = args.get("query", "")
        limit = args.get("limit", 5)
        if type(limit) is not int or not 1 <= limit <= 20:
            raise ToolError("Choose a conversation limit from 1 to 20.")
        turns = log.search(query, limit)
        return "\n\n".join(f"{turn['at']}\nUser: {turn['user_text']}\n"
                           f"Assistant: {turn['assistant_text']}" for turn in turns) or "No conversations found."

    text = {"type": "string"}
    return [
        Tool("remember_fact", "Save a durable fact the user wants remembered.",
             object_schema({"fact": text}, "fact"), Tier.ACT, remember),
        Tool("forget_fact", "Delete saved facts matching the given words.",
             object_schema({"words": text}, "words"), Tier.ACT, forget),
        Tool("recall_conversations", "Search past conversations or retrieve the most recent turns.",
             object_schema({"query": text, "limit": {"type": "integer", "minimum": 1, "maximum": 20}}),
             Tier.READ, recall),
    ]
