"""The local machine as one object, so tests can swap in a fake."""

from __future__ import annotations

from functools import cached_property

from . import gpu, load, specs
from .config import Config
from .model import Env
from .proc import Runner, run


class LocalSystem:
    """Static specs are read once and cached; load is measured on every call."""

    def __init__(self, runner: Runner = run) -> None:
        self._runner = runner

    @cached_property
    def os(self) -> str | None:
        return specs.os_name()

    @cached_property
    def arch(self) -> str | None:
        return specs.arch()

    @cached_property
    def cpu(self) -> str | None:
        return specs.cpu_name(self._runner)

    @cached_property
    def counts(self) -> tuple[int | None, int | None]:
        return specs.cpu_counts()

    @cached_property
    def hostname(self) -> str:
        return specs.hostname()

    def warm(self) -> None:
        """Read every static spec now, so the first snapshot does not pay for it."""
        _ = (self.os, self.arch, self.cpu, self.counts, self.hostname)

    def env(self, cfg: Config) -> Env:
        cores, threads = self.counts
        ram_total, ram_used = load.memory()
        gpus, gpu_note = gpu.query(
            cfg.env_gpu, runner=self._runner, apple_chip=specs.apple_chip(self.cpu)
        )
        return Env(
            name=cfg.env_name or self.hostname,
            os=self.os,
            arch=self.arch,
            cpu=self.cpu,
            cores=cores,
            threads=threads,
            cpu_load_pct=load.cpu_load(),
            ram_total_gb=ram_total,
            ram_used_gb=ram_used,
            gpus=gpus,
            gpu_note=gpu_note,
            disks=load.disks(cfg.env_disks),
            uptime_s=load.uptime_s(),
            notes=cfg.env_notes,
        )
