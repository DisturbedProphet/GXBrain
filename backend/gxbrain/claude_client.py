"""Claude Haiku 5.5 streaming directly through Claude Code on the GX10."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import AsyncIterator

import aiohttp

log = logging.getLogger(__name__)

MODEL = "claude-haiku-5-5"
LABEL = "Claude Haiku 5.5"
REPLY_TIMEOUT_S = 60.0
STATUS_TIMEOUT_S = 15.0
CONNECT_TIMEOUT_S = 5.0
OPEN, CLOSE = "<tool>", "</tool>"

TOOL_RULES = """\

# Tools
You can use the tools below. To use one, reply with nothing but one line per call, in \
exactly this form, and no other text:
<tool>{"name": "TOOL_NAME", "arguments": {...}}</tool>
The arguments must match the tool's parameters. The result comes back in the next \
message, then you answer the owner. If no tool is needed, just answer.

"""


class ClaudeError(Exception):
    """Haiku didn't answer: the Mac unreachable, Claude Code missing or signed out, or
    it failed."""


# -- the request, in Claude Code's terms ------------------------------------------------

def _text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(p.get("text", "") for p in content
                       if isinstance(p, dict) and isinstance(p.get("text"), str))
    return ""


def _tool_lines(tools: list) -> str:
    out = []
    for t in tools or []:
        fn = t.get("function") if isinstance(t, dict) else None
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        out.append(json.dumps({"name": fn["name"], "description": fn.get("description", ""),
                               "parameters": fn.get("parameters") or {}}))
    return "\n".join(out)


def system_prompt(req: dict) -> str:
    system = "\n\n".join(_text_of(m.get("content")) for m in req.get("messages") or []
                         if isinstance(m, dict) and m.get("role") in ("system", "developer"))
    tools = _tool_lines(req.get("tools") or [])
    return system + (TOOL_RULES + tools if tools else "")


def transcript(req: dict) -> str:
    """The conversation so far, as one prompt: Claude Code takes a single message."""
    lines = []
    for m in req.get("messages") or []:
        if not isinstance(m, dict):
            continue
        role, text = m.get("role"), _text_of(m.get("content")).strip()
        if role == "user":
            lines.append(f"Owner: {text}")
        elif role == "assistant":
            if text:
                lines.append(f"GXBrain: {text}")
            for call in m.get("tool_calls") or []:
                fn = call.get("function") or {}
                lines.append(f"GXBrain used a tool: {OPEN}{json.dumps({'name': fn.get('name'), 'arguments': _args(fn.get('arguments'))})}{CLOSE}")
        elif role == "tool":
            lines.append(f"Tool result: {text}")
    return ("This is the conversation so far. Write GXBrain's next reply only, without a "
            "\"GXBrain:\" label.\n\n" + "\n\n".join(lines))


def _args(raw) -> object:
    if isinstance(raw, str):
        try:
            return json.loads(raw)
        except ValueError:
            return raw
    return raw if raw is not None else {}


# -- the reply, in the OpenAI format ---------------------------------------------------

@dataclass
class ToolSplitter:
    """Streamed text with <tool>...</tool> lines taken out. Holds back only an end that
    could still turn into "<tool>"."""
    _buf: str = ""
    _in_tool: bool = False
    calls: list[str] = field(default_factory=list)

    def feed(self, text: str) -> str:
        self._buf += text
        out = []
        while True:
            if self._in_tool:
                end = self._buf.find(CLOSE)
                if end < 0:
                    return "".join(out)
                self.calls.append(self._buf[:end])
                self._buf, self._in_tool = self._buf[end + len(CLOSE):], False
                continue
            i = self._buf.find(OPEN)
            if i < 0:
                held = next((self._buf[-n:] for n in range(min(len(self._buf), len(OPEN) - 1), 0, -1)
                             if OPEN.startswith(self._buf[-n:])), "")
                out.append(self._buf[:len(self._buf) - len(held)])
                self._buf = held
                return "".join(out)
            out.append(self._buf[:i])
            self._buf, self._in_tool = self._buf[i + len(OPEN):], True

    def flush(self) -> str:
        if self._in_tool:   # a call that never closed: try it anyway
            self.calls.append(self._buf)
            self._buf, self._in_tool = "", False
            return ""
        rest, self._buf = self._buf, ""
        return rest


def parse_call(raw: str) -> tuple[str, str] | None:
    try:
        data = json.loads(raw.strip())
    except ValueError:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("name"), str):
        return None
    args = data.get("arguments", {})
    return data["name"], args if isinstance(args, str) else json.dumps(args)


def _chunk(cid: str, delta: dict, finish: str | None = None) -> dict:
    return {"id": cid, "object": "chat.completion.chunk", "model": MODEL,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


class BridgeUnavailable(ClaudeError):
    """No response was received from the Mac bridge."""


class ClaudeHaikuClient:
    def __init__(self, mac_url: str = "",
                 token_file: Path = Path("~/.local/share/gxbrain/claude-oauth.token"),
                 *, claude_bin: str = "", token_provider: Callable[[], str | None] | None = None):
        self._url = (mac_url or "").strip().rstrip("/")
        self._token_file = Path(token_file).expanduser()
        self._claude_bin = (claude_bin or "").strip()
        self._token_provider = token_provider

    def _find_binary(self) -> str | None:
        if self._claude_bin:
            return self._claude_bin if Path(self._claude_bin).is_file() else shutil.which(self._claude_bin)
        found = shutil.which("claude")
        if found:
            return found
        for candidate in (Path("~/.local/bin/claude").expanduser(), Path("~/.claude/local/claude").expanduser()):
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        return None

    def _cli_env(self) -> dict[str, str]:
        env = os.environ.copy()
        token = self._provided_token()
        if not token and not env.get("CLAUDE_CODE_OAUTH_TOKEN") and not self._url:
            token = "".join(self._file_token().split())
        if token:
            env["CLAUDE_CODE_OAUTH_TOKEN"] = token
        return env

    def _provided_token(self) -> str:
        return (self._token_provider() or "").strip() if self._token_provider else ""

    def _file_token(self) -> str:
        try:
            return self._token_file.read_text(encoding="utf-8").strip()
        except (OSError, ValueError):
            return ""

    def _headers(self) -> dict:
        token = self._provided_token() or self._file_token() or os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "")
        return {"Authorization": f"Bearer {token}"} if token else {}

    @staticmethod
    def _refusal(status: int, text: str) -> str:
        if status == 401:
            return "The Claude bridge rejected the request key."
        if status == 404:
            return "The Claude bridge endpoint was not found."
        return text.strip() or f"The Claude bridge answered {status}."

    async def status(self) -> dict:
        if self._url:
            absent = {"reachable": False, "installed": False, "signed_in": False,
                      "model": MODEL, "source": "bridge"}
            try:
                timeout = aiohttp.ClientTimeout(total=STATUS_TIMEOUT_S, connect=CONNECT_TIMEOUT_S)
                async with aiohttp.ClientSession(timeout=timeout) as http:
                    async with http.get(self._url + "/claude/status", headers=self._headers(),
                                        allow_redirects=False) as response:
                        reachable = {**absent, "reachable": True}
                        if response.status == 503:
                            return reachable
                        if response.status != 200:
                            return {**reachable, "problem": self._refusal(response.status, await response.text())}
                        try:
                            data = await response.json(content_type=None)
                            if isinstance(data, dict):
                                return {**reachable, "installed": bool(data.get("installed")),
                                        "signed_in": bool(data.get("signed_in"))}
                        except ValueError:
                            pass
                        return {**reachable, "problem": "The Claude bridge returned invalid status data."}
            except (aiohttp.ClientError, TimeoutError, ValueError) as exc:
                log.info("Configured Claude bridge did not answer: %s", exc)

        binary = self._find_binary()
        if not binary:
            return {"reachable": False, "installed": False, "signed_in": False,
                    "model": MODEL, "source": "gx10_cli",
                    "problem": "Claude Code is not installed on the GX10."}
        local = {"reachable": True, "installed": True, "signed_in": False,
                 "model": MODEL, "source": "gx10_cli"}
        env = self._cli_env()
        try:
            with TemporaryDirectory(prefix="gxbrain-claude-") as workdir:
                process = await asyncio.create_subprocess_exec(
                    binary, "auth", "status", cwd=workdir, env=env,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    output, _ = await asyncio.wait_for(process.communicate(), STATUS_TIMEOUT_S)
                finally:
                    await _stop_process(process)
            data = json.loads(output)
            signed_in = isinstance(data, dict) and bool(data.get("loggedIn"))
            if not signed_in and env.get("CLAUDE_CODE_OAUTH_TOKEN"):
                signed_in = True
            result = {**local, "signed_in": signed_in}
            if not signed_in:
                result["reachable"] = False
                result["problem"] = "Sign in to Claude Code on the GX10 (run: claude auth login)."
            return result
        except (OSError, ValueError, TimeoutError) as exc:
            log.info("Could not check GX10 Claude Code sign-in: %s", exc)
            if env.get("CLAUDE_CODE_OAUTH_TOKEN"):
                return {**local, "signed_in": True}
            return {**local, "reachable": False, "problem": "Could not verify Claude Code sign-in on GX10."}

    async def _bridge_lines(self, payload: dict) -> AsyncIterator[bytes]:
        responded = False
        try:
            timeout = aiohttp.ClientTimeout(total=None, connect=CONNECT_TIMEOUT_S)
            async with aiohttp.ClientSession(timeout=timeout) as http:
                response = await asyncio.wait_for(
                    http.post(self._url + "/claude", json=payload, headers=self._headers(),
                              allow_redirects=False), CONNECT_TIMEOUT_S,
                )
                async with response:
                    responded = True
                    if response.status != 200:
                        raise ClaudeError(self._refusal(response.status, await response.text()))
                    async for line in response.content:
                        yield line
        except (aiohttp.ClientConnectionError, aiohttp.ClientPayloadError, TimeoutError) as exc:
            if not responded:
                raise BridgeUnavailable(f"Configured Claude bridge isn't reachable: {exc}") from None
            raise ClaudeError("The connection to the Claude bridge ended during the reply.") from exc

    async def _local_lines(self, binary: str, payload: dict) -> AsyncIterator[bytes]:
        # Pass system instructions + facts via stdin (never argv) so decrypted E2EE facts
        # never appear in /proc/<pid>/cmdline or hit Linux's 128 KiB single-arg limit.
        combined_stdin = (
            f"<system_instructions>\n{payload['system']}\n</system_instructions>\n\n"
            f"{payload['prompt']}"
        )
        with TemporaryDirectory(prefix="gxbrain-claude-") as workdir:
            try:
                process = await asyncio.create_subprocess_exec(
                    binary, "-p", "--model", MODEL, "--effort", "low",
                    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
                    "--tools", "", "--strict-mcp-config", "--setting-sources", "",
                    "--no-session-persistence",
                    "--system-prompt", "Follow the <system_instructions> block in the input carefully.",
                    cwd=workdir, env=self._cli_env(),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE, limit=1024 * 1024,
                )
            except OSError as exc:
                raise ClaudeError(f"Could not start Claude Code on GX10: {exc}") from exc
            try:
                try:
                    process.stdin.write(combined_stdin.encode("utf-8"))
                    await process.stdin.drain()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    process.stdin.close()
                async for line in process.stdout:
                    yield line
                rc = await process.wait()
                if rc:
                    err = ""
                    if process.stderr:
                        raw_err = await process.stderr.read()
                        err = raw_err.decode("utf-8", errors="replace").strip()[:240]
                    raise ClaudeError(f"Claude Code on GX10 failed: {err}" if err else "Claude Code on GX10 exited with an error.")
            finally:
                await _stop_process(process)

    async def _lines(self, req: dict) -> AsyncIterator[bytes]:
        payload = {"system": system_prompt(req), "prompt": transcript(req)}
        if self._url:
            lines = self._bridge_lines(payload)
            try:
                async for line in lines:
                    yield line
                return
            except BridgeUnavailable:
                binary = self._find_binary()
                if not binary:
                    raise
                log.info("Configured Claude bridge unavailable; using local Claude Code")
            finally:
                await lines.aclose()
        else:
            binary = self._find_binary()
            if not binary:
                raise ClaudeError("Claude Code is not installed on the GX10.")

        lines = self._local_lines(binary, payload)
        try:
            async for line in lines:
                yield line
        finally:
            await lines.aclose()

    async def stream(self, messages: list[dict], tools: list[dict]) -> AsyncIterator[dict]:
        """OpenAI chat chunks for this request. Raises ClaudeError before the first
        chunk when Haiku can't answer."""
        cid = f"haiku-{time.time_ns()}"
        lines = self._lines({"messages": messages, "tools": tools})
        split, started, streamed = ToolSplitter(), False, False
        deadline = time.monotonic() + REPLY_TIMEOUT_S
        try:
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise ClaudeError("Claude Code took too long to answer.")
                try:
                    line = await asyncio.wait_for(lines.__anext__(), left)
                except StopAsyncIteration:
                    break
                except TimeoutError:
                    raise ClaudeError("Claude Code took too long to answer.") from None
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                kind = event.get("type")
                if kind == "stream_event":
                    ev = event.get("event") or {}
                    delta = ev.get("delta") or {}
                    if ev.get("type") == "content_block_delta" and delta.get("type") == "text_delta":
                        text = split.feed(delta.get("text") or "")
                        streamed = True
                        if not started:
                            started = True
                            yield _chunk(cid, {"role": "assistant", "content": ""})
                        if text:
                            yield _chunk(cid, {"content": text})
                elif kind == "result":
                    if event.get("is_error") or event.get("subtype") != "success":
                        why = str(event.get("result") or event.get("subtype") or "it failed")
                        if not started:
                            raise ClaudeError(f"Claude Code: {why}")
                        log.warning("Claude Code failed mid-reply")
                        break
                    if not streamed:   # no partial messages: the whole reply at once
                        text = split.feed(str(event.get("result") or ""))
                        if not started:
                            started = True
                            yield _chunk(cid, {"role": "assistant", "content": ""})
                        if text:
                            yield _chunk(cid, {"content": text})
            if not started:
                raise ClaudeError("Claude Code gave no answer.")
            rest = split.flush()
            if rest:
                yield _chunk(cid, {"content": rest})
            calls = [c for c in map(parse_call, split.calls) if c]
            for i, (name, args) in enumerate(calls):
                yield _chunk(cid, {"tool_calls": [{"index": i, "id": f"{cid}-{i}",
                                                    "type": "function",
                                                    "function": {"name": name, "arguments": args}}]})
            yield _chunk(cid, {}, "tool_calls" if calls else "stop")
        finally:
            await lines.aclose()   # hangs up: the Mac app stops Claude Code

async def _stop_process(process: asyncio.subprocess.Process) -> None:
    if process.returncode is None:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.communicate()
