import json
import os
import sys
import time
from datetime import UTC, datetime

import pytest
from fastmcp import Client
from fastmcp.client.transports import StdioTransport
from fastmcp.exceptions import ToolError
from fastmcp.skills import SkillsClientExtension
from mcp.types import Implementation

from construkt.model import Env, History
from construkt.proc import RunResult
from construkt.remotes import SshProber
from construkt.server import INSTRUCTIONS, ORIENT_DESCRIPTION, build_server

ERAS = ["legacy", "auto"]


class FakeSystem:
    def env(self, cfg):
        return Env(name=cfg.env_name or "fakehost", os="TestOS 1", cpu="Test CPU", threads=4)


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


@pytest.mark.parametrize("mode", ERAS)
async def test_all_four_tools_are_text_only_and_only_config_set_writes(mode):
    async with connect(mode) as client:
        tools = await client.list_tools()
    assert [tool.name for tool in tools] == ["orient", "config_get", "config_set", "probe_host"]
    assert all(tool.output_schema is None for tool in tools)
    read_only = {tool.name: tool.annotations.read_only_hint for tool in tools}
    assert read_only == {
        "orient": True,
        "config_get": True,
        "config_set": False,
        "probe_host": True,
    }
    assert all(len(tool.description) < 4096 for tool in tools)


MAC_PROBE = (
    "construkt_probe=1\nkernel=Darwin\nos=macOS 15.1\ncpu=Apple M4 Pro\nthreads=14\n"
    "mem_total_kb=50331648\nload1=0.70\nconstrukt_probe_end=1\n"
)


def fake_ssh(argv, *, input=None, timeout=5.0):
    host = argv[argv.index("--") + 1]
    if host == "mini":
        return RunResult(code=0, out=MAC_PROBE, elapsed_s=0.038)
    return RunResult(code=255, err="ssh: connect to host rack1 port 22: Connection timed out")


@pytest.mark.parametrize("mode", ERAS)
async def test_setup_flow_through_the_tools_alone(mode, tmp_path):
    """The whole product works for a harness that supports nothing but MCP tools."""
    prober = SshProber(runner=fake_ssh)
    async with connect(mode, prober=prober) as client:

        async def call(name, args=None):
            result = await client.call_tool(name, args or {})
            assert result.structured_content is None
            return result.content[0].text

        assert "setup: not configured yet" in await call("orient")
        assert "no config file yet" in await call("config_get")

        probed = await call("probe_host", {"host": "mini"})
        assert probed.splitlines()[0].startswith("mini - up (ssh mini, 38 ms) - macOS 15.1")
        assert "unreachable" in await call("probe_host", {"host": "rack1"})

        written = await call(
            "config_set",
            {
                "changes": {
                    "env.name": "forge",
                    "user.name": "Matthew",
                    "user.notes": "Prefers uv.",
                    "remotes.host.mini": {"host": "mini", "os": "posix"},
                    "remotes.host.rack1": {"host": "rack1"},
                }
            },
        )
        assert written.startswith("config updated:") and "remotes.host.mini: added" in written

        text = await call("orient")
        assert "env: forge (this machine)" in text
        assert "  mini - up (ssh mini, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%" in text
        assert "  rack1 - unreachable (ssh rack1, timeout 2s)" in text
        assert "user: Matthew\n  notes: Prefers uv." in text
        assert "history: 1 call in the last 24h" in text
        assert "setup:" not in text
        assert 'name = "forge"' in await call("config_get")


@pytest.mark.parametrize("mode", ERAS)
async def test_config_set_errors_are_tool_errors_with_a_usable_message(mode, tmp_path):
    async with connect(mode) as client:
        with pytest.raises(ToolError, match="unknown key"):
            await client.call_tool("config_set", {"changes": {"env.colour": "red"}})
        await client.call_tool("config_set", {"changes": {"env.name": "forge"}})
        path = tmp_path / "config.toml"
        path.write_text(path.read_text() + "\n[server]\nlock = true\n")
        with pytest.raises(ToolError, match="locked"):
            await client.call_tool("config_set", {"changes": {"env.name": "anvil"}})
        assert "status: locked" in (await client.call_tool("config_get", {})).content[0].text
    assert 'name = "forge"' in path.read_text()


@pytest.mark.parametrize("mode", ERAS)
async def test_setup_skill_is_served_as_a_resource_and_through_the_skills_extension(mode):
    info = Implementation(name="test-harness", version="1.0")
    server = build_server(system=FakeSystem())
    async with Client(
        server, mode=mode, client_info=info, extensions=[SkillsClientExtension()]
    ) as client:
        uris = [str(resource.uri) for resource in await client.list_resources()]
        assert "skill://construkt-setup/SKILL.md" in uris
        body = (await client.read_resource("skill://construkt-setup/SKILL.md"))[0].text
        # The Skills extension exists only on 2026-07-28 connections. A handshake-era
        # client still gets the skill, as the plain resource read above.
        skills = await client.list_skills() if mode == "auto" else None
    assert body.startswith("---\nname: construkt-setup\ndescription: Call the orient tool before")
    for tool in ("orient", "config_get", "probe_host", "config_set"):
        assert f"`{tool}`" in body
    assert skills is None or len(skills) == 1


@pytest.mark.parametrize("mode", ERAS)
async def test_orient_prompt_is_offered_for_slash_commands(mode):
    async with connect(mode) as client:
        prompts = await client.list_prompts()
        assert [prompt.name for prompt in prompts] == ["orient"]
        rendered = await client.get_prompt("orient", {})
    assert "orient tool" in rendered.messages[0].content.text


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
