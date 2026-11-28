import asyncio
import json
import ssl
import stat
from base64 import urlsafe_b64encode
from datetime import datetime

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from gxbrain.config import Config
from gxbrain.server import create_app
from gxbrain.tools.fol import FolClient


def b64(raw):
    return urlsafe_b64encode(raw).decode().rstrip("=")


META = dict(salt=b64(b"s" * 16), iterations=600_000,
            canary_iv=b64(b"i" * 12), canary_ct=b64(b"c" * 34))
ITEM = dict(iv=b64(b"i" * 12), ciphertext=b64(b"c" * 24))


def test_vault_stores_only_opaque_records_and_resets_atomically(tmp_path):
    from gxbrain.vault import OpaqueVaultStore

    path = tmp_path / "vault.db"
    vault = OpaqueVaultStore(path)
    assert vault.get_meta() == {"initialized": False}
    assert vault.set_meta(**META)["version"] == 1
    item = vault.put_item("history", "turn-1", **ITEM)
    assert OpaqueVaultStore(path).list_items("history") == [
        {"id": "turn-1", **ITEM, "updated_at": item["updated_at"]},
    ]
    assert vault.count_items("history") == 1
    with pytest.raises(ValueError):
        vault.set_meta(**META)
    with pytest.raises(ValueError):
        vault.put_item("history", "../secret", **ITEM)
    with pytest.raises(ValueError):
        vault.list_items("credentials")
    with pytest.raises(ValueError):
        vault.put_item("history", "oversized", ITEM["iv"], b64(bytes(512 * 1024 + 1)))
    vault.put_item("facts", "all", **ITEM)
    assert vault.clear_namespace("facts") == 1
    vault.delete_item("facts", "absent")
    assert vault.count_items("history") == 1
    vault.set_meta(**META, reset=True)
    assert vault.is_initialized()
    assert vault.count_items("history") == 0


def test_sealed_credentials_survive_restart_without_persisting_values(tmp_path, monkeypatch):
    from gxbrain.secrets_vault import SealedSecretsStore

    path = tmp_path / "secrets.enc"
    store = SealedSecretsStore(path)
    secrets = {"claude_oauth_token": "sample-secret-oauth", "fol_token": "sample-secret-fol"}
    assert store.status() == {"sealed": False, "unlocked": False, "keys": []}
    store.seal("passphrase", secrets)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert all(value.encode() not in path.read_bytes() for value in secrets.values())
    assert store.get("fol_token") == secrets["fol_token"]
    restarted = SealedSecretsStore(path)
    assert restarted.status() == {"sealed": True, "unlocked": False, "keys": sorted(secrets)}
    with pytest.raises(ValueError):
        restarted.unlock("wrong")
    assert restarted.get("fol_token") is None
    restarted.unlock("passphrase")
    assert restarted.get("claude_oauth_token") == secrets["claude_oauth_token"]
    monkeypatch.setenv("GXBRAIN_SECRETS_PASSPHRASE", "passphrase")
    assert SealedSecretsStore(path).get("fol_token") == secrets["fol_token"]


@pytest.mark.parametrize("value,expected", [("TRUE", True), ("1", True), ("yes", True),
                                            ("0", False), ("false", False), ("no", False), ("", False)])
def test_e2ee_env_boolean(monkeypatch, value, expected):
    monkeypatch.setenv("GXBRAIN_E2EE_REQUIRED", value)
    monkeypatch.setenv("GXBRAIN_FOL_TOKEN_FILE", "/tmp/companion-token")
    config = Config.from_env()
    assert config.e2ee_required is expected
    assert str(config.fol_token_file) == "/tmp/companion-token"


def test_claude_credentials_prefer_sealed_token(tmp_path, monkeypatch):
    from gxbrain.claude_client import ClaudeHaikuClient

    path = tmp_path / "token"
    path.write_text("file-token")
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "env-token")
    token = "sealed-token"
    client = ClaudeHaikuClient(token_file=path, token_provider=lambda: token)
    assert client._cli_env()["CLAUDE_CODE_OAUTH_TOKEN"] == token
    assert client._headers()["Authorization"] == f"Bearer {token}"
    token = None
    assert client._headers()["Authorization"] == "Bearer file-token"


def test_light_builder_applies_wire_scene_and_resets_running_effect():
    from gxbrain.tools.lights import build_light_action
    from gxbrain.tools.registry import ToolError

    now = datetime(2026, 11, 29, 12, 34, 56)
    scenes = {"study": {"rgb": [10, 20, 30], "brightness": 50, "mode": "solid"}}
    _, state, frames, saved = build_light_action({"action": "scene", "scene": "study"},
                                                 {"on": True, "mode": "pulse"}, scenes, lambda: now)
    assert state.snapshot() == {"on": True, "rgb": [10, 20, 30], "hex": "#0a141e", "brightness": 50,
                                "mode": "solid", "active_scene": "study"}
    assert frames == ["fa0100ef", "a0001a0b1d0c223800000a", "5f0100f5",
                      "5bf000b5", "5a0a0f0305a5", "5a00010a141e003200a5"]
    assert saved is None
    with pytest.raises(ToolError, match="Brightness"):
        build_light_action({"action": "brightness", "brightness": 101}, state, {})


class ScriptedClaude:
    def __init__(self):
        self.requests = []

    async def stream(self, messages, tools):
        self.requests.append(list(messages))
        if messages[-1]["role"] == "user" and messages[-1]["content"] == "first private turn":
            calls = [
                ("lights", {"action": "colour", "colour": "#bae6fd", "brightness": 60}),
                ("lights", {"action": "save_scene", "scene": "new ice"}),
                ("remember_fact", {"fact": "exam is Tuesday"}),
                ("forget_fact", {"words": "old exam"}),
                ("recall_conversations", {"query": "earlier"}),
            ]
            yield {"choices": [{"delta": {"tool_calls": [
                {"index": i, "id": f"call-{i}", "function": {"name": name, "arguments": json.dumps(args)}}
                for i, (name, args) in enumerate(calls)
            ]}}]}
        else:
            yield {"choices": [{"delta": {"content": "private answer"}}]}


def events_from(wire):
    return [(kind.removeprefix("event: "), json.loads(data.removeprefix("data: ")))
            for kind, data in (block.splitlines() for block in wire.strip().split("\n\n"))]


@pytest.mark.parametrize("required", [False, True])
def test_private_chat_uses_only_request_context_and_emits_client_actions(tmp_path, required):
    async def run():
        seed = tmp_path / "seed.md"
        seed.write_text("- plaintext seed marker\n")
        data_dir = tmp_path / "data"
        claude = ScriptedClaude()
        config = Config(data_dir=data_dir, e2ee_required=required, lights_mode="client", roombrain_facts=seed)
        app = create_app(config, claude=claude, tts=object(), stt=object())
        async with TestClient(TestServer(app)) as client:
            headers = {"Authorization": f"Bearer {(data_dir / 'auth-token.txt').read_text().strip()}"}
            payload = {"message": "first private turn", "session_id": "shared", "speak": False,
                       "e2ee_mode": not required, "ephemeral_facts": ["client fact marker"],
                       "client_preferences": {"persona": "Private persona."},
                       "recent_turns": [{"user_text": "earlier user", "assistant_text": "earlier reply"}]}
            response = await client.post("/api/chat", json=payload, headers=headers)
            assert response.status == 200
            events = events_from(await response.text())
            actions = [data for event, data in events if event == "client_action"]
            assert len({action["id"] for action in actions}) == 4
            assert actions[0] == {
                "id": "call-0", "target": "lights", "action": "colour",
                "state": {"on": True, "rgb": [186, 230, 253], "hex": "#bae6fd", "brightness": 60,
                          "mode": "solid", "active_scene": None},
                "frames_hex": ["fa0100ef", actions[0]["frames_hex"][1], "5f0100f5",
                               "5bf000b5", "5a0001bae6fd003c00a5"],
                "saved_scene": None,
            }
            assert actions[1]["frames_hex"] == []
            assert actions[1]["saved_scene"] == {
                "name": "new ice", "scene": {"rgb": [186, 230, 253], "hex": "#bae6fd",
                                            "brightness": 60, "mode": "solid"}}
            assert actions[2] == {"id": "call-2", "target": "vault", "op": "add_fact",
                                  "fact": "exam is Tuesday"}
            assert actions[3] == {"id": "call-3", "target": "vault", "op": "forget_fact", "query": "old exam"}
            assert events[-1][0] == "done"
            assert "Private persona." in claude.requests[0][0]["content"]
            assert "client fact marker" in claude.requests[0][0]["content"]
            assert "plaintext seed marker" not in claude.requests[0][0]["content"]
            assert claude.requests[0][1:3] == [{"role": "user", "content": "earlier user"},
                                               {"role": "assistant", "content": "earlier reply"}]
            assert "earlier reply" in claude.requests[1][-1]["content"]
            other = {"message": "next", "session_id": "shared", "speak": False, "e2ee_mode": not required}
            await (await client.post("/api/chat", json=other, headers=headers)).read()
            assert claude.requests[-1][1:] == [{"role": "user", "content": "next"}]
            if required:
                for method in ("POST", "DELETE"):
                    response = await client.request(method, "/api/knowledge", json={"fact": "old"}, headers=headers)
                    assert response.status == 403
                    assert await response.json() == {"error": "Server is in E2EE mode; use /api/vault."}
        assert not (data_dir / "memory.db").exists()
        assert not (data_dir / "knowledge.md").exists()
        assert not (data_dir / "scenes.json").exists()

    asyncio.run(run())


def test_vault_and_secrets_http_contract(tmp_path):
    async def run():
        config = Config(data_dir=tmp_path)
        app = create_app(config, tts=object(), stt=object())
        async with TestClient(TestServer(app)) as client:
            headers = {"Authorization": f"Bearer {(tmp_path / 'auth-token.txt').read_text().strip()}"}
            assert (await client.get("/api/vault/meta")).status == 401
            assert (await client.get("/api/secrets/status")).status == 401
            assert await (await client.get("/api/vault/meta", headers=headers)).json() == {"initialized": False}
            result = await client.put("/api/vault/meta", json=META, headers=headers)
            assert result.status == 200
            assert (await result.json())["initialized"] is True
            assert (await client.put("/api/vault/meta", json=META, headers=headers)).status == 409
            result = await client.put("/api/vault/facts/all", json=ITEM, headers=headers)
            stored = await result.json()
            assert stored == {"ok": True, "id": "all", "updated_at": stored["updated_at"]}
            result = await client.get("/api/vault/facts", headers=headers)
            assert await result.json() == {"namespace": "facts", "items": [
                {"id": "all", "updated_at": stored["updated_at"], **ITEM}]}
            assert await (await client.delete("/api/vault/facts/all", headers=headers)).json() == {"ok": True}
            assert await (await client.delete("/api/vault/facts", headers=headers)).json() == {"ok": True, "deleted": 0}
            result = await client.post("/api/secrets/seal", headers=headers,
                                       json={"passphrase": "test", "secrets": {"fol_token": "example"}})
            assert await result.json() == {"ok": True, "unlocked": True}
            assert await (await client.get("/api/secrets/status", headers=headers)).json() == {
                "sealed": True, "unlocked": True, "keys": ["fol_token"]}
            result = await client.post("/api/secrets/unlock", headers=headers, json={"passphrase": "wrong"})
            assert result.status == 400
            result = await client.post("/api/secrets/unlock", headers=headers, json={"passphrase": "test"})
            assert await result.json() == {"ok": True, "unlocked": True}

    asyncio.run(run())


def test_required_e2ee_allows_local_ble_without_scene_storage(tmp_path, monkeypatch):
    from gxbrain.tools.keepsmile import KeepSmileStrip

    async def run():
        calls = []

        async def send(self, frames):
            calls.append(frames[-1].hex())

        monkeypatch.setattr(KeepSmileStrip, "send", send)
        config = Config(data_dir=tmp_path, e2ee_required=True)
        app = create_app(config, tts=object(), stt=object())
        async with TestClient(TestServer(app)) as client:
            headers = {"Authorization": f"Bearer {(tmp_path / 'auth-token.txt').read_text().strip()}"}
            response = await client.post("/api/lights", json={"action": "on"}, headers=headers)
            assert response.status == 200
            assert (await response.json())["state"]["on"]
            assert calls == ["5a0001ffffff003c00a5"]
            response = await client.post("/api/lights", json={"action": "save_scene", "scene": "local"},
                                         headers=headers)
            assert response.status == 400
        assert not (tmp_path / "scenes.json").exists()
        assert not (tmp_path / "memory.db").exists()

    asyncio.run(run())


def test_required_e2ee_serves_default_settings_and_blocks_plaintext_updates(tmp_path):
    from gxbrain.config import DEFAULT_SETTINGS

    async def run():
        settings_path = tmp_path / "settings.json"
        settings_path.write_text('{"persona":"legacy private persona"}')
        config = Config(data_dir=tmp_path, e2ee_required=True)
        app = create_app(config, tts=object(), stt=object())
        async with TestClient(TestServer(app)) as client:
            headers = {"Authorization": f"Bearer {(tmp_path / 'auth-token.txt').read_text().strip()}"}
            response = await client.get("/api/settings", headers=headers)
            assert await response.json() == DEFAULT_SETTINGS
            response = await client.patch("/api/settings", headers=headers, json={"persona": "new persona"})
            assert response.status == 403
        assert settings_path.read_text() == '{"persona":"legacy private persona"}'

    asyncio.run(run())


def test_private_chat_does_not_log_model_or_tool_errors(tmp_path, caplog):
    from gxbrain.claude_client import ClaudeError
    from gxbrain.tools import Tier, Tool, ToolRegistry

    class FailingClaude:
        async def stream(self, messages, tools):
            if messages[-1]["role"] == "tool":
                raise ClaudeError("private model output")
            yield {"choices": [{"delta": {"tool_calls": [
                {"id": "tool-1", "function": {"name": "failing_tool", "arguments": "{}"}},
            ]}}]}

    async def failing_tool(_):
        raise RuntimeError("private tool output")

    async def run():
        registry = ToolRegistry()
        registry.register(Tool("failing_tool", "Test failure", {}, Tier.READ, failing_tool))
        config = Config(data_dir=tmp_path, e2ee_required=True)
        app = create_app(config, claude=FailingClaude(), registry=registry, tts=object(), stt=object())
        async with TestClient(TestServer(app)) as client:
            headers = {"Authorization": f"Bearer {(tmp_path / 'auth-token.txt').read_text().strip()}"}
            response = await client.post("/api/chat", json={"message": "private prompt", "speak": False},
                                         headers=headers)
            events = events_from(await response.text())
            assert events[-1] == ("error", {"message": "Claude could not complete the turn."})

    asyncio.run(run())
    assert "private prompt" not in caplog.text
    assert "private model output" not in caplog.text
    assert "private tool output" not in caplog.text


def test_remote_fol_uses_https_and_caches_bootstrap(tmp_path):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    from ipaddress import ip_address
    from datetime import timedelta, timezone
    from unittest.mock import patch

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(hours=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip_address("127.0.0.1"))]), False)
            .sign(key, hashes.SHA256()))
    cert_file, key_file = tmp_path / "cert.pem", tmp_path / "key.pem"
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(cert_file, key_file)
    client_tls = ssl.create_default_context(cafile=str(cert_file))

    async def run():
        calls = []

        async def bootstrap(request):
            calls.append("bootstrap")
            assert request.secure and request.headers["Authorization"] == "Bearer from-ram"
            return web.json_response({"snapshot": {"courses": [{"id": "1", "name": "Remote"}],
                                                   "modulesByCourse": {"1": [{"id": "m", "topics": [
                                                       {"id": "2", "title": "Notes"}]}]}}})

        async def topic(request):
            calls.append("topic")
            assert request.secure and request.headers["Authorization"] == "Bearer from-ram"
            assert (await request.json())["id"] == "2"
            return web.json_response({"kind": "text", "text": "Remote notes"})

        app = web.Application()
        app.router.add_get("/api/bootstrap", bootstrap)
        app.router.add_post("/api/topics/content", topic)
        server = TestServer(app, scheme="https")
        await server.start_server(ssl=server_tls)
        try:
            (tmp_path / "fol-snapshot.json").write_text('{"courses":[{"id":"local"}]}')
            client = FolClient(tmp_path, str(server.make_url("/")), fol_token="fallback",
                               token_provider=lambda: "from-ram")
            # Keep real aiohttp traffic and trust only the test server's certificate.
            from aiohttp import ClientSession, TCPConnector

            def session(**kwargs):
                return ClientSession(connector=TCPConnector(ssl=client_tls), **kwargs)

            with patch("gxbrain.tools.fol.aiohttp.ClientSession", side_effect=session):
                await asyncio.gather(client.ensure_fresh(), client.ensure_fresh())
                assert client.summary()["courses"][0]["name"] == "Remote"
                assert client.course_detail("1")["course"]["name"] == "Remote"
                assert (await client.fetch_topic_content("1", "2"))["text"] == "Remote notes"
                assert calls == ["bootstrap", "topic"]
                await client.refresh_remote(force=True)
                assert calls == ["bootstrap", "topic", "bootstrap"]
        finally:
            await server.close()

    asyncio.run(run())
