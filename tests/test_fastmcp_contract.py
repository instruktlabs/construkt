"""Pins the FastMCP behaviors construkt relies on, in both protocol eras.

If a FastMCP upgrade changes any of these, this file fails before a harness does.
"""

import pytest
from fastmcp import Client, Context, FastMCP
from fastmcp.dependencies import CurrentContext
from mcp.types import Implementation, ToolAnnotations

ERAS = [("legacy", False), ("auto", True)]


def make_server() -> FastMCP:
    mcp = FastMCP("contract", instructions="contract instructions")

    @mcp.tool(
        description="Returns the calling client's name.",
        annotations=ToolAnnotations(readOnlyHint=True),
        meta={"anthropic/alwaysLoad": True},
        output_schema=None,
    )
    async def who(ctx: Context = CurrentContext()):
        return ctx.request_context.session.client_params.client_info.name

    @mcp.tool
    def annotated() -> str:
        return "x"

    return mcp


def client(mode: str) -> Client:
    return Client(
        make_server(),
        mode=mode,
        client_info=Implementation(name="probe-client", version="1.0"),
    )


@pytest.mark.parametrize(("mode", "modern"), ERAS)
async def test_era_is_negotiated(mode, modern):
    async with client(mode) as c:
        assert (c.protocol_version >= "2026-07-28") is modern
        assert c.instructions == "contract instructions"


@pytest.mark.parametrize(("mode", "modern"), ERAS)
async def test_text_only_tool_has_no_schema_and_no_structured_content(mode, modern):
    async with client(mode) as c:
        tools = {t.name: t for t in await c.list_tools()}
        assert tools["who"].output_schema is None
        result = await c.call_tool("who", {})
        assert result.structured_content is None
        assert [block.type for block in result.content] == ["text"]


@pytest.mark.parametrize(("mode", "modern"), ERAS)
async def test_str_annotation_would_add_structured_output(mode, modern):
    """The reason construkt tools carry no return annotation."""
    async with client(mode) as c:
        tools = {t.name: t for t in await c.list_tools()}
        assert tools["annotated"].output_schema is not None
        result = await c.call_tool("annotated", {})
        assert result.structured_content == {"result": "x"}


@pytest.mark.parametrize(("mode", "modern"), ERAS)
async def test_hints_and_meta_reach_the_client(mode, modern):
    async with client(mode) as c:
        tool = {t.name: t for t in await c.list_tools()}["who"]
        assert tool.annotations.read_only_hint is True
        assert tool.meta["anthropic/alwaysLoad"] is True


@pytest.mark.parametrize(("mode", "modern"), ERAS)
async def test_client_name_is_readable_in_both_eras(mode, modern):
    async with client(mode) as c:
        result = await c.call_tool("who", {})
        assert result.content[0].text == "probe-client"
