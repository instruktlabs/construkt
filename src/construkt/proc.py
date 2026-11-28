"""One place that starts child processes.

The MCP server speaks JSON-RPC on its own stdin and stdout, so a child must
never inherit them: stdin is always either the given input or the null device.
"""

from __future__ import annotations

import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass


@dataclass
class RunResult:
    code: int | None = None
    out: str = ""
    err: str = ""
    timed_out: bool = False
    missing: bool = False
    elapsed_s: float = 0.0

    @property
    def ok(self) -> bool:
        return self.code == 0 and not self.timed_out and not self.missing


Runner = Callable[..., RunResult]


def run(cmd: Sequence[str], *, input: bytes | None = None, timeout: float = 5.0) -> RunResult:
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    started = time.monotonic()
    try:
        done = subprocess.run(  # noqa: S603 - argv list, never a shell string
            list(cmd),
            input=input,
            stdin=None if input is not None else subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout,
            creationflags=flags,
            check=False,
        )
    except FileNotFoundError:
        return RunResult(missing=True, elapsed_s=time.monotonic() - started)
    except subprocess.TimeoutExpired as exc:
        return RunResult(
            timed_out=True,
            out=_text(exc.stdout),
            err=_text(exc.stderr),
            elapsed_s=time.monotonic() - started,
        )
    except OSError as exc:
        return RunResult(code=-1, err=str(exc), elapsed_s=time.monotonic() - started)
    return RunResult(
        code=done.returncode,
        out=_text(done.stdout),
        err=_text(done.stderr),
        elapsed_s=time.monotonic() - started,
    )


def _text(data: bytes | str | None) -> str:
    if data is None:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace")
    return data
