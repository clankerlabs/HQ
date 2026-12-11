import type { ServerSize } from "./capacity.js";

/**
 * The server sizes `compute.hetzner.serverType` can name. Data, and allowed to
 * go stale: a type missing here is "cannot verify", never a refusal, and a
 * spec can always state `compute.capacity` itself.
 */
export const HETZNER_SERVER_TYPES: Readonly<Record<string, ServerSize>> = {
  // Shared Intel (CX, 2024 lineup).
  cx22: { cpus: 2, memory: 4, storage: 40 },
  cx32: { cpus: 4, memory: 8, storage: 80 },
  cx42: { cpus: 8, memory: 16, storage: 160 },
  cx52: { cpus: 16, memory: 32, storage: 320 },
  // Shared Intel (CX, 2025 lineup).
  cx23: { cpus: 2, memory: 4, storage: 40 },
  cx33: { cpus: 4, memory: 8, storage: 80 },
  cx43: { cpus: 8, memory: 16, storage: 160 },
  cx53: { cpus: 16, memory: 32, storage: 320 },
  // Shared AMD (CPX, 2020 lineup).
  cpx11: { cpus: 2, memory: 2, storage: 40 },
  cpx21: { cpus: 3, memory: 4, storage: 80 },
  cpx31: { cpus: 4, memory: 8, storage: 160 },
  cpx41: { cpus: 8, memory: 16, storage: 240 },
  cpx51: { cpus: 16, memory: 32, storage: 360 },
  // Shared AMD (CPX, 2025 lineup) — `cpx32` is the size `init host` writes.
  cpx22: { cpus: 2, memory: 4, storage: 80 },
  cpx32: { cpus: 4, memory: 8, storage: 160 },
  cpx42: { cpus: 8, memory: 16, storage: 240 },
  cpx52: { cpus: 16, memory: 32, storage: 360 },
  cpx62: { cpus: 32, memory: 64, storage: 480 },
  // Shared Arm (CAX).
  cax11: { cpus: 2, memory: 4, storage: 40 },
  cax21: { cpus: 4, memory: 8, storage: 80 },
  cax31: { cpus: 8, memory: 16, storage: 160 },
  cax41: { cpus: 16, memory: 32, storage: 320 },
  // Dedicated AMD (CCX).
  ccx13: { cpus: 2, memory: 8, storage: 80 },
  ccx23: { cpus: 4, memory: 16, storage: 160 },
  ccx33: { cpus: 8, memory: 32, storage: 240 },
  ccx43: { cpus: 16, memory: 64, storage: 360 },
  ccx53: { cpus: 32, memory: 128, storage: 600 },
  ccx63: { cpus: 48, memory: 192, storage: 960 },
};
