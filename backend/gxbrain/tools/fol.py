"""FanshaweOnline snapshot queries and live topic content via its companion API."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import re
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import monotonic

import aiohttp

from .registry import Tier, Tool, ToolError, object_schema
from .search import html_to_text

_COLLECTIONS = {
    "assignments": ("assignments", "assignmentsByCourse"),
    "quizzes": ("quizzes", "quizzesByCourse"),
    "grades": ("grades", "gradeItems", "gradesByCourse"),
    "announcements": ("announcements", "announcementsByCourse"),
    "calendarEvents": ("calendarEvents", "calendar_events", "events", "calendarEventsByCourse"),
    "discussions": ("discussions", "discussionTopics", "discussionsByCourse"),
}
_FIELDS = {
    "courseId": ("course_id",),
    "courseCode": ("course_code",),
    "courseName": ("course_name",),
    "moduleId": ("module_id",),
    "dueDate": ("due_date", "dueAt"),
    "endDate": ("end_date",),
    "startDate": ("start_date",),
    "instructionsHtml": ("instructions_html", "instructions", "descriptionHtml"),
    "descriptionHtml": ("description_html", "description"),
    "feedbackHtml": ("feedback_html", "feedback"),
    "bodyHtml": ("body_html", "body", "message"),
    "weightPercent": ("weight_percent", "weight"),
    "outOf": ("out_of",),
    "timeLimitMinutes": ("time_limit_minutes",),
    "attemptsAllowed": ("attempts_allowed",),
    "attemptsCompleted": ("attempts_completed",),
    "bestScore": ("best_score",),
    "itemType": ("item_type",),
    "isFinal": ("is_final",),
    "displayedGrade": ("displayed_grade",),
    "pointsNumerator": ("points_numerator",),
    "pointsDenominator": ("points_denominator",),
    "commentsHtml": ("comments_html", "comments"),
    "publishedAt": ("published_at", "postedAt"),
    "isRead": ("is_read", "read"),
    "isActive": ("is_active", "active"),
    "folUrl": ("fol_url",),
    "fileExt": ("file_ext",),
    "isCompleted": ("is_completed",),
    "finalGradePercent": ("final_grade_percent",),
    "finalGradeDisplay": ("final_grade_display",),
    "completedTopics": ("completed_topics",),
    "totalTopics": ("total_topics",),
    "isPinned": ("is_pinned",),
}
_MAX_TOPIC_BYTES = 64 * 1024 * 1024
_MAX_TOPIC_TEXT = 60_000
_REMOTE_TTL = 300
_FRIENDLY_COURSES = {
    "comp1471": "Computers",
    "math1188": "Math",
    "laws1038": "Laws",
    "elec1130": "Electricity",
    "skls1021": "Applied Project",
    "careerservices": "Career Services",
    "manhomeroom2": "Homeroom",
}
_COURSE_ALIASES = {
    "comp1471": ("computers", "computer", "comp", "programming", "coding", "python"),
    "math1188": ("math", "maths", "mathematics"),
    "laws1038": ("laws", "law", "ethics", "ohs", "safety"),
    "elec1130": ("electricity", "elec", "dc", "dc electricity", "circuits"),
    "skls1021": ("applied project", "project", "skills", "skls"),
    "careerservices": ("career", "career services"),
    "manhomeroom2": ("homeroom", "manufacturing"),
}


def _compact_code(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.casefold())


def _friendly_course_name(code: str, name: str = "") -> str:
    key = _compact_code(code)
    if key in _FRIENDLY_COURSES:
        return _FRIENDLY_COURSES[key]
    cleaned = re.sub(r"^[A-Z]\s*-\s*", "", name.strip())
    cleaned = re.sub(r"\s*\([^)]*\)\s*$", "", cleaned).strip()
    return cleaned or code or name or "FOL"


def _first(data: dict, *keys: str, default=None):
    return next((data[key] for key in keys if key in data and data[key] is not None), default)


def _records(value) -> list[dict]:
    if isinstance(value, dict):
        return [{"id": key, **row} for key, row in value.items() if isinstance(row, dict)]
    if isinstance(value, list):
        return [row for row in value if isinstance(row, dict)]
    return []


def _canonical(row: dict, *fields: str) -> dict:
    return {**row, **{key: value for key in fields
                      if key not in row and (value := _first(row, *_FIELDS[key])) is not None}}


def _course_id(row: dict) -> str:
    return str(_first(row, "courseId", "course_id", default=""))


def _title(row: dict) -> str:
    return str(_first(row, "name", "title", "id", default="Untitled"))


def _date(value) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.astimezone(timezone.utc)


def _extract_pdf_text(data_url: str | None) -> str:
    if not isinstance(data_url, str) or ";base64," not in data_url:
        return ""
    try:
        from pypdf import PdfReader
    except ImportError:
        return ""
    try:
        raw = base64.b64decode(data_url.split(";base64,", 1)[1], validate=False)
        reader = PdfReader(io.BytesIO(raw))
        parts = []
        total = 0
        for idx, page in enumerate(reader.pages[:40]):
            page_text = " ".join((page.extract_text() or "").split())
            if page_text:
                parts.append(f"[Page {idx + 1}] {page_text}")
                total += len(page_text)
                if total >= _MAX_TOPIC_TEXT:
                    break
        return "\n".join(parts)
    except Exception:
        return ""


def _plain(value) -> str:
    return html_to_text(value) if isinstance(value, str) else ""


def _time_label(when: datetime, now: datetime) -> str:
    mins = max(0, int((when - now).total_seconds() / 60))
    if mins < 60:
        return f"in {mins} min" if mins else "due now"
    hours = mins // 60
    if hours < 24:
        return f"in {hours} hour{'s' if hours != 1 else ''}"
    days = hours // 24
    return f"in {days} day{'s' if days != 1 else ''}"


def _visit_modules(modules: list[dict], depth: int = 0):
    for module in modules:
        yield module, depth
        yield from _visit_modules(module["modules"], depth + 1)


def _module_tree(value, course_id: str) -> list[dict]:
    modules = []
    for module in _records(value):
        module = _canonical(module, "courseId", "descriptionHtml")
        module.setdefault("courseId", course_id)
        children = _first(module, "modules", "children", "submodules", default=[])
        topics = _first(module, "topics", "contentTopics", default=[])
        prepared_topics = []
        for topic in _records(topics):
            topic = _canonical(topic, "courseId", "moduleId", "descriptionHtml",
                               "fileExt", "isCompleted", "dueDate")
            topic.setdefault("courseId", course_id)
            topic.setdefault("moduleId", str(module.get("id", "")))
            topic.setdefault("title", _title(topic))
            prepared_topics.append(topic)
        modules.append({**module, "topics": prepared_topics, "modules": _module_tree(children, course_id)})
    return modules


def _normalize(snapshot: dict) -> dict:
    courses = [_canonical(row, "isActive", "folUrl", "finalGradePercent", "finalGradeDisplay",
                          "completedTopics", "totalTopics", "isPinned")
               for row in _records(_first(snapshot, "courses", "coursesById", default=[]))]
    module_groups = _first(snapshot, "modulesByCourse", "modules_by_course", "modules", default={})
    if isinstance(module_groups, list):
        grouped: dict[str, list[dict]] = {}
        for row in _records(module_groups):
            grouped.setdefault(_course_id(row), []).append(row)
        module_groups = grouped
    if not isinstance(module_groups, dict):
        module_groups = {}
    raw_modules = {str(course["id"]): course["modules"] for course in courses
                   if "id" in course and "modules" in course}
    raw_modules.update(module_groups)
    normalized = {
        "courses": courses,
        "modulesByCourse": {key: _module_tree(value, key) for key, value in raw_modules.items()},
        "last_sync_at": _first(snapshot, "lastFullSyncAt", "lastSyncAt", "last_sync_at", "syncedAt"),
    }
    for key, aliases in _COLLECTIONS.items():
        raw = _first(snapshot, *aliases)
        if raw is None:
            raw = {str(course["id"]): _first(course, *aliases, default=[])
                   for course in courses if "id" in course}
        if isinstance(raw, dict) and any(isinstance(rows, list) for rows in raw.values()):
            raw = [{"courseId": _course_id(row) or course_id, **row}
                   for course_id, rows in raw.items() for row in _records(rows)]
        normalized[key] = [_canonical(row, *_FIELDS) for row in _records(raw)]

    read_ids = {str(item) for item in (snapshot.get("readAnnouncementIds") or [])}
    for row in normalized["announcements"]:
        row["isRead"] = bool(row.get("isRead")) or str(row.get("id")) in read_ids
    return normalized


def _grade(row: dict) -> str:
    display = row.get("displayedGrade")
    if display:
        return _plain(display)
    if row.get("percentage") is not None:
        return f"{row['percentage']}%"
    if row.get("pointsNumerator") is not None:
        return f"{row['pointsNumerator']}/{row.get('pointsDenominator') or '?'}"
    return "Not graded"


def _score(number, out_of) -> str:
    if number is None:
        return "ungraded"
    return str(number) if out_of is None else f"{number}/{out_of}"


def _course_view(course: dict) -> dict:
    return {
        "id": str(course.get("id", "")), "code": course.get("code") or "", "name": _title(course),
        "semester": course.get("semester"), "instructor": course.get("instructor"),
        "is_active": course.get("isActive", True), "is_pinned": bool(course.get("isPinned")),
        "completed_topics": course.get("completedTopics"), "total_topics": course.get("totalTopics"),
        "final_grade_percent": course.get("finalGradePercent"),
        "final_grade_display": course.get("finalGradeDisplay"), "fol_url": course.get("folUrl"),
    }


def _module_view(module: dict) -> dict:
    return {
        "id": str(module.get("id", "")), "title": _title(module),
        "description": _plain(module.get("descriptionHtml")),
        "modules": [_module_view(child) for child in module["modules"]],
        "topics": [{
            "id": str(topic.get("id", "")), "title": _title(topic), "type": topic.get("type") or "other",
            "url": topic.get("url"), "file_ext": topic.get("fileExt"),
            "is_completed": bool(topic.get("isCompleted")), "due_date": topic.get("dueDate"),
        } for topic in module["topics"]],
    }


class FolClient:
    def __init__(self, data_dir: Path, server_url: str = "http://127.0.0.1:47832", *,
                 fol_token: str = "", token_file: Path | None = None,
                 token_provider: Callable[[], str | None] | None = None,
                 url_provider: Callable[[], str | None] | None = None):
        path = Path(data_dir)
        self._snapshot_file = path / "fol-snapshot.json"
        self._token_file = Path(token_file) if token_file is not None else path / "fol-companion-token.txt"
        self._fol_token = fol_token
        self._token_provider = token_provider
        self._url_provider = url_provider
        self._server_url = server_url
        self._snapshot_key: tuple[int, int, int] | None = None
        self._snapshot: dict | None = None
        self._remote_lock = asyncio.Lock()
        self._remote_snapshot: dict | None = None
        self._remote_key: tuple[str, str] | None = None
        self._remote_expires = 0.0

    def _url(self) -> str:
        provided = self._url_provider() if self._url_provider else None
        return ((provided or "").strip() or self._server_url.strip()).rstrip("/")

    def _token(self) -> str:
        provided = self._token_provider() if self._token_provider else None
        token = (provided or "").strip() or self._fol_token.strip()
        if token:
            return token
        try:
            return self._token_file.read_text(encoding="utf-8").strip()
        except (OSError, ValueError):
            return ""

    def _remote_source(self) -> tuple[str, str] | None:
        url = self._url()
        if not url:
            return None
        from urllib.parse import urlsplit
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        is_loopback = host in {"127.0.0.1", "localhost", "::1"}
        if parts.scheme == "https":
            return url, self._token()
        if parts.scheme == "http" and is_loopback and not self._snapshot_file.is_file() and (token := self._token()):
            return url, token
        return None

    async def refresh_remote(self, force: bool = False) -> bool:
        async with self._remote_lock:
            source = self._remote_source()
            if source is None or not source[1]:
                return False
            if source == self._remote_key and not force and monotonic() < self._remote_expires:
                return True
            url, token = source
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=18)) as session:
                    async with session.get(url + "/api/bootstrap", allow_redirects=False,
                                           headers={"Authorization": f"Bearer {token}"}) as response:
                        if response.status != 200:
                            return False
                        payload = await response.json(content_type=None)
                snapshot = payload.get("snapshot") if isinstance(payload, dict) else None
                if not isinstance(snapshot, dict):
                    return False
                normalized = _normalize(snapshot)
            except (aiohttp.ClientError, TimeoutError, TypeError, ValueError):
                return False
            self._remote_snapshot = normalized
            self._remote_key = source
            self._remote_expires = monotonic() + _REMOTE_TTL
            return True

    async def ensure_fresh(self) -> None:
        if self._remote_source() is not None:
            await self.refresh_remote()

    def _load(self) -> dict | None:
        if (source := self._remote_source()) is not None:
            return self._remote_snapshot if self._remote_key == source else None
        try:
            stat = self._snapshot_file.stat()
            key = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
            if key != self._snapshot_key:
                with self._snapshot_file.open(encoding="utf-8") as file:
                    raw = json.load(file)
                if not isinstance(raw, dict):
                    return self._snapshot
                raw = _first(raw, "snapshot", "data", default=raw) if "courses" not in raw else raw
                if isinstance(raw, dict):
                    self._snapshot = _normalize(raw)
                    self._snapshot_key = key
        except FileNotFoundError:
            self._snapshot = None
            self._snapshot_key = None
        except (OSError, ValueError):
            # A partial write during sync should not replace a good cached snapshot.
            pass
        return self._snapshot

    def _require_snapshot(self) -> dict:
        snapshot = self._load()
        if snapshot is None:
            raise ToolError("FOL hasn't synced a snapshot yet.")
        return snapshot

    @staticmethod
    def _courses(snapshot: dict, course: str | None = None) -> list[dict]:
        courses = snapshot["courses"]
        if course is None or not course.strip():
            return courses
        match = course.strip().casefold()
        compact = _compact_code(match)
        keys = ("id", "code", "name")

        def aliases_for(row: dict) -> tuple[str, ...]:
            c_key = _compact_code(str(row.get("code", "")))
            friendly = _FRIENDLY_COURSES.get(c_key)
            extra = _COURSE_ALIASES.get(c_key, ())
            return ((friendly.casefold(),) if friendly else ()) + extra

        exact = [row for row in courses if any(
            str(row.get(key, "")).casefold() == match
            or (compact and _compact_code(str(row.get(key, ""))) == compact)
            for key in keys
        ) or match in aliases_for(row) or (compact and any(_compact_code(a) == compact for a in aliases_for(row)))]
        if exact:
            return exact
        return [row for row in courses if any(
            match in str(row.get(key, "")).casefold()
            or (compact and compact in _compact_code(str(row.get(key, ""))))
            for key in ("code", "name")
        ) or any(match in a or a in match for a in aliases_for(row))]

    @classmethod
    def _rows(cls, snapshot: dict, key: str, course: str | None) -> list[dict]:
        if not course:
            return snapshot[key]
        ids = {str(row.get("id")) for row in cls._courses(snapshot, course)}
        return [row for row in snapshot[key] if _course_id(row) in ids]

    @staticmethod
    def _course_label(snapshot: dict, row: dict) -> str:
        course = next((c for c in snapshot["courses"] if str(c.get("id")) == _course_id(row)), {})
        code = str(row.get("courseCode") or course.get("code") or "")
        name = str(row.get("courseName") or course.get("name") or "")
        key = _compact_code(code)
        if key in _FRIENDLY_COURSES:
            return _FRIENDLY_COURSES[key]
        return code or name or _course_id(row) or "FOL"

    @staticmethod
    def _course_fields(snapshot: dict, row: dict) -> dict:
        course_id = _course_id(row)
        course = next((c for c in snapshot["courses"] if str(c.get("id")) == course_id), {})
        return {"course_id": course_id, "course_code": row.get("courseCode") or course.get("code") or "",
                "course_name": row.get("courseName") or course.get("name") or ""}

    @classmethod
    def _announcement_view(cls, snapshot: dict, row: dict) -> dict:
        return {
            "id": str(row.get("id", "")), **cls._course_fields(snapshot, row), "title": _title(row),
            "body": _plain(row.get("bodyHtml")), "published_at": row.get("publishedAt"),
            "author": row.get("author"), "is_read": row["isRead"],
        }

    @classmethod
    def _upcoming(cls, snapshot: dict, now: datetime, days: int | None = None) -> list[dict]:
        entries = []
        for key, kind, excluded in (
            ("assignments", "assignment", {"submitted", "graded"}),
            ("quizzes", "quiz", {"completed", "closed"}),
        ):
            for row in snapshot[key]:
                due = row.get("dueDate") or row.get("endDate")
                when = _date(due)
                if (when is None or when < now or (days is not None and when > now + timedelta(days=days))
                        or row.get("status") in excluded or row.get("isClosed")):
                    continue
                entries.append((when, {
                    **row, "kind": kind, "type": kind, "title": _title(row), "name": _title(row),
                    "courseCode": cls._course_label(snapshot, row), "dueDate": due,
                    "relative": _time_label(when, now),
                }))
        return [row for _, row in sorted(entries, key=lambda item: item[0])]

    @staticmethod
    def _recent_announcements(rows: list[dict]) -> list[dict]:
        earliest = datetime.min.replace(tzinfo=timezone.utc)
        return sorted(rows, key=lambda row: _date(row.get("publishedAt")) or earliest, reverse=True)

    def summary(self) -> dict:
        snapshot = self._load()
        if snapshot is None:
            return {"available": False, "last_sync_at": None, "courses": [], "upcoming": [],
                    "announcements": [], "grades_summary": []}
        grades_summary = []
        for course in snapshot["courses"]:
            grades = [row for row in snapshot["grades"] if _course_id(row) == str(course.get("id"))]
            final = next((row for row in grades if row.get("itemType") == "final"), {})
            if not final:
                final = next((row for row in grades if row.get("isFinal")
                              and row.get("itemType") != "calculated"), {})
            calculated = next((row for row in grades if row.get("itemType") == "calculated"), {})
            total = final or calculated
            percent = _first(course, "finalGradePercent", default=total.get("percentage"))
            display = _first(course, "finalGradeDisplay", default=(_grade(total) if total else None))
            if total or percent is not None or display:
                grades_summary.append({
                    **self._course_fields(snapshot, {"courseId": course.get("id")}),
                    "grade_percent": percent, "grade_display": display,
                })
        upcoming = [{
            "id": str(row.get("id", "")), **self._course_fields(snapshot, row),
            "kind": row["kind"], "title": row["title"], "due_date": row["dueDate"],
            "relative": row["relative"], "status": row.get("status") or "",
            "out_of": row.get("outOf"), "weight_percent": row.get("weightPercent"),
        } for row in self._upcoming(snapshot, datetime.now(timezone.utc))[:20]]
        return {
            "available": True, "last_sync_at": snapshot["last_sync_at"],
            "courses": [_course_view(course) for course in snapshot["courses"]],
            "upcoming": upcoming,
            "announcements": [self._announcement_view(snapshot, row)
                              for row in self._recent_announcements(snapshot["announcements"])[:8]],
            "grades_summary": grades_summary,
        }

    def course_detail(self, course_id: str) -> dict | None:
        snapshot = self._load()
        if snapshot is None:
            return None
        course_id = str(course_id)
        course = next((row for row in snapshot["courses"] if str(row.get("id")) == course_id), None)
        if course is None:
            return None
        rows = {key: [row for row in snapshot[key] if _course_id(row) == course_id]
                for key in ("assignments", "quizzes", "grades", "announcements")}
        return {
            "course": _course_view(course),
            "modules": [_module_view(module) for module in snapshot["modulesByCourse"].get(course_id, [])],
            "assignments": [{
                "id": str(row.get("id", "")), "name": _title(row), "due_date": row.get("dueDate"),
                "status": row.get("status") or "", "score": row.get("score"), "out_of": row.get("outOf"),
                "weight_percent": row.get("weightPercent"), "instructions": _plain(row.get("instructionsHtml")),
                "feedback": _plain(row.get("feedbackHtml")),
            } for row in rows["assignments"]],
            "quizzes": [{
                "id": str(row.get("id", "")), "name": _title(row),
                "due_date": row.get("dueDate") or row.get("endDate"), "status": row.get("status") or "",
                "best_score": row.get("bestScore"), "out_of": row.get("outOf"),
                "time_limit_minutes": row.get("timeLimitMinutes"),
                "attempts_completed": row.get("attemptsCompleted"), "attempts_allowed": row.get("attemptsAllowed"),
            } for row in rows["quizzes"]],
            "grades": [{
                "id": str(row.get("id", "")), "name": _title(row), "category": row.get("category"),
                "displayed_grade": _grade(row), "percentage": row.get("percentage"),
                "item_type": row.get("itemType"), "is_final": bool(row.get("isFinal"))
                or row.get("itemType") == "final",
            } for row in rows["grades"]],
            "announcements": [self._announcement_view(snapshot, row)
                              for row in self._recent_announcements(rows["announcements"])],
        }

    async def fetch_topic_content(self, course_id: str, topic_id: str) -> dict:
        await self.ensure_fresh()
        snapshot = self._require_snapshot()
        modules = snapshot["modulesByCourse"].get(str(course_id), [])
        topic = next((topic for module, _ in _visit_modules(modules) for topic in module["topics"]
                      if str(topic.get("id")) == str(topic_id)), None)
        if topic is None:
            raise ToolError("That topic isn't in the FOL snapshot for this course.")
        token = self._token()
        if not token:
            raise ToolError("FOL's companion token is unavailable.")
        url = self._url()
        if not url:
            raise ToolError("FOL's companion URL is unavailable.")
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=18)) as session:
                async with session.post(url + "/api/topics/content", json=topic, allow_redirects=False,
                                        headers={"Authorization": f"Bearer {token}"}) as response:
                    if response.status != 200:
                        raise ToolError(f"FOL couldn't open that topic (HTTP {response.status}).")
                    body = bytearray()
                    async for chunk in response.content.iter_chunked(64 * 1024):
                        if len(body) + len(chunk) > _MAX_TOPIC_BYTES:
                            raise ToolError("The topic file is too large to open through GXBrain.")
                        body.extend(chunk)
                    payload = json.loads(body)
                    if not isinstance(payload, dict):
                        raise ValueError("Expected a FOL topic payload")
        except (aiohttp.ClientError, TimeoutError, ValueError, UnicodeError) as exc:
            raise ToolError("FOL couldn't load the live topic content.") from exc
        text = _plain(payload.get("html")) or payload.get("text") or ""
        kind = payload.get("kind") or "unsupported"
        if not text and kind == "pdf":
            text = _extract_pdf_text(payload.get("dataUrl"))
        if not text:
            metadata = [value for key in ("fileName", "mimeType") if (value := payload.get(key))]
            text = " · ".join(metadata) or _plain(topic.get("descriptionHtml"))
        return {"title": payload.get("title") or topic["title"], "kind": kind,
                "text": text[:_MAX_TOPIC_TEXT], "url": payload.get("url") or topic.get("url") or ""}

    def fol_overview(self, days: int = 7) -> str:
        if type(days) is not int or not 1 <= days <= 90:
            raise ToolError("Choose an overview window from 1 to 90 days.")
        snapshot = self._require_snapshot()
        courses = [course for course in snapshot["courses"] if course.get("isActive", True)]
        names = [self._course_label(snapshot, {"courseId": course.get("id"), "courseCode": course.get("code"), "courseName": _title(course)})
                 for course in courses]
        upcoming = self._upcoming(snapshot, datetime.now(timezone.utc), days)
        unread = sum(not row["isRead"] for row in snapshot["announcements"])
        items = [f"- {row['title']} ({row['courseCode']}, {row['kind']}), "
                 f"due {row['dueDate']} ({row['relative']})" for row in upcoming]
        return "\n".join([
            "Enrolled courses: " + (", ".join(names) if names else "none"),
            f"{unread} unread announcement{'s' if unread != 1 else ''}.",
            f"Due in the next {days} days:" if items else
            f"No assignments or quizzes due in the next {days} days.", *items,
        ])

    def fol_assignments(self, course: str | None = None, status: str = "all",
                        query: str | None = None) -> str:
        snapshot = self._require_snapshot()
        if status not in {"all", "todo", "submitted", "graded", "overdue"}:
            raise ToolError("Choose all, todo, submitted, graded, or overdue.")
        rows = self._rows(snapshot, "assignments", course)
        if status != "all":
            rows = [row for row in rows if row.get("status") == status]
        lines = []
        for row in rows:
            instructions = _plain(row.get("instructionsHtml"))
            feedback = _plain(row.get("feedbackHtml"))
            haystack = f"{_title(row)} {instructions} {feedback}".casefold()
            if query and query.casefold() not in haystack:
                continue
            fields = [f"{_title(row)} ({self._course_label(snapshot, row)})",
                      f"Status: {row.get('status') or 'unknown'}",
                      f"Due: {row.get('dueDate') or 'no due date'}",
                      f"Score: {_score(row.get('score'), row.get('outOf'))}"]
            if row.get("weightPercent") is not None:
                fields.append(f"Weight: {row['weightPercent']}%")
            if instructions:
                fields.append(f"Instructions: {instructions[:600]}")
            if feedback:
                fields.append(f"Feedback: {feedback[:500]}")
            lines.append("\n".join(fields))
        return "\n\n".join(lines) or "No assignments matched."

    def fol_grades(self, course: str | None = None) -> str:
        snapshot = self._require_snapshot()
        lines = []
        for row in self._courses(snapshot, course):
            rows = [grade for grade in snapshot["grades"] if _course_id(grade) == str(row.get("id"))]
            if not rows and row.get("finalGradePercent") is None and not row.get("finalGradeDisplay"):
                continue
            code = str(row.get("code") or "")
            spoken = _FRIENDLY_COURSES.get(_compact_code(code))
            lines.append(spoken if spoken else (f"{_title(row)} ({code})" if code else _title(row)))
            if not any(grade.get("isFinal") or grade.get("itemType") == "final" for grade in rows):
                fallback = row.get("finalGradeDisplay")
                if not fallback and row.get("finalGradePercent") is not None:
                    fallback = f"{row['finalGradePercent']}%"
                if fallback:
                    lines.append(f"- Final total: {fallback}")
            for grade in sorted(rows, key=lambda item: not (item.get("isFinal") or
                                                           item.get("itemType") in {"final", "calculated"})):
                kind = grade.get("itemType") or ("final" if grade.get("isFinal") else "item")
                detail = f" ({kind} total)" if kind in {"final", "calculated"} else ""
                comments = _plain(grade.get("commentsHtml"))
                lines.append(f"- {_title(grade)}{detail}: {_grade(grade)}"
                             + (f" — {comments[:350]}" if comments else ""))
        return "\n".join(lines) or "No grades matched."

    def fol_announcements(self, course: str | None = None, limit: int = 8) -> str:
        if type(limit) is not int or not 1 <= limit <= 50:
            raise ToolError("Choose an announcement limit from 1 to 50.")
        snapshot = self._require_snapshot()
        rows = self._recent_announcements(self._rows(snapshot, "announcements", course))[:limit]
        return "\n\n".join(
            f"{_title(row)} ({self._course_label(snapshot, row)})"
            f" — {row.get('publishedAt') or 'undated'}"
            f"{' — unread' if not row['isRead'] else ''}\n{_plain(row.get('bodyHtml'))[:1000]}"
            for row in rows
        ) or "No announcements matched."

    def fol_quizzes(self, course: str | None = None, status: str = "all") -> str:
        snapshot = self._require_snapshot()
        if status not in {"all", "upcoming", "available", "completed", "closed"}:
            raise ToolError("Choose all, upcoming, available, completed, or closed.")
        rows = self._rows(snapshot, "quizzes", course)
        lines = []
        for row in rows:
            if status != "all" and row.get("status") != status:
                continue
            limit = row.get("timeLimitMinutes")
            allowed = row.get("attemptsAllowed")
            lines.append(
                f"{_title(row)} ({self._course_label(snapshot, row)}) — {row.get('status') or 'unknown'}\n"
                f"Due: {row.get('dueDate') or row.get('endDate') or 'no due date'}\n"
                f"Time limit: {f'{limit} min' if limit is not None else 'not specified'}\n"
                f"Attempts: {row.get('attemptsCompleted') or 0}/{allowed if allowed is not None else 'unspecified'}\n"
                f"Best score: {_score(row.get('bestScore'), row.get('outOf'))}"
            )
        return "\n\n".join(lines) or "No quizzes matched."

    def _search_content(self, snapshot: dict, course: str | None, query: str) -> str:
        words = query.casefold().split()
        if not words:
            raise ToolError("What should I search for in FOL?")
        matches = []

        def consider(kind: str, row: dict, label: str, *fields: str) -> None:
            title = _title(row)
            content = " ".join(_plain(row.get(field)) for field in fields)
            if kind == "discussion":
                posts = _records(row.get("posts"))
                content += " " + " ".join(
                    f"{post.get('subject') or _title(post)} {_plain(_first(post, 'bodyHtml', 'body_html', 'body'))}"
                    for post in posts
                )
            haystack = f"{title} {label} {content}".casefold()
            if all(word in haystack for word in words):
                topic_id = f", topic ID {row['id']}" if kind == "topic" and "id" in row else ""
                score = sum(word in title.casefold() for word in words)
                matches.append((score, f"- {title} ({label}, {kind}{topic_id})"
                                       + (f" — {' '.join(content.split())[:220]}" if content.strip() else "")))

        course_ids = {str(row.get("id")) for row in self._courses(snapshot, course)} if course else None
        for course_id, modules in snapshot["modulesByCourse"].items():
            if course_ids is not None and course_id not in course_ids:
                continue
            label = self._course_label(snapshot, {"courseId": course_id})
            for module, _ in _visit_modules(modules):
                consider("module", module, label, "descriptionHtml")
                for topic in module["topics"]:
                    consider("topic", topic, label, "descriptionHtml")
        for key, kind, fields in (
            ("assignments", "assignment", ("instructionsHtml", "feedbackHtml")),
            ("quizzes", "quiz", ("descriptionHtml",)),
            ("discussions", "discussion", ("descriptionHtml",)),
            ("announcements", "announcement", ("bodyHtml",)),
        ):
            for row in self._rows(snapshot, key, course):
                consider(kind, row, self._course_label(snapshot, row), *fields)
        matches.sort(key=lambda result: result[0], reverse=True)
        return "\n".join(text for _, text in matches[:20]) or "No FOL content matched."

    async def fol_content(self, action: str, course: str | None = None, query: str | None = None,
                          topic_id: str | None = None) -> str:
        await self.ensure_fresh()
        snapshot = self._require_snapshot()
        if action == "search":
            return self._search_content(snapshot, course, query or "")
        if action not in {"modules", "read_topic"}:
            raise ToolError("Choose search, modules, or read_topic.")
        if action == "modules" and not course:
            raise ToolError("Which course should I list modules for?")
        if action == "read_topic" and not topic_id:
            raise ToolError("Which topic ID should I open?")

        selected = self._courses(snapshot, course)
        if course and not selected:
            raise ToolError(f"No FOL course matched {course}.")
        course_ids = [str(row.get("id")) for row in selected] if course else list(snapshot["modulesByCourse"])
        lines = []
        topic_courses = []
        for course_id in course_ids:
            label = self._course_label(snapshot, {"courseId": course_id})
            modules = snapshot["modulesByCourse"].get(course_id, [])
            if modules and action == "modules":
                lines.append(label)
            for module, depth in _visit_modules(modules):
                if action == "modules":
                    indent = "  " * depth
                    lines.append(f"{indent}- {_title(module)}")
                    lines.extend(f"{indent}  - {_title(topic)} (topic ID {topic.get('id', '?')})"
                                 for topic in module["topics"])
                elif any(str(topic.get("id")) == str(topic_id) for topic in module["topics"]):
                    topic_courses.append(course_id)

        if action == "modules":
            return "\n".join(lines) or "No modules found for that course."
        if not topic_courses:
            raise ToolError("That topic wasn't found in the FOL snapshot.")
        if len(set(topic_courses)) > 1:
            raise ToolError("That topic ID appears in multiple courses. Specify the course.")
        content = await self.fetch_topic_content(topic_courses[0], str(topic_id))
        detail = content["text"] or content["url"] or f"FOL returned a {content['kind']} topic."
        return f"{content['title']} ({content['kind']})\n{detail}"


def fol_tools(client: FolClient) -> list[Tool]:
    text = {"type": "string"}
    course = {"type": "string", "description": "Course code, name, or ID."}

    async def overview(args: dict) -> str:
        await client.ensure_fresh()
        return client.fol_overview(args.get("days", 7))

    async def assignments(args: dict) -> str:
        await client.ensure_fresh()
        return client.fol_assignments(args.get("course"), args.get("status", "all"), args.get("query"))

    async def grades(args: dict) -> str:
        await client.ensure_fresh()
        return client.fol_grades(args.get("course"))

    async def announcements(args: dict) -> str:
        await client.ensure_fresh()
        return client.fol_announcements(args.get("course"), args.get("limit", 8))

    async def quizzes(args: dict) -> str:
        await client.ensure_fresh()
        return client.fol_quizzes(args.get("course"), args.get("status", "all"))

    async def content(args: dict) -> str:
        return await client.fol_content(args["action"], args.get("course"), args.get("query"),
                                        args.get("topic_id"))

    return [
        Tool("fol_overview", "Summarize FOL courses, deadlines, and unread announcements.",
             object_schema({"days": {"type": "integer", "minimum": 1, "maximum": 90}}), Tier.READ, overview),
        Tool("fol_assignments", "Find FOL assignments with instructions, scores, and feedback.",
             object_schema({"course": course, "status": {"type": "string", "enum": [
                 "all", "todo", "submitted", "graded", "overdue",
             ]}, "query": text}), Tier.READ, assignments),
        Tool("fol_grades", "Show FOL grades, final grades, and calculated totals by course.",
             object_schema({"course": course}), Tier.READ, grades),
        Tool("fol_announcements", "Read recent FOL announcements.",
             object_schema({"course": course, "limit": {"type": "integer", "minimum": 1, "maximum": 50}}),
             Tier.READ, announcements),
        Tool("fol_content", "Search course material, list modules and topic IDs, or read a topic live.",
             object_schema({"action": {"type": "string", "enum": ["search", "modules", "read_topic"]},
                            "course": course, "query": text, "topic_id": text}, "action"),
             Tier.READ, content),
        Tool("fol_quizzes", "Find FOL quizzes, their due dates, attempts, time limits, and scores.",
             object_schema({"course": course, "status": {"type": "string", "enum": [
                 "all", "upcoming", "available", "completed", "closed",
             ]}}), Tier.READ, quizzes),
    ]
