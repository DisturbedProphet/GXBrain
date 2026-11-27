import asyncio
import json
import os
import stat
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from gxbrain.agent import Agent, SentenceSplitter, clean_for_speech
from gxbrain.auth import Auth
from gxbrain.claude_client import ClaudeHaikuClient, ToolSplitter, parse_call
from gxbrain.config import Config, SettingsStore
from gxbrain.server import create_app


def chunk(**delta):
    return {"choices": [{"delta": delta}]}


class FakeClaude:
    def __init__(self):
        self.requests = []

    async def status(self):
        return {"reachable": True, "installed": True, "signed_in": True,
                "model": "claude-haiku-5-5", "source": "mac_bridge"}

    async def stream(self, messages, tools):
        self.requests.append((list(messages), tools))
        if messages[-1]["content"] == "Turn on the light":
            yield chunk(tool_calls=[{"id": "call-1", "index": 0, "type": "function",
                                    "function": {"name": "lights", "arguments": '{"action":"on"}'}}])
        else:
            yield chunk(content="**The light is on and ready to use.** ")
            yield chunk(content="Enjoy!")


class FakeRegistry:
    def __init__(self, lights=None):
        self.lights = lights

    def openai_schemas(self):
        return [{"type": "function", "function": {"name": "lights"}}]

    async def execute(self, name, arguments):
        if name == "lights" and arguments == {"action": "on"}:
            if self.lights is not None:
                self.lights.on = True
            return True, "Switched on"
        return False, "Invalid lights command"


class FakeTTS:
    def __init__(self):
        self.calls = []
        self.fail_first = False

    def is_ready(self):
        return True

    def list_voices(self):
        return [{"id": "bm_george", "name": "George", "accent": "British", "gender": "male"}]

    async def synthesize(self, text, voice=None, speed=1.0):
        self.calls.append((text, voice, speed))
        if self.fail_first and len(self.calls) == 1:
            raise RuntimeError("TTS unavailable")
        return b"RIFF"


class FakeSTT:
    def is_ready(self):
        return True

    async def transcribe(self, audio_bytes, content_type):
        return f"{content_type}: {audio_bytes.decode()}"


class FakeFacts:
    def __init__(self):
        self._facts = ["The owner likes British voices."]

    def facts(self):
        return self._facts.copy()

    def for_prompt(self):
        return "\n".join(self._facts)

    def add(self, fact):
        self._facts.append(fact)

    def remove_exact(self, fact):
        if fact in self._facts:
            self._facts.remove(fact)


class FakeLog:
    def __init__(self):
        self.turns = []

    def add(self, session_id, user_text, assistant_text, tools, mode):
        turn_id = len(self.turns) + 1
        self.turns.append(dict(id=turn_id, session_id=session_id, at="now",
                               user_text=user_text, assistant_text=assistant_text, tools=tools, mode=mode))
        return turn_id

    def search(self, query, limit):
        return [row for row in self.turns if query in row["user_text"]][:limit]

    def recent(self, limit):
        return list(reversed(self.turns))[:limit]

    def count(self):
        return len(self.turns)

    def delete(self, turn_id):
        self.turns[:] = [row for row in self.turns if row["id"] != turn_id]

    def delete_all(self):
        count = len(self.turns)
        self.turns.clear()
        return count


class FakeLights:
    address = "23:01:02:7D:64:1E"

    def __init__(self):
        self.on = False

    def snapshot(self):
        return {"state": {"on": self.on}, "scenes": {}, "modes": ["solid"], "colours": []}


class FakeFOL:
    def summary(self):
        return {"available": True, "last_sync_at": "now", "courses": [{}],
                "upcoming": [], "announcements": [], "grades_summary": []}

    def course_detail(self, course_id):
        return {"course": {"id": course_id}, "modules": [], "assignments": [],
                "quizzes": [], "grades": [], "announcements": []}

    async def fetch_topic_content(self, course_id, topic_id):
        return {"title": topic_id, "kind": "text", "text": course_id, "url": ""}


async def collect(stream):
    return [event async for event in stream]


class SyncCoreTests(unittest.TestCase):
    def test_environment_defaults_and_overrides(self):
        with patch.dict(os.environ, {"GXBRAIN_DATA_DIR": "/tmp/gxbrain",
                                     "GXBRAIN_PORT": "10000", "GXBRAIN_STT_MODEL": "tiny.en"}, clear=True):
            config = Config.from_env()
        self.assertEqual(config.data_dir, Path("/tmp/gxbrain"))
        self.assertEqual(config.kokoro_dir, Path("/tmp/gxbrain/models/kokoro"))
        self.assertEqual((config.host, config.port, config.stt_model), ("127.0.0.1", 10000, "tiny.en"))

    def test_token_and_settings_persist(self):
        with TemporaryDirectory() as root:
            path = Path(root)
            auth = Auth(path)
            self.assertRegex(auth.token, r"^[0-9a-f]{64}$")
            self.assertEqual(stat.S_IMODE((path / "auth-token.txt").stat().st_mode), 0o600)
            self.assertTrue(Auth(path).verify(auth.token))
            self.assertFalse(auth.verify("é"))
            settings = SettingsStore(path)
            self.assertTrue(settings.get()["auto_speak"])
            settings.update({"auto_speak": False, "kokoro_speed": 1.25})
            self.assertFalse(SettingsStore(path).get()["auto_speak"])
            with self.assertRaises(ValueError):
                settings.update({"auto_speak": True, "kokoro_speed": float("nan")})
            self.assertFalse(settings.get()["auto_speak"])

    def test_splitter_across_token_boundaries(self):
        splitter = ToolSplitter()
        self.assertEqual(splitter.feed("Say <to"), "Say ")
        self.assertEqual(splitter.feed('ol>{"name":"x","arguments":{}}</too'), "")
        self.assertEqual(splitter.feed("l> hello <"), " hello ")
        self.assertEqual(splitter.flush(), "<")
        self.assertEqual(parse_call(splitter.calls[0]), ("x", "{}"))
        self.assertIsNone(parse_call("bad JSON"))

    def test_speech_cleanup_and_sentence_flush(self):
        self.assertEqual(clean_for_speech("## **Read** [the page](https://x.test) at https://x.test!"),
                         "Read the page at!")
        splitter = SentenceSplitter()
        self.assertEqual(splitter.feed("Hi. This is long enough to speak now."), [])
        self.assertEqual(splitter.feed(" Another sentence"), ["Hi. This is long enough to speak now."])
        self.assertEqual(splitter.flush(), "Another sentence")


class AsyncCoreTests(unittest.IsolatedAsyncioTestCase):
    async def test_mac_bridge_parses_partial_and_result_events(self):
        async def reply(request):
            self.assertEqual(request.headers["Authorization"], "Bearer bridge-secret")
            payload = await request.json()
            self.assertIn("Owner: test", payload["prompt"])
            self.assertIn("Persona", payload["system"])
            blocks = [
                {"type": "stream_event", "event": {"type": "content_block_delta",
                 "delta": {"type": "text_delta", "text": part}}}
                for part in ["Hi <to", 'ol>{"name":"lights","arguments":{}}</tool>']
            ]
            blocks.append({"type": "result", "subtype": "success", "result": "Hi"})
            return web.Response(text="\n".join(map(json.dumps, blocks)))

        app = web.Application()
        app.router.add_post("/claude", reply)
        async with TestServer(app) as bridge:
            with TemporaryDirectory() as root:
                token_file = Path(root) / "bridge.token"
                token_file.write_text("bridge-secret")
                claude = ClaudeHaikuClient(str(bridge.make_url("/")), token_file)
                events = await collect(claude.stream([{"role": "system", "content": "Persona"},
                                                     {"role": "user", "content": "test"}], []))
        deltas = [event["choices"][0]["delta"] for event in events]
        self.assertEqual("".join(delta.get("content", "") for delta in deltas), "Hi ")
        self.assertEqual(deltas[-2]["tool_calls"][0]["function"]["name"], "lights")

    async def test_local_cli_fallback_without_a_live_bridge(self):
        async def no_mac(*args, **kwargs):
            from gxbrain.claude_client import BridgeUnavailable
            raise BridgeUnavailable("Bridge offline")
            yield  # Make this a stream that fails before its first item.

        with TemporaryDirectory() as root:
            binary = Path(root) / "claude"
            binary.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                "if sys.argv[1:3] == ['auth', 'status']:\n"
                "    print(json.dumps({'loggedIn': True}))\n"
                "else:\n"
                "    assert sys.argv[sys.argv.index('--tools') + 1] == ''\n"
                "    assert 'Owner: ping' in sys.stdin.read()\n"
                "    print(json.dumps({'type': 'result', 'subtype': 'success', 'result': 'pong'}))\n"
            )
            binary.chmod(0o700)
            claude = ClaudeHaikuClient("http://127.0.0.1:0", Path(root) / "absent")
            with patch("gxbrain.claude_client.shutil.which", return_value=str(binary)), \
                    patch.object(claude, "_bridge_lines", no_mac):
                status = await claude.status()
                result = await collect(claude.stream([{"role": "user", "content": "ping"}], []))
        self.assertEqual((status["source"], status["signed_in"]), ("local_cli", True))
        self.assertEqual(result[-2]["choices"][0]["delta"]["content"], "pong")

    async def test_tool_round_limit_allows_a_final_answer(self):
        class PersistentClaude:
            def __init__(self):
                self.with_tools = []

            async def stream(self, messages, tools):
                self.with_tools.append(bool(tools))
                if tools:
                    yield chunk(tool_calls=[{"id": f"call-{len(self.with_tools)}",
                                            "function": {"name": "lights", "arguments": '{"action":"on"}'}}])
                else:
                    yield chunk(content="Five actions completed.")

        with TemporaryDirectory() as root:
            claude = PersistentClaude()
            agent = Agent(claude, FakeRegistry(), FakeFacts(), FakeLog(), FakeTTS(), SettingsStore(Path(root)))
            events = await collect(agent.stream("Run the action", speak=False))
        self.assertEqual(claude.with_tools, [True] * 5 + [False])
        self.assertEqual(events[-1]["data"]["text"], "Five actions completed.")
        self.assertEqual(len(events[-1]["data"]["tools"]), 5)

    async def test_text_arrives_while_synthesis_is_waiting(self):
        synthesizing = asyncio.Event()
        finish_audio = asyncio.Event()

        class DelayedClaude:
            async def stream(self, messages, tools):
                yield chunk(content="This sentence is already long enough. ")
                await synthesizing.wait()
                yield chunk(content="More text")

        class DelayedTTS(FakeTTS):
            async def synthesize(self, text, voice=None, speed=1.0):
                synthesizing.set()
                await finish_audio.wait()
                return await super().synthesize(text, voice, speed)

        with TemporaryDirectory() as root:
            agent = Agent(DelayedClaude(), FakeRegistry(), FakeFacts(), FakeLog(), DelayedTTS(),
                          SettingsStore(Path(root)))
            stream = agent.stream("test", speak=True)
            try:
                async with asyncio.timeout(2):
                    self.assertEqual((await anext(stream))["event"], "session")
                    self.assertEqual((await anext(stream))["event"], "delta")
                    event = await anext(stream)
                    self.assertEqual(event, {"event": "delta", "data": {"text": "More text"}})
                    finish_audio.set()
                    self.assertEqual((await anext(stream))["event"], "audio_chunk")
            finally:
                await stream.aclose()

    async def test_agent_tool_round_memory_and_failed_tts(self):
        with TemporaryDirectory() as root:
            claude, tts, history = FakeClaude(), FakeTTS(), FakeLog()
            tts.fail_first = True
            settings = SettingsStore(Path(root))
            settings.update({"persona": "A custom persona."})
            agent = Agent(claude, FakeRegistry(), FakeFacts(), history, tts, settings)
            with self.assertLogs("gxbrain.agent", level="WARNING"):
                events = await collect(agent.stream("Turn on the light", speak=True, voice_mode=True))
            session = events[0]["data"]["session_id"]
            self.assertEqual([x["event"] for x in events],
                             ["session", "tool_start", "tool_result", "delta", "delta", "audio_chunk", "done"])
            self.assertEqual(events[-2]["data"], {"seq": 0, "text": "Enjoy!", "mime": "audio/wav", "audio_b64": "UklGRg=="})
            self.assertEqual(events[-1]["data"]["text"], "**The light is on and ready to use.** Enjoy!")
            self.assertEqual(history.turns[0]["mode"], "voice")
            self.assertIn("A custom persona.", claude.requests[0][0][0]["content"])
            self.assertIn("The owner likes British voices.", claude.requests[0][0][0]["content"])
            self.assertEqual(claude.requests[1][0][-1]["role"], "tool")
            await collect(agent.stream("What did you do?", session_id=session, speak=False))
            self.assertEqual(claude.requests[-1][0][1]["content"], "Turn on the light")


class RouteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        static = root / "dist"
        (static / "assets").mkdir(parents=True)
        (static / "index.html").write_text("<h1>GXBrain</h1>")
        (static / "icons").mkdir()
        (static / "icons" / "alias.html").symlink_to("../index.html")
        (static / "manifest.webmanifest").write_text("{}")
        (static / "assets" / "bundle.js").write_text("void 0;")
        config = Config(data_dir=root / "data", static_dir=static)
        self.auth = Auth(config.data_dir)
        self.bearer = {"Authorization": f"Bearer {self.auth.token}"}

        async def reachable():
            return True

        lights = FakeLights()
        app = create_app(config, auth=self.auth, claude=FakeClaude(), tts=FakeTTS(),
                         stt=FakeSTT(), registry=FakeRegistry(lights), facts=FakeFacts(),
                         history=FakeLog(), lights=lights, fol=FakeFOL(),
                         search=SimpleNamespace(is_searxng_reachable=reachable))
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def test_public_version_static_and_pair_cookie(self):
        response = await self.client.get("/")
        self.assertEqual(response.status, 401)
        html = await response.text()
        for expected in ('content="black"', 'content="#111315"', "16px", "searchParams.get('token')",
                         "/icons/apple-touch-icon.png", "/manifest.webmanifest"):
            self.assertIn(expected, html)
        self.assertEqual(await (await self.client.get("/api/settings")).json(),
                         {"error": "Authentication required"})
        version = await (await self.client.get("/version.json")).json()
        health = await (await self.client.get("/api/health")).json()
        self.assertEqual(health, {**version, "ok": True, "service": "gxbrain"})
        self.assertEqual((await self.client.get("/manifest.webmanifest")).status, 200)
        self.assertEqual((await self.client.get("/icons/alias.html")).status, 404)
        pairing = await self.client.get("/auth", params={"token": self.auth.token},
                                        headers={"X-Forwarded-Proto": "https"}, allow_redirects=False)
        self.assertEqual(pairing.status, 302)
        cookie = pairing.cookies["gxbrain_token"]
        self.assertEqual([cookie[key] for key in ("path", "max-age", "samesite")],
                         ["/", "31536000", "Lax"])
        self.assertTrue(cookie["secure"] and cookie["httponly"])
        self.assertEqual((await self.client.get("/", headers=self.bearer)).headers["Cache-Control"], "no-cache")
        self.assertIn("immutable", (await self.client.get("/assets/bundle.js", headers=self.bearer)).headers["Cache-Control"])

    async def test_csrf_with_cookie_bearer_and_loopback_proxy(self):
        headers = {"Cookie": f"gxbrain_token={self.auth.token}", "Origin": "https://outside.example"}
        response = await self.client.patch("/api/settings", json={"auto_speak": False}, headers=headers)
        self.assertEqual(response.status, 403)
        cross_site = {"Cookie": headers["Cookie"], "Sec-Fetch-Site": "cross-site"}
        response = await self.client.patch("/api/settings", json={"auto_speak": False}, headers=cross_site)
        self.assertEqual(response.status, 403)
        response = await self.client.patch("/api/settings", json={"auto_speak": False},
                                           headers={**headers, **self.bearer})
        self.assertFalse((await response.json())["auto_speak"])
        response = await self.client.patch("/api/settings", json={"auto_speak": True},
                                           headers={**headers, "Origin": str(self.client.make_url("/").origin())})
        self.assertTrue((await response.json())["auto_speak"])
        response = await self.client.post("/api/auth/logout", headers={**headers,
                                          "X-Forwarded-Host": "outside.example", "X-Forwarded-Proto": "https"})
        self.assertEqual(await response.json(), {"ok": True})
        self.assertEqual(response.cookies["gxbrain_token"]["max-age"], "0")

    async def test_chat_stream_then_history(self):
        response = await self.client.post("/api/chat", json={"message": "Turn on the light", "speak": True},
                                          headers=self.bearer)
        self.assertEqual(response.content_type, "text/event-stream")
        events = [part.splitlines() for part in (await response.text()).strip().split("\n\n")]
        self.assertEqual(events[0][0], "event: session")
        self.assertEqual(events[1][0], "event: tool_start")
        self.assertEqual(events[2][0], "event: tool_result")
        self.assertTrue(any(lines[0] == "event: audio_chunk" for lines in events))
        self.assertEqual(events[-1][0], "event: done")
        self.assertEqual(json.loads(events[-1][1].removeprefix("data: "))["turn_id"], 1)
        recent = await self.client.get("/api/history", headers=self.bearer)
        self.assertEqual((await recent.json())["turns"][0]["id"], 1)
        response = await self.client.get("/api/history?q=light&limit=2", headers=self.bearer)
        self.assertEqual(len((await response.json())["turns"]), 1)
        self.assertEqual(await (await self.client.delete("/api/history/1", headers=self.bearer)).json(),
                         {"ok": True})
        self.assertEqual(await (await self.client.delete("/api/history", headers=self.bearer)).json(),
                         {"ok": True, "deleted": 0})

    async def test_voice_status_and_other_routes(self):
        status = await (await self.client.get("/api/status", headers=self.bearer)).json()
        self.assertEqual(status["claude"]["source"], "mac_bridge")
        self.assertEqual(status["fol"]["courses_count"], 1)
        self.assertEqual(status["knowledge"], {"facts_count": 1, "turns_count": 0})
        self.assertTrue(status["searxng"]["reachable"])
        self.assertEqual((await (await self.client.get("/api/voices", headers=self.bearer)).json())["current"], "am_michael:55,bm_george:30,bm_lewis:15")
        response = await self.client.post("/api/tts", json={"text": "hi"}, headers=self.bearer)
        self.assertEqual(response.content_type, "audio/wav")
        self.assertEqual(await response.read(), b"RIFF")
        response = await self.client.post("/api/transcribe", data=b"test",
                                          headers={**self.bearer, "Content-Type": "audio/webm"})
        self.assertEqual((await response.json())["text"], "audio/webm: test")
        from aiohttp import FormData
        form = FormData()
        form.add_field("audio", b"test", filename="test.wav", content_type="audio/wav")
        response = await self.client.post("/api/transcribe", data=form, headers=self.bearer)
        self.assertEqual((await response.json())["text"], "audio/wav: test")
        self.assertFalse((await (await self.client.get("/api/lights", headers=self.bearer)).json())["state"]["on"])
        response = await self.client.post("/api/lights", json={"action": "on"}, headers=self.bearer)
        self.assertTrue((await response.json())["state"]["on"])
        response = await self.client.get("/api/fol/summary", headers=self.bearer)
        self.assertTrue((await response.json())["available"])
        response = await self.client.get("/api/fol/course/123", headers=self.bearer)
        self.assertEqual((await response.json())["course"]["id"], "123")
        response = await self.client.post("/api/fol/topic-content", json={"course_id": "1", "topic_id": "2"},
                                          headers=self.bearer)
        self.assertEqual((await response.json())["title"], "2")
        response = await self.client.post("/api/knowledge", json={"fact": "test fact"}, headers=self.bearer)
        self.assertIn("test fact", (await response.json())["facts"])
        response = await self.client.delete("/api/knowledge", json={"fact": "test fact"}, headers=self.bearer)
        self.assertNotIn("test fact", (await response.json())["facts"])
        response = await self.client.get("/api/knowledge", headers=self.bearer)
        self.assertEqual(len((await response.json())["facts"]), 1)
