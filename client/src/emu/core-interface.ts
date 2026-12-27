// The emulator core interface this shell expects.
//
// NO emulator core is bundled in this repository: no WebAssembly binary,
// no JS glue, no C source, no encoded blob of any of those. This file only
// declares the shape of the core the shell drives, so the shell compiles
// and starts empty without one. `loadCore()` in ./core.ts throws a clear
// "no emulator core bundled" error until you vendor a core yourself.
//
// The interface matches the upstream TamaEmu web core by maragotchi
// (GPL-3.0): https://github.com/maragotchi/tamaemu-web
// To vendor it, follow "Vendoring the emulator core" in the README. The
// upstream core is GPL-3.0; if you distribute a build that includes it,
// you take on the GPL-3.0 obligations for that combined work (source
// availability, license text, attribution). The shell code in this
// repository is MIT (see LICENSE); that does not relicense the core.

/**
 * An instantiated emulator core module (Emscripten-style exports).
 * Only the exports this shell uses are declared.
 */
export interface TamaemuModule {
  /** Linear memory view; flash/RAM/frame pointers index into this. */
  HEAPU8: Uint8Array;
  ccall: (
    name: string,
    returnType: string,
    argTypes: string[],
    args: unknown[],
  ) => number;
  UTF8ToString: (ptr: number) => string;
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  // Device catalog: name (stable id, e.g. "ps"), title, ROM/flash size.
  _tw_device_count: () => number;
  _tw_device_name: (i: number) => number;
  _tw_device_title: (i: number) => number;
  _tw_device_rom_size: (i: number) => number;
  // Boot and run. _tw_boot is reached through ccall("tw_boot", ...) so the
  // device name can be passed as a string.
  _tw_booted: () => number;
  _tw_run_frame: () => void;
  _tw_run_cycles: (n: number) => void;
  /** Button mask: A=1, B=2, C=4. */
  _tw_buttons: (mask: number) => void;
  // Framebuffer: RGBA, _tw_frame_w() x _tw_frame_h() (128x128 upstream).
  _tw_frame: () => number;
  _tw_frame_w: () => number;
  _tw_frame_h: () => number;
  // Mutable flash image (the save) and work RAM.
  _tw_flash_ptr: () => number;
  _tw_flash_size: () => number;
  _tw_ram_ptr: () => number;
  _tw_ram_size: () => number;
  _tw_flash_dirty: () => number;
  _tw_flash_clean: () => void;
  // Opaque session snapshot (CPU/peripheral state) for exact resume.
  _tw_session_size: () => number;
  _tw_session_write: (ptr: number, cap: number) => number;
  _tw_session_restore: (ptr: number, n: number) => number;
  // Emulated RTC speed ladder (1x..600x upstream) for catch-up ageing.
  _tw_speed: () => number;
  _tw_speed_step: (dir: number) => number;
  _tw_speed_reset: () => void;
  _tw_rtc_seconds: () => number;
  _tw_stopped: () => number;
  _tw_set_awake: (on: number) => void;
  // Tone output: pull float samples at the requested sample rate.
  _tw_audio_pull: (ptr: number, max: number, rate: number) => number;
  _tw_audio_reset: () => void;
}

/** Options an Emscripten-style core factory typically accepts. */
export interface TamaemuModuleArg {
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    success: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => Record<string, never>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

/** A core factory: instantiate and resolve with the module. */
export type CreateTamaemu = (moduleArg?: TamaemuModuleArg) => Promise<TamaemuModule>;

export const NO_CORE_MESSAGE =
  "No emulator core is bundled with this app. Vendor the upstream " +
  "TamaEmu core (GPL-3.0) separately; see the README.";
