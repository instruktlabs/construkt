"""Command line entry point: `construkt orient`, `construkt serve`, and friends.

Imports are done inside each command so that `construkt orient`, which session
start hooks run, never pays for loading the MCP framework.
"""

from __future__ import annotations

import argparse
import os
import sys

from . import __version__


def _cmd_orient(args: argparse.Namespace) -> int:
    from .snapshot import orient

    sections = [s for s in (args.sections or "").split(",") if s.strip()] or None
    print(orient(sections, args.format, client=args.client, record=not args.no_log))
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    from .server import serve

    serve()
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="construkt",
        description="Tells an agent where it is running: machine, load, reachable hosts, "
        "user and local time.",
    )
    parser.add_argument("--version", action="version", version=f"construkt {__version__}")
    commands = parser.add_subparsers(dest="command", metavar="<command>")

    orient = commands.add_parser("orient", help="print the snapshot")
    orient.add_argument(
        "-s", "--sections", help="comma separated: time,env,remotes,user,history (default: all)"
    )
    orient.add_argument("-f", "--format", choices=("text", "json"), default="text")
    orient.add_argument(
        "--client",
        default=os.environ.get("CONSTRUKT_CLIENT", "cli"),
        help="name recorded in the invocation log (default: cli)",
    )
    orient.add_argument("--no-log", action="store_true", help="do not record this call")
    orient.set_defaults(run=_cmd_orient)

    serve = commands.add_parser("serve", help="run the MCP server over stdio")
    serve.set_defaults(run=_cmd_serve)
    return parser


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "run", None):
        parser.print_help()
        return 2
    return args.run(args)


if __name__ == "__main__":
    raise SystemExit(main())
