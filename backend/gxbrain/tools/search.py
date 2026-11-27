"""Search public sources and extract text from public HTTP pages."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import re
import socket
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import quote

import aiohttp
from aiohttp.abc import AbstractResolver
from yarl import URL

from .registry import Tier, Tool, ToolError, object_schema

USER_AGENT = "GXBrain/0.1 (personal voice assistant)"
WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php"
MAX_HITS = 5
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_PAGE_CHARS = 6000
MAX_REDIRECTS = 3
NOT_PUBLIC = "I can only read public HTTP or HTTPS pages."
_SEARCH_ERRORS = (aiohttp.ClientError, TimeoutError, ValueError)


class _TextOnly(HTMLParser):
    SKIP = {"script", "style", "nav", "footer", "noscript", "svg", "form", "template", "head"}
    BLOCK = {"address", "article", "aside", "blockquote", "br", "caption", "dd", "div", "dl",
             "dt", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main",
             "ol", "p", "pre", "section", "table", "tr", "ul"}

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self._hidden: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self._hidden.append(tag)
        elif not self._hidden:
            if tag in self.BLOCK:
                self.parts.append("\n")
            elif tag in {"td", "th"}:
                self.parts.append(" ")

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self._hidden:
            if tag == self._hidden[-1]:
                self._hidden.pop()
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._hidden:
            self.parts.append(re.sub(r"\s+", " ", data))


def html_to_text(page: str) -> str:
    parser = _TextOnly()
    parser.feed(page)
    parser.close()
    lines = (" ".join(line.split()) for line in "".join(parser.parts).split("\n"))
    return "\n".join(line for line in lines if line)


@dataclass(frozen=True)
class SearchHit:
    title: str
    url: str
    snippet: str


def _json_object(data: dict | str) -> dict:
    payload = json.loads(data) if isinstance(data, str) else data
    if not isinstance(payload, dict):
        raise ValueError("Expected a JSON object")
    return payload


def parse_wikipedia(data: dict | str) -> list[SearchHit]:
    pages = (_json_object(data).get("query") or {}).get("pages") or []
    if isinstance(pages, dict):
        pages = list(pages.values())
    pages = sorted((p for p in pages if isinstance(p, dict) and p.get("title")),
                   key=lambda p: p.get("index") or 0)
    return [SearchHit(p["title"],
                      "https://en.wikipedia.org/wiki/" + quote(p["title"].replace(" ", "_")),
                      " ".join((p.get("extract") or "").split()))
            for p in pages[:MAX_HITS]]


def _result_rows(data: dict | str) -> list[dict]:
    return [r for r in (_json_object(data).get("results") or [])
            if isinstance(r, dict) and isinstance(r.get("url"), str) and r["url"]]


def _hit(row: dict) -> SearchHit:
    return SearchHit(html_to_text(row.get("title") or "") or row["url"], row["url"],
                     html_to_text(row.get("content") or ""))


def parse_searxng(data: dict | str) -> list[SearchHit]:
    return [_hit(row) for row in _result_rows(data)[:MAX_HITS]]


def parse_searxng_news(data: dict | str, now: datetime) -> list[SearchHit]:
    recent, undated, seen = [], [], set()
    for row in _result_rows(data):
        hit = _hit(row)
        key = hit.title.casefold()
        if key in seen:
            continue
        try:
            published = datetime.fromisoformat(row.get("publishedDate"))
        except (TypeError, ValueError):
            undated.append(hit)
        else:
            if published.tzinfo is None:
                published = published.replace(tzinfo=timezone.utc)
            if now - published > timedelta(hours=48):
                continue
            recent.append((published, hit))
        seen.add(key)
    recent.sort(key=lambda entry: entry[0], reverse=True)
    return ([hit for _, hit in recent] + undated)[:MAX_HITS]


async def check_public_url(url: str | URL) -> list[dict]:
    """Validate every DNS result and return the addresses approved for connection."""
    try:
        target = URL(url)
        host = target.raw_host
        port = target.port
    except (ValueError, TypeError, UnicodeError) as exc:
        raise ToolError(NOT_PUBLIC) from exc
    if (target.scheme not in {"http", "https"} or not host or not port
            or target.raw_user is not None or target.raw_password is not None or "%" in host):
        raise ToolError(NOT_PUBLIC)
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as exc:
        raise ToolError("I couldn't find that site.") from exc
    if not infos:
        raise ToolError("I couldn't find that site.")

    resolved = []
    for family, _, proto, _, sockaddr in infos:
        address = ipaddress.ip_address(sockaddr[0])
        public_address = getattr(address, "ipv4_mapped", None) or address
        if (not public_address.is_global or public_address.is_multicast or public_address.is_reserved
                or getattr(address, "is_site_local", False) or getattr(address, "scope_id", None)):
            raise ToolError(NOT_PUBLIC)
        resolved.append({
            "hostname": host, "host": str(address), "port": port, "family": family,
            "proto": proto, "flags": socket.AI_NUMERICHOST,
        })
    return resolved


class _PinnedResolver(AbstractResolver):
    def __init__(self, addresses: list[dict]) -> None:
        self._addresses = addresses

    async def resolve(self, host: str, port: int = 0, family: int = socket.AF_UNSPEC) -> list[dict]:
        return [address for address in self._addresses
                if address["hostname"] == host and address["port"] == port
                and family in (socket.AF_UNSPEC, address["family"])]

    async def close(self) -> None:
        pass


class SearchClient:
    def __init__(self, searxng_url: str = "http://127.0.0.1:8888",
                 http_session: aiohttp.ClientSession | None = None):
        self._search_url = searxng_url.rstrip("/") + "/search"
        self._http = http_session

    @asynccontextmanager
    async def _session(self):
        if self._http is not None:
            yield self._http
        else:
            async with aiohttp.ClientSession() as session:
                yield session

    async def _searxng(self, session, query: str, *, news: bool = False) -> dict:
        params = {"q": query, "format": "json"}
        if news:
            params["categories"] = "news"
        async with session.get(self._search_url, params=params,
                               timeout=aiohttp.ClientTimeout(total=6)) as response:
            response.raise_for_status()
            return _json_object(await response.json(content_type=None))

    async def web_search(self, query: str) -> list[SearchHit]:
        async with self._session() as session:
            try:
                hits = parse_searxng(await self._searxng(session, query))
            except _SEARCH_ERRORS:
                hits = []
            if hits:
                return hits
            params = {"action": "query", "generator": "search", "gsrsearch": query,
                      "gsrlimit": str(MAX_HITS), "prop": "extracts", "exintro": "1",
                      "explaintext": "1", "exsentences": "3", "format": "json", "formatversion": "2"}
            try:
                async with session.get(WIKIPEDIA_API, params=params, headers={"User-Agent": USER_AGENT},
                                       timeout=aiohttp.ClientTimeout(total=5)) as response:
                    response.raise_for_status()
                    return parse_wikipedia(await response.json(content_type=None))
            except _SEARCH_ERRORS as exc:
                raise ToolError("Web search couldn't reach a search provider.") from exc

    async def news_search(self, query: str = "top news") -> list[SearchHit]:
        try:
            async with self._session() as session:
                result = await self._searxng(session, query or "top news", news=True)
            return parse_searxng_news(result, datetime.now(timezone.utc))
        except _SEARCH_ERRORS as exc:
            raise ToolError("News search couldn't reach SearXNG.") from exc

    async def is_searxng_reachable(self) -> bool:
        try:
            async with self._session() as session:
                async with session.get(self._search_url, params={"q": "test", "format": "json"},
                                       allow_redirects=False,
                                       timeout=aiohttp.ClientTimeout(total=2)) as response:
                    return 200 <= response.status < 300
        except (aiohttp.ClientError, TimeoutError):
            return False

    async def read_page(self, url: str) -> str:
        try:
            async with asyncio.timeout(18):
                return await self._read_page(url)
        except (aiohttp.ClientError, TimeoutError, ValueError, UnicodeError) as exc:
            raise ToolError("I couldn't load that page.") from exc

    async def _read_page(self, url: str) -> str:
        target = URL(url)
        for _ in range(MAX_REDIRECTS + 1):
            addresses = await check_public_url(target)
            # Keep the original host for HTTP and TLS, but connect only to approved IPs.
            connector = aiohttp.TCPConnector(resolver=_PinnedResolver(addresses), use_dns_cache=False)
            async with aiohttp.ClientSession(connector=connector, trust_env=False) as session:
                async with session.get(target, allow_redirects=False, headers={"User-Agent": USER_AGENT},
                                       timeout=aiohttp.ClientTimeout(total=5)) as response:
                    if response.status in {301, 302, 303, 307, 308} and "Location" in response.headers:
                        target = target.join(URL(response.headers["Location"]))
                        continue
                    response.raise_for_status()
                    if response.content_type not in {
                        "text/html", "text/plain", "application/xhtml+xml", "application/octet-stream",
                    }:
                        raise ToolError("That URL doesn't point to a readable text page.")
                    body = bytearray()
                    async for chunk in response.content.iter_chunked(16 * 1024):
                        body.extend(chunk[:MAX_PAGE_BYTES - len(body)])
                        if len(body) >= MAX_PAGE_BYTES:
                            break
                    try:
                        page = body.decode(response.charset or "utf-8", errors="replace")
                    except LookupError:
                        page = body.decode("utf-8", errors="replace")
                    if response.content_type != "text/plain" and "<" in page:
                        page = html_to_text(page)
                    return page[:MAX_PAGE_CHARS]
        raise ToolError("That page redirected too many times.")


def search_tools(client: SearchClient) -> list[Tool]:
    def format_hits(hits: list[SearchHit]) -> str:
        return "\n".join(f"{hit.title} — {hit.snippet} ({hit.url})" for hit in hits) or "No results found."

    async def web_search(args: dict) -> str:
        return format_hits(await client.web_search(args["query"]))

    async def news_search(args: dict) -> str:
        return format_hits(await client.news_search(args.get("query") or args.get("topic") or "top news"))

    async def read_page(args: dict) -> str:
        return await client.read_page(args["url"])

    query = {"type": "string"}
    return [
        Tool("web_search", "Search the web for sources and links.",
             object_schema({"query": query}, "query"), Tier.READ, web_search),
        Tool("news_search", "Find recent news, optionally about a topic.",
             object_schema({"query": query, "topic": query}), Tier.READ, news_search),
        Tool("read_page", "Read the text of a public HTTP or HTTPS page.",
             object_schema({"url": {"type": "string"}}, "url"), Tier.READ, read_page),
    ]
