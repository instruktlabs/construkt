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
    from .history import Store
    from .remotes import SshProber
    from .snapshot import orient

    sections = [s for s in (args.sections or "").split(",") if s.strip()] or None
    store = Store()
    print(
        orient(
            sections,
            args.format,
            client=args.client,
            store=store,
            prober=SshProber(store=store),
            record=not args.no_log,
        )
    )
    return 0


def _cmd_probe(args: argparse.Namespace) -> int:
    from .remotes import SshProber, probe_report

    report = probe_report(args.host, prober=SshProber(), timeout_s=args.timeout)
    print(report)
    return 0 if " - up (" in report.splitlines()[0] else 1


def _cmd_config(args: argparse.Namespace) -> int:
    import json

    from . import config

    if args.action == "path":
        print(config.config_path())
        return 0
    if args.action == "show":
        print(config.describe())
        return 0
    changes = {}
    for pair in args.pairs:
        key, sep, raw = pair.partition("=")
        if not sep:
            print(f"expected key=value, got: {pair}", file=sys.stderr)
            return 2
        try:
            changes[key.strip()] = json.loads(raw)
        except json.JSONDecodeError:
            changes[key.strip()] = raw
    try:
        report = config.apply_changes(changes)
    except config.ConfigError as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return 1
    print("\n".join(report))
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    from .server import serve

    serve()
    return 0


def _cmd_install(args: argparse.Namespace) -> int:
    from .install import InstallError, install

    try:
        report = install(
            args.harness,
            dry_run=args.dry_run,
            scope=args.scope,
            source=args.source,
            hook=args.hook,
            skill=not args.no_skill,
        )
    except InstallError as exc:
        print(f"not installed: {exc}", file=sys.stderr)
        return 1
    print("\n".join(report))
    if not args.dry_run:
        print("Restart the harness, or reconnect its MCP servers, to pick up the change.")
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

    probe = commands.add_parser("probe", help="test whether a host is reachable over ssh")
    probe.add_argument("host", help="ssh alias, hostname or user@host")
    probe.add_argument("--timeout", type=float, default=5.0, help="connect timeout in seconds")
    probe.set_defaults(run=_cmd_probe)

    cfg = commands.add_parser("config", help="show or change the config file")
    actions = cfg.add_subparsers(dest="action", metavar="<action>", required=True)
    actions.add_parser("path", help="print the config file path")
    actions.add_parser("show", help="print the config and the keys that can be set")
    setter = actions.add_parser("set", help="set keys, e.g. env.name=forge history.show=3")
    setter.add_argument("pairs", nargs="+", metavar="key=value", help="value is JSON or a string")
    cfg.set_defaults(run=_cmd_config)

    from .install import HARNESSES

    inst = commands.add_parser(
        "install", help="register the server and copy the setup skill into a harness"
    )
    inst.add_argument("harness", choices=HARNESSES)
    inst.add_argument("--scope", choices=("user", "project"), default="user")
    inst.add_argument(
        "--from",
        dest="source",
        metavar="SOURCE",
        help="launch from a local checkout directory, git URL or version spec instead of "
        "the published package",
    )
    inst.add_argument(
        "--hook",
        action="store_true",
        help="claude-code only: also add a SessionStart hook that prints the snapshot",
    )
    inst.add_argument("--no-skill", action="store_true", help="do not copy the setup skill")
    inst.add_argument("--dry-run", action="store_true", help="print what would change, do nothing")
    inst.set_defaults(run=_cmd_install)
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
