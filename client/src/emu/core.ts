// Shell-side helpers around the emulator core.
//
// NO emulator core is bundled in this repository. `loadCore()` below is a
// stub that fails with a clear message; everything else here is generic
// shell glue written against the interface in ./core-interface.ts, so it
// works unchanged once you vendor a core. See "Vendoring the emulator
// core" in the README: replace the stub `loadCore()` with your loader
// (keeping its retry/cache behavior) and nothing else needs to change.

import { NO_CORE_MESSAGE, type TamaemuModule } from "./core-interface";
import { withRetry } from "../retry";

export type { TamaemuModule };

let corePromise: Promise<TamaemuModule> | null = null;

async function instantiateCore(): Promise<TamaemuModule> {
  // TODO(vendor): instantiate your separately vendored core here and
  // resolve with it. Upstream TamaEmu (maragotchi, GPL-3.0) ships an
  // Emscripten module whose factory matches CreateTamaemu in
  // ./core-interface.ts; feed it the binary bytes through its
  // instantiateWasm hook so the core makes no runtime fetch, race it
  // against a 10 second timeout, and propagate instantiation errors
  // instead of swallowing them (a swallowed error hangs boot, and a
  // cached rejection then fails every retry the same way).
  throw new Error(NO_CORE_MESSAGE);
}

export function loadCore(): Promise<TamaemuModule> {
  if (!corePromise) {
    // One automatic second attempt, and a failure clears the cache so a
    // manual Retry really retries instead of replaying the same rejection.
    corePromise = withRetry(instantiateCore, { attempts: 2, baseDelayMs: 300 }).catch(
      (error: unknown) => {
        corePromise = null;
        throw error;
      },
    );
  }
  return corePromise;
}

export interface DeviceInfo {
  name: string;
  title: string;
  romSize: number;
}

export function listDevices(M: TamaemuModule): DeviceInfo[] {
  const devices: DeviceInfo[] = [];
  const count = M._tw_device_count();
  for (let i = 0; i < count; i++) {
    devices.push({
      name: M.UTF8ToString(M._tw_device_name(i)),
      title: M.UTF8ToString(M._tw_device_title(i)),
      romSize: M._tw_device_rom_size(i),
    });
  }
  return devices;
}

/** Boot the core on a flash image, padding/truncating to the device size. */
export function boot(M: TamaemuModule, device: string, image: Uint8Array, romSize: number): boolean {
  let use = image;
  if (image.length > romSize) use = image.subarray(0, romSize);
  else if (image.length < romSize) {
    use = new Uint8Array(romSize);
    use.set(image);
  }
  const ptr = M._malloc(use.length);
  try {
    M.HEAPU8.set(use, ptr);
    const rc = M.ccall("tw_boot", "number", ["string", "number", "number"], [device, ptr, use.length]);
    return rc === 0;
  } finally {
    M._free(ptr);
  }
}

export function grabFlash(M: TamaemuModule): Uint8Array {
  const ptr = M._tw_flash_ptr();
  return M.HEAPU8.slice(ptr, ptr + M._tw_flash_size());
}
export function grabRam(M: TamaemuModule): Uint8Array {
  const ptr = M._tw_ram_ptr();
  return M.HEAPU8.slice(ptr, ptr + M._tw_ram_size());
}
export function grabSession(M: TamaemuModule): Uint8Array | null {
  const n = M._tw_session_size();
  if (n <= 0) return null;
  const ptr = M._malloc(n);
  try {
    if (M._tw_session_write(ptr, n) !== n) return null;
    return M.HEAPU8.slice(ptr, ptr + n);
  } finally {
    M._free(ptr);
  }
}
export function restoreSession(M: TamaemuModule, session: Uint8Array): boolean {
  if (session.length === 0) return false;
  const ptr = M._malloc(session.length);
  try {
    M.HEAPU8.set(session, ptr);
    return M._tw_session_restore(ptr, session.length) === 1;
  } finally {
    M._free(ptr);
  }
}
export function restoreRam(M: TamaemuModule, ram: Uint8Array): void {
  const n = Math.min(ram.length, M._tw_ram_size());
  if (n > 0) M.HEAPU8.set(ram.subarray(0, n), M._tw_ram_ptr());
}

/** Step the RTC speed ladder up to the target multiplier (max 600). */
export function speedUpTo(M: TamaemuModule, target: number): number {
  let guard = 0;
  while (M._tw_speed() < target && guard < 16) {
    M._tw_speed_step(1);
    guard++;
  }
  return M._tw_speed();
}

const FRAME_W = 128;
const FRAME_H = 128;
let imageData: ImageData | null = null;

export function drawFrame(M: TamaemuModule, ctx: CanvasRenderingContext2D): void {
  if (!imageData) imageData = new ImageData(FRAME_W, FRAME_H);
  const ptr = M._tw_frame();
  imageData.data.set(M.HEAPU8.subarray(ptr, ptr + FRAME_W * FRAME_H * 4));
  ctx.putImageData(imageData, 0, 0);
}

/** WebAudio pump for the core's tone output. Created only after a touch. */
export class EmuAudio {
  private ac: AudioContext | null = null;
  private gain: GainNode | null = null;
  private cursor = 0;
  private bufPtr = 0;
  private readonly maxSamples = 8192;
  muted = false;

  start(M: TamaemuModule): void {
    if (!this.ac) {
      const Ctor = window.AudioContext;
      if (!Ctor) return;
      this.ac = new Ctor({ latencyHint: "interactive" });
      this.gain = this.ac.createGain();
      this.gain.gain.value = this.muted ? 0 : 0.45;
      this.gain.connect(this.ac.destination);
      this.bufPtr = M._malloc(this.maxSamples * 4);
    }
    if (this.ac.state === "suspended") void this.ac.resume();
    this.cursor = 0;
    M._tw_audio_reset();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.ac && this.gain) {
      this.gain.gain.setTargetAtTime(muted ? 0 : 0.45, this.ac.currentTime, 0.01);
    }
  }

  pump(M: TamaemuModule): void {
    if (!this.ac || !this.gain || this.ac.state !== "running" || this.muted) return;
    const rate = this.ac.sampleRate;
    const n = M._tw_audio_pull(this.bufPtr, this.maxSamples, rate);
    if (n <= 0) return;
    const now = this.ac.currentTime;
    if (this.cursor < now + 0.005 || this.cursor > now + 0.45) this.cursor = now + 0.2;
    const buffer = this.ac.createBuffer(1, n, rate);
    buffer.copyToChannel(new Float32Array(M.HEAPU8.buffer, this.bufPtr, n), 0);
    const source = this.ac.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    source.start(this.cursor);
    this.cursor += n / rate;
  }

  suspend(): void {
    if (this.ac && this.ac.state === "running") void this.ac.suspend();
  }
}
