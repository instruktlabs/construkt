"""GPU model and load from one nvidia-smi query. Apple Silicon reports model only."""

from __future__ import annotations

import shutil

from .model import Gpu
from .proc import Runner, run

NVIDIA_QUERY = (
    "nvidia-smi",
    "--query-gpu=name,memory.total,memory.used,utilization.gpu",
    "--format=csv,noheader,nounits",
)


def parse_nvidia_csv(text: str) -> list[Gpu]:
    """Parse `name, total MiB, used MiB, util %` lines. Unreadable cells stay None."""
    gpus = []
    for line in text.splitlines():
        cells = [cell.strip() for cell in line.split(",")]
        if len(cells) < 4 or not cells[0]:
            continue
        total, used, util = (_number(cell) for cell in cells[1:4])
        gpus.append(
            Gpu(
                name=cells[0],
                vram_total_gb=None if total is None else total / 1024,
                vram_used_gb=None if used is None else used / 1024,
                util_pct=None if util is None else round(util),
            )
        )
    return gpus


def query(
    mode: str = "auto",
    *,
    runner: Runner = run,
    apple_chip: str | None = None,
    timeout: float = 4.0,
) -> tuple[list[Gpu], str | None]:
    """Return (gpus, note). The note says why nothing, or only part, was measured."""
    if mode == "none":
        return [], None
    if mode == "nvidia" or shutil.which("nvidia-smi"):
        result = runner(NVIDIA_QUERY, timeout=timeout)
        if result.missing:
            return [], "nvidia-smi not found"
        if result.timed_out:
            return [], "nvidia-smi timed out"
        gpus = parse_nvidia_csv(result.out) if result.code == 0 else []
        if gpus:
            return gpus, None
        return [], f"nvidia-smi failed (exit {result.code})"
    if apple_chip:
        return [Gpu(name=apple_chip, note="utilization unavailable")], None
    return [], "none detected (no nvidia-smi)"


def _number(cell: str) -> float | None:
    try:
        return float(cell)
    except ValueError:
        return None
