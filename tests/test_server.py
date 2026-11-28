import json
import os
import sys
import time
from datetime import UTC, datetime

import pytest
from fastmcp import Client
from fastmcp.client.transports import StdioTransport
from mcp.types import Implementation

from construkt.model import Env, History
from construkt.server import INSTRUCTIONS, ORIENT_DESCRIPTION, build_server

ERAS = ["legacy", "auto"]


class FakeSystem:
    def env(self, cfg):
        return Env(name="fakehost", os="TestOS 1", cpu="Test CPU", threads=4)


class RecordingStore:
    def __init__(self):
        self.calls = []

    def recent(self, now, show):
        return History()

    def record_call(self, now, sections, fmt, client, keep):
        self.calls.append((sections, fmt, client))


@pytest.fixture(autouse=True)
def isolated_paths(tmp_path, monkeypatch):
    monkeypatch.setenv("CONSTRUKT_CONFIG", str(tmp_path / "config.toml"))
    monkeypatch.setenv("CONSTRUKT_STATE", str(tmp_path / "history.db"))


def connect(mode, **server_kwargs):
    server = build_server(system=FakeSystem(), **server_kwargs)
    info = Implementation(name="test-harness", version="1.0")
    return Client(server, mode=mode, client_info=info)


@pytest.mark.parametrize("mode", ERAS)
async def test_orient_is_listed_with_its_description_hints_and_meta(mode):
    async with connect(mode) as client:
        assert client.instructions == INSTRUCTIONS
        tools = {tool.name: tool for tool in await client.list_tools()}
        orient = tools["orient"]
        assert orient.description == ORIENT_DESCRIPTION
        assert orient.annotations.read_only_hint is True
        assert orient.meta["anthropic/alwaysLoad"] is True
        assert orient.output_schema is None
        assert set(orient.input_schema["properties"]) == {"sections", "format"}
        assert orient.input_schema.get("required", []) == []


@pytest.mark.parametrize("mode", ERAS)
async def test_orient_returns_plain_text_only(mode):
    async with connect(mode) as client:
        result = await client.call_tool("orient", {})
        assert result.structured_content is None
        assert [block.type for block in result.content] == ["text"]
        text = result.content[0].text
        assert text.startswith("orient - ")
        assert "env: fakehost (this machine)" in text


@pytest.mark.parametrize("mode", ERAS)
async def test_orient_narrows_sections_and_returns_json_as_text(mode):
    async with connect(mode) as client:
        result = await client.call_tool("orient", {"sections": ["env"], "format": "json"})
        assert result.structured_content is None
        data = json.loads(result.content[0].text)
        assert "time" not in data
        assert data["env"]["name"] == "fakehost"


@pytest.mark.parametrize("mode", ERAS)
async def test_orient_logs_the_calling_client(mode):
    store = RecordingStore()
    async with connect(mode, store=store) as client:
        await client.call_tool("orient", {"sections": ["time"]})
    assert store.calls == [(["time"], "text", "test-harness")]


def test_instructions_stand_alone_within_the_tightest_reported_limit():
    assert len(INSTRUCTIONS) <= 512
    assert "orient" in INSTRUCTIONS[:120]


@pytest.mark.parametrize("mode", ERAS)
async def test_real_stdio_server_speaks_clean_protocol(mode, tmp_path):
    """Starts the real process: any stray byte on stdout would break the handshake."""
    env = dict(os.environ)
    env["CONSTRUKT_CONFIG"] = str(tmp_path / "config.toml")
    env["CONSTRUKT_STATE"] = str(tmp_path / "history.db")
    transport = StdioTransport(sys.executable, ["-m", "construkt", "serve"], env=env)
    started = time.monotonic()
    async with Client(transport, mode=mode) as client:
        tools = await client.list_tools()
        ready = time.monotonic() - started
        result = await client.call_tool("orient", {"sections": ["time", "env"]})
    assert [tool.name for tool in tools][0] == "orient"
    text = result.content[0].text
    year = datetime.now(UTC).year
    assert text.startswith("orient - ") and str(year) in text.splitlines()[0]
    assert "(this machine)" in text
    assert ready < 10, f"server took {ready:.1f}s to become usable"
