/** GPU model and load from one nvidia-smi query. Apple Silicon reports model only. */

import type { Gpu } from "./model.ts";
import { type Runner, run } from "./proc.ts";

export const NVIDIA_QUERY = [
  "nvidia-smi",
  "--query-gpu=name,memory.total,memory.used,utilization.gpu",
  "--format=csv,noheader,nounits",
] as const;

function number(cell: string | undefined): number | undefined {
  if (cell === undefined || cell.trim() === "") return undefined;
  const value = Number(cell);
  return Number.isFinite(value) ? value : undefined;
}

/** Parse `name, total MiB, used MiB, util %` lines. Unreadable cells stay unmeasured. */
export function parseNvidiaCsv(text: string): Gpu[] {
  const gpus: Gpu[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split(",").map((cell) => cell.trim());
    if (cells.length < 4 || !cells[0]) continue;
    const [total, used, util] = [number(cells[1]), number(cells[2]), number(cells[3])];
    gpus.push({
      name: cells[0],
      vram_total_gb: total === undefined ? undefined : total / 1024,
      vram_used_gb: used === undefined ? undefined : used / 1024,
      util_pct: util === undefined ? undefined : Math.round(util),
    });
  }
  return gpus;
}

export interface GpuQuery {
  gpus: Gpu[];
  /** Why nothing, or only part, was measured. */
  note?: string;
}

export async function queryGpus(
  mode = "auto",
  options: { runner?: Runner; appleChip?: string; timeoutS?: number } = {},
): Promise<GpuQuery> {
  const { runner = run, appleChip, timeoutS = 4 } = options;
  if (mode === "none") return { gpus: [] };
  // On Apple Silicon there is no nvidia-smi to look for, so skip the spawn.
  if (mode === "auto" && appleChip) {
    return { gpus: [{ name: appleChip, note: "utilization unavailable" }] };
  }
  const result = await runner(NVIDIA_QUERY, { timeoutS });
  if (result.missing) {
    return {
      gpus: [],
      note: mode === "nvidia" ? "nvidia-smi not found" : "none detected (no nvidia-smi)",
    };
  }
  if (result.timedOut) return { gpus: [], note: "nvidia-smi timed out" };
  const gpus = result.code === 0 ? parseNvidiaCsv(result.out) : [];
  if (gpus.length > 0) return { gpus };
  return { gpus: [], note: `nvidia-smi failed (exit ${result.code})` };
}
