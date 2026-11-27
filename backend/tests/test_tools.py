import asyncio
from datetime import datetime, timedelta, timezone
import json
import os
import socket
import sys
from types import SimpleNamespace

import aiohttp
import pytest
from aiohttp import web


def test_keepsmile_frames():
    from gxbrain.tools import keepsmile as k

    assert k.ON.hex() == "5bf000b5"
    assert k.OFF.hex() == "5b0f00b5"
    assert k.MODE_RESET.hex() == "5a0a0f0305a5"
    assert k.color(125, 211, 252, 70).hex() == "5a00017dd3fc004600a5"
    assert k.mode(k.MODES["rainbow"], 4).hex() == "5a0af00305a5"
    sunday = datetime(2026, 11, 29, 12, 34, 56)
    assert [frame.hex() for frame in k.handshake(sunday)] == [
        "fa0100ef", "a0001a0b1d0c223800000a", "5f0100f5",
    ]


@pytest.mark.parametrize("available", [False, True])
def test_keepsmile_reports_unavailable_ble(monkeypatch, available):
    from gxbrain.tools.keepsmile import KeepSmileStrip, OFF
    from gxbrain.tools.registry import ToolError

    class UnreachableClient:
        def __init__(self, address, *, timeout):
            self.address = address

        async def connect(self):
            raise OSError("Bluetooth is down")

        async def disconnect(self):
            pass

    module = SimpleNamespace(BleakClient=UnreachableClient) if available else None
    monkeypatch.setitem(sys.modules, "bleak", module)
    with pytest.raises(ToolError, match="reach the lights" if available else "isn't installed"):
        asyncio.run(KeepSmileStrip("mock").send([OFF]))


def test_light_actions_and_saved_scenes(tmp_path):
    from gxbrain.tools.lights import LightsController
    from gxbrain.tools.registry import ToolError

    class Strip:
        address = "mock"
        frames = []

        async def send(self, frames):
            self.frames.append(frames)

    async def run():
        strip = Strip()
        path = tmp_path / "scenes.json"
        lights = LightsController(strip, path)
        assert lights.snapshot()["state"]["on"] is False
        await lights.execute({"action": "scene", "scene": "ice"})
        assert lights.snapshot()["state"] == {
            "on": True, "rgb": [125, 211, 252], "hex": "#7dd3fc",
            "brightness": 70, "mode": "solid", "active_scene": "ice",
        }
        await lights.execute({"action": "mode", "mode": "fade"})
        await lights.execute({"action": "colour", "colour": "red", "brightness": 22})
        assert strip.frames[-1][-2].hex() == "5a0a0f0305a5"
        await lights.execute({"action": "save_scene", "scene": "reading"})
        lights = LightsController(strip, path)
        await lights.execute({"action": "scene", "scene": "reading"})
        assert lights.snapshot()["state"]["hex"] == "#ff0000"
        await lights.execute({"action": "off"})
        assert lights.snapshot()["state"]["on"] is False
        with pytest.raises(ToolError):
            await lights.execute({"action": "mode", "mode": "invalid"})

    asyncio.run(run())


def test_light_queue_sends_only_latest_waiter(tmp_path):
    from gxbrain.tools.lights import LightsController

    class Strip:
        def __init__(self):
            self.release = asyncio.Event()
            self.started = asyncio.Event()
            self.levels = []

        async def send(self, frames):
            self.levels.append(frames[-1][7])
            self.started.set()
            await self.release.wait()

    async def run():
        strip = Strip()
        lights = LightsController(strip, tmp_path / "scenes.json")
        first = asyncio.create_task(lights.execute({"action": "brightness", "brightness": 10}))
        await strip.started.wait()
        middle = asyncio.create_task(lights.execute({"action": "brightness", "brightness": 20}))
        latest = asyncio.create_task(lights.execute({"action": "brightness", "brightness": 30}))
        await asyncio.sleep(0)
        strip.release.set()
        await asyncio.gather(first, middle, latest)
        assert strip.levels == [10, 30]
        assert lights.snapshot()["state"]["brightness"] == 30

    asyncio.run(run())


@pytest.fixture
def snapshot():
    now = datetime.now(timezone.utc)
    topic = {
        "id": "42", "moduleId": "2", "courseId": "1", "title": "Vectors",
        "type": "html", "url": "/d2l/le/content/1/viewContent/42/View",
        "fileExt": "html", "isCompleted": False, "dueDate": None,
        "descriptionHtml": "<p>Read about vector magnitude.</p>",
    }
    return {
        "lastFullSyncAt": now.isoformat(),
        "courses": [{"id": "1", "name": "Physics I", "code": "PHY100", "isActive": True}],
        "modulesByCourse": {"1": [{"id": "2", "title": "Unit 1", "modules": [
            {"id": "3", "title": "Lessons", "modules": [], "topics": [topic]},
        ], "topics": []}]},
        "assignments": [{
            "id": "4", "courseId": "1", "name": "Lab report", "status": "todo",
            "dueDate": (now + timedelta(days=2)).isoformat(), "weightPercent": 10,
            "instructionsHtml": "<p>Measure <strong>velocity</strong>.</p>",
            "feedbackHtml": "<p>Show your work.</p>", "score": 9, "outOf": 10,
        }],
        "quizzes": [{
            "id": "5", "courseId": "1", "name": "Kinematics", "status": "available",
            "dueDate": (now + timedelta(days=1)).isoformat(), "timeLimitMinutes": 30,
            "attemptsCompleted": 1, "attemptsAllowed": 2, "bestScore": 9, "outOf": 10,
        }],
        "grades": [{"id": "6", "courseId": "1", "name": "Final", "itemType": "final",
                    "percentage": 90, "displayedGrade": "90%"}],
        "announcements": [{"id": "7", "courseId": "1", "title": "Lab update",
                           "bodyHtml": "<p>Bring a notebook.</p>", "isRead": False}],
        "discussions": [{"id": "8", "courseId": "1", "title": "Lab discussion",
                         "posts": [{"subject": "Tips", "bodyHtml": "<p>Try a protractor.</p>"}]}],
        "calendarEvents": [],
    }


def test_fol_snapshot_tools_and_reload(tmp_path, snapshot):
    from gxbrain.tools.fol import FolClient

    path = tmp_path / "fol-snapshot.json"
    fol = FolClient(tmp_path)
    assert fol.summary()["available"] is False
    path.write_text(json.dumps(snapshot))
    summary = fol.summary()
    assert [item["title"] for item in summary["upcoming"]] == ["Kinematics", "Lab report"]
    assert summary["upcoming"][0]["course_code"] == "PHY100"
    assert summary["grades_summary"][0]["grade_display"] == "90%"
    assert summary["announcements"][0]["body"] == "Bring a notebook."
    detail = fol.course_detail("1")
    assert detail["modules"][0]["title"] == "Unit 1"
    assert detail["modules"][0]["modules"][0]["topics"][0]["file_ext"] == "html"
    assert detail["assignments"][0]["instructions"] == "Measure velocity."
    assert "1 unread" in fol.fol_overview()
    assert "Show your work." in fol.fol_assignments(course="phy", query="velocity")
    assert "90%" in fol.fol_grades()
    assert "Bring a notebook." in fol.fol_announcements()
    assert "30 min" in fol.fol_quizzes(status="available")
    assert "42" in asyncio.run(fol.fol_content("modules", course="Physics"))
    assert "Vectors" in asyncio.run(fol.fol_content("search", query="magnitude"))
    assert "Lab discussion" in asyncio.run(fol.fol_content("search", query="protractor"))
    previous = path.stat().st_mtime_ns
    snapshot["courses"][0]["name"] = "Applied Physics"
    path.write_text(json.dumps({"snapshot": snapshot}))
    os.utime(path, ns=(previous + 10_000, previous + 10_000))
    assert fol.summary()["courses"][0]["name"] == "Applied Physics"


def test_fol_legacy_course_embedded_collections(tmp_path):
    from gxbrain.tools.fol import FolClient

    data = {"data": {"last_sync_at": "2026-11-27", "courses": {
        "1": {"code": "PHY100", "name": "Physics I", "modules": [
            {"id": "2", "title": "Unit 1", "children": [
                {"id": "3", "title": "Lessons", "contentTopics": [
                    {"id": "42", "title": "Vectors", "description": "Vector magnitude"},
                ]},
            ]},
        ], "assignments": [{"id": "4", "name": "Lab report", "weight_percent": 10,
                            "instructions": "Measure velocity."}]},
    }}}
    (tmp_path / "fol-snapshot.json").write_text(json.dumps(data))
    fol = FolClient(tmp_path)
    assert fol.summary()["last_sync_at"] == "2026-11-27"
    assert fol.course_detail("1")["assignments"][0]["weight_percent"] == 10
    assert "topic ID 42" in asyncio.run(fol.fol_content("search", query="magnitude"))


async def _with_http_app(app, check):
    runner = web.AppRunner(app)
    await runner.setup()
    try:
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        await check(f"http://127.0.0.1:{runner.addresses[0][1]}")
    finally:
        await runner.cleanup()


def test_fol_topic_sends_full_record_and_cleans_html(tmp_path, snapshot):
    from gxbrain.tools.fol import FolClient

    (tmp_path / "fol-snapshot.json").write_text(json.dumps(snapshot))
    (tmp_path / "fol-companion-token.txt").write_text("secret\n")

    async def content(request):
        assert request.headers["Authorization"] == "Bearer secret"
        assert request.content_type == "application/json"
        assert await request.json() == snapshot["modulesByCourse"]["1"][0]["modules"][0]["topics"][0]
        return web.json_response({
            "title": "Vectors", "kind": "html",
            "html": "<h1>Vectors &amp; Scalars</h1><p>Read <b>this</b>.</p><script>hidden</script>",
        })

    async def check(url):
        fol = FolClient(tmp_path, url)
        result = await fol.fetch_topic_content("1", "42")
        assert result["text"] == "Vectors & Scalars\nRead this."
        assert "Read this." in await fol.fol_content("read_topic", topic_id="42")

    app = web.Application()
    app.router.add_post("/api/topics/content", content)
    asyncio.run(_with_http_app(app, check))


def test_fol_topic_returns_document_metadata_without_binary_data(tmp_path, snapshot):
    from gxbrain.tools.fol import FolClient

    (tmp_path / "fol-snapshot.json").write_text(json.dumps(snapshot))
    (tmp_path / "fol-companion-token.txt").write_text("secret")

    async def content(_):
        return web.json_response({"kind": "pdf", "title": "Vectors", "fileName": "vectors.pdf",
                                  "mimeType": "application/pdf", "dataUrl": "data:application/pdf;base64,AAAA"})

    async def check(url):
        result = await FolClient(tmp_path, url).fetch_topic_content("1", "42")
        assert result == {"kind": "pdf", "title": "Vectors", "text": "vectors.pdf · application/pdf",
                          "url": "/d2l/le/content/1/viewContent/42/View"}

    app = web.Application()
    app.router.add_post("/api/topics/content", content)
    asyncio.run(_with_http_app(app, check))


def test_search_primary_fallback_and_news(monkeypatch):
    from gxbrain.tools import search

    async def searxng(request):
        assert request.query["format"] == "json"
        if request.query["q"] == "fallback":
            return web.json_response({"results": []})
        if request.query.get("categories") == "news":
            now = datetime.now(timezone.utc)
            return web.json_response({"results": [
                {"title": "Old", "url": "https://example.org/old",
                 "publishedDate": (now - timedelta(days=3)).isoformat()},
                {"title": "Recent", "url": "https://example.org/recent",
                 "publishedDate": now.isoformat()},
            ]})
        return web.json_response({"results": [
            {"title": "<b>Vectors</b>", "url": "https://example.org/vector", "content": "Snippet"},
        ]})

    async def wiki(request):
        assert request.query["gsrsearch"] == "fallback"
        return web.json_response({"query": {"pages": [
            {"title": "Vector space", "index": 1, "extract": "Linear algebra"},
        ]}})

    async def check(url):
        monkeypatch.setattr(search, "WIKIPEDIA_API", url + "/wiki")
        client = search.SearchClient(url)
        assert await client.is_searxng_reachable()
        assert (await client.web_search("vectors"))[0].title == "Vectors"
        assert (await client.web_search("fallback"))[0].url.endswith("/Vector_space")
        assert [hit.title for hit in await client.news_search("vectors")] == ["Recent"]

    app = web.Application()
    app.router.add_get("/search", searxng)
    app.router.add_get("/wiki", wiki)
    asyncio.run(_with_http_app(app, check))


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:9000/", "http://192.168.1.4/", "file:///etc/hosts", "http://[::1]/",
])
def test_read_page_blocks_nonpublic_urls(url):
    from gxbrain.tools.search import SearchClient
    from gxbrain.tools.registry import ToolError

    with pytest.raises(ToolError):
        asyncio.run(SearchClient().read_page(url))


def test_public_url_rejects_mixed_dns(monkeypatch):
    from gxbrain.tools.search import check_public_url
    from gxbrain.tools.registry import ToolError

    async def mixed(self, *args, **kwargs):
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
        ]

    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", mixed)
    with pytest.raises(ToolError):
        asyncio.run(check_public_url("https://mixed.example/"))


def test_read_page_blocks_private_redirect(monkeypatch):
    from gxbrain.tools import search
    from gxbrain.tools.registry import ToolError

    async def redirect(request):
        raise web.HTTPFound("http://127.0.0.1/private")

    original = search.check_public_url

    async def check_url(url):
        if url.host == "public.example":
            return [{"hostname": url.host, "host": "127.0.0.1", "port": url.port,
                     "family": socket.AF_INET, "proto": socket.IPPROTO_TCP,
                     "flags": socket.AI_NUMERICHOST}]
        return await original(url)

    async def check(url):
        monkeypatch.setattr(search, "check_public_url", check_url)
        with pytest.raises(ToolError, match="public HTTP"):
            await search.SearchClient().read_page(url.replace("127.0.0.1", "public.example"))

    app = web.Application()
    app.router.add_get("/", redirect)
    asyncio.run(_with_http_app(app, check))


def test_conversation_history_fts_and_deletions(tmp_path):
    from gxbrain.tools.memory import ConversationLog

    path = tmp_path / "turns.sqlite"
    log = ConversationLog(path)
    first = log.add("mobile", "Explain vectors", "A vector has magnitude.", [{"name": "web_search"}], "voice")
    second = log.add("mobile", "Explain scalars", "A scalar has magnitude.", [], "text")
    assert log.count() == 2
    reopened = ConversationLog(path)
    assert reopened.search('vect"')[0]["id"] == first
    assert reopened.search("magnitude")[0]["id"] == second
    assert reopened.recent(1)[0]["mode"] == "text"
    assert reopened.search("", 1) == reopened.recent(1)
    assert reopened.search("vectors")[0]["tools"] == [{"name": "web_search"}]
    assert reopened.delete(first)
    assert reopened.search("vectors") == []
    assert reopened.delete_all() == 1
    assert reopened.count() == 0


def test_facts_seed_and_crud(tmp_path):
    from gxbrain.tools.memory import FactsStore

    seed = tmp_path / "facts.md"
    seed.write_text("# RoomBrain\n\n- Likes tea\n* Uses metric units\n")
    path = tmp_path / "knowledge.md"
    facts = FactsStore(path, seed)
    assert facts.facts() == ["Likes tea", "Uses metric units"]
    assert not facts.add("likes tea")
    assert facts.add("- Prefers blue")
    assert "Prefers blue." in facts.for_prompt()
    assert facts.forget("metric units") == ["Uses metric units"]
    assert facts.remove_exact("Likes tea")
    assert FactsStore(path, seed).facts() == ["Prefers blue"]


def test_registry_schemas_error_timeout_and_truncation(monkeypatch):
    from gxbrain.tools import registry

    async def run(args):
        if args.get("fail"):
            raise registry.ToolError("Custom failure")
        if args.get("unexpected"):
            raise RuntimeError("internal details")
        if args.get("slow"):
            await asyncio.sleep(1)
        return "x" * 7000

    monkeypatch.setattr(registry, "TOOL_TIMEOUT_S", 0.02)
    tools = registry.ToolRegistry()
    tools.register(registry.Tool("test", "Description", {}, registry.Tier.READ, run))
    assert tools.openai_schemas() == [{"type": "function", "function": {
        "name": "test", "description": "Description", "parameters": {},
    }}]
    assert tools.all() == [tools.get("test")]
    assert asyncio.run(tools.execute("test", {"fail": True})) == (False, "Custom failure")
    assert asyncio.run(tools.execute("absent", {}))[0] is False
    ok, message = asyncio.run(tools.execute("test", {"unexpected": True}))
    assert not ok and "internal details" not in message
    ok, message = asyncio.run(tools.execute("test", {"slow": True}))
    assert not ok and "timed out" in message
    ok, message = asyncio.run(tools.execute("test", {}))
    assert ok and len(message) == 6000


def test_default_tools_are_wired_into_rest_routes(tmp_path, snapshot):
    from gxbrain.auth import Auth
    from gxbrain.config import Config
    from gxbrain.server import create_app

    (tmp_path / "fol-snapshot.json").write_text(json.dumps(snapshot))
    config = Config(data_dir=tmp_path, fol_data_dir=tmp_path, static_dir=tmp_path,
                    roombrain_facts=tmp_path / "seed.md")
    auth = Auth(tmp_path)
    app = create_app(config, auth=auth, tts=object(), stt=object())

    async def check(url):
        async with aiohttp.ClientSession(headers={"Authorization": f"Bearer {auth.token}"}) as session:
            async with session.get(url + "/api/fol/course/1") as response:
                assert response.status == 200
                assert (await response.json())["assignments"][0]["weight_percent"] == 10
            async with session.post(url + "/api/lights", json={"action": "save_scene",
                                                               "scene": "custom"}) as response:
                assert response.status == 200
            async with session.get(url + "/api/lights") as response:
                assert "custom" in (await response.json())["scenes"]
            async with session.get(url + "/api/history") as response:
                assert await response.json() == {"turns": []}

    asyncio.run(_with_http_app(app, check))
