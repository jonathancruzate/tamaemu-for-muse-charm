// TamaEmu for Muse Charm: a Tamagotchi shell on the 480x480 Charm stage.
// No emulator core is bundled in this repository (see
// client/src/emu/core-interface.ts and the README); the shell expects a
// separately vendored core. Bring-your-own ROM: nothing is bundled, the
// app starts empty, and
// the ROM/save live in the artifact backend. By default it pauses on
// close and resumes exactly where it left off on open, like a normal
// Space. Catch-up loading (fast-forwarding the emulated clock by the
// elapsed real time on reopen, capped, chunked, skippable) and
// background check-in notifications are opt-in only.

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { spaceTarget } from "./spaceTarget";
import { BORDER_STYLES, borderById } from "./borders";
import {
EmuAudio,
boot,
drawFrame,
grabFlash,
grabRam,
grabSession,
listDevices,
loadCore,
restoreRam,
restoreSession,
speedUpTo,
type TamaemuModule,
} from "./emu/core";
import {
decodeBase64,
downloadChunks,
sha256Hex,
encodeBase64,
importSave,
uploadRom,
writeSave,
} from "./transfer";
import { cacheGet, cacheGetLatestFlash, cachePut, cachePutLatestFlash } from "./cache";
import { withRetry } from "./retry";

type Phase =
  | "loading"
  | "empty"
  | "downloading"
  | "booting"
  | "catchup"
  | "running"
  | "stopped"
  | "error";

const AUTOSAVE_MS = 20_000;
const FRAME_MS = 1000 / 60;
const LONG_PRESS_MS = 650;
const FAST_CLOCK = 10;

interface BatteryState {
  level: number;
  charging: boolean;
}
interface BatteryManagerLike {
  level: number;
  charging: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

/** Short haptic pop. Guarded: desktop browsers and some WebViews lack it. */
function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Vibration is a nicety, never a failure path.
  }
}

function fmtDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}
function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n % (1024 * 1024) === 0 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

interface EmuState {
  M: TamaemuModule;
  device: string;
  romSha256: string;
  booted: boolean;
}

export function App() {
  const queryClient = useQueryClient();
  const isCharm = spaceTarget === "charm";
  const status = useQuery({
    queryKey: ["emuStatus"],
    queryFn: () => api.bootInfo({}),
    retry: 3,
    retryDelay: (attempt) => Math.min(4000, 500 * 2 ** attempt),
  });

  const [phase, setPhase] = useState<Phase>("loading");
  const [phaseNote, setPhaseNote] = useState("");
  const [borderId, setBorderId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [muted, setMuted] = useState(false);
  const [heldMask, setHeldMask] = useState(0);
  const [fps, setFps] = useState(0);
  const [emuClock, setEmuClock] = useState(0);
  const [lastSavedMs, setLastSavedMs] = useState<number | null>(null);
  const [gapApplied, setGapApplied] = useState(0);
  const [catchup, setCatchup] = useState<{ done: number; total: number; gap: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [bootNonce, setBootNonce] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1);
  const [battery, setBattery] = useState<BatteryState | null>(null);
  const [vibrationChoice, setVibrationChoice] = useState<boolean | null>(null);
  const [notificationsChoice, setNotificationsChoice] = useState<boolean | null>(null);
  const [catchUpChoice, setCatchUpChoice] = useState<boolean | null>(null);
  const [loadProgress, setLoadProgress] = useState<{ done: number; total: number } | null>(null);
  const [loadInfo, setLoadInfo] = useState("");
  const [pressedHint, setPressedHint] = useState<string | null>(null);
  // Status/battery pill starts hidden so the game screen stays clean;
  // touching the camera area reveals it for a few seconds.
  const [statusPillVisible, setStatusPillVisible] = useState(false);
  // True when a stored save exists but could not be loaded: the game
  // boots fresh for play, but autosave must not overwrite the stored
  // save (or its backup) until a clean load succeeds.
  const [saveBlocked, setSaveBlocked] = useState(false);

  const emuRef = useRef<EmuState | null>(null);
  const phaseRef = useRef<Phase>("loading");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const heldRef = useRef(0);
  const pendingReleaseRef = useRef(0);
  const audioRef = useRef<EmuAudio | null>(null);
  const saveInFlightRef = useRef(false);
  const savePendingRef = useRef(false);
  const saveRetryTimerRef = useRef<number | null>(null);
  const saveBlockedRef = useRef(false);
  const latestFlashRef = useRef<ReturnType<typeof cacheGetLatestFlash> | null>(null);
  const hasStoredFlashRef = useRef(false);
  const gapAppliedRef = useRef(0);
  const skipCatchupRef = useRef(false);
  const bootedKeyRef = useRef<string>("");
  const toastTimerRef = useRef<number | null>(null);
  const vibrationRef = useRef(true);
  const longPressRef = useRef<{ id: string; timer: number; fired: boolean } | null>(null);
  const shellTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const statusPillTimerRef = useRef<number | null>(null);

  const vibrationOn = vibrationChoice ?? status.data?.vibration ?? true;
  vibrationRef.current = vibrationOn;
  const notificationsOn =
    notificationsChoice ?? status.data?.notifications.enabled ?? false;
  // Off by default: pause on close, resume on open, no ageing between.
  const catchUpOn = catchUpChoice ?? status.data?.catchUp ?? false;

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  const tactile = useCallback((pattern: number | number[]) => {
    if (vibrationRef.current) buzz(pattern);
  }, []);

  const hideStatusPill = useCallback(() => {
    if (statusPillTimerRef.current !== null) {
      window.clearTimeout(statusPillTimerRef.current);
      statusPillTimerRef.current = null;
    }
    setStatusPillVisible(false);
  }, []);

  // Reveal (or keep revealed) the pill and restart its auto-hide clock,
  // so interacting with it, like the long-press save, never races the
  // timer that would hide it mid-touch.
  const revealStatusPill = useCallback(() => {
    setStatusPillVisible(true);
    if (statusPillTimerRef.current !== null) {
      window.clearTimeout(statusPillTimerRef.current);
    }
    statusPillTimerRef.current = window.setTimeout(() => {
      statusPillTimerRef.current = null;
      setStatusPillVisible(false);
    }, 4000);
  }, []);

  const toggleStatusPill = useCallback(() => {
    tactile(12);
    if (statusPillVisible) hideStatusPill();
    else revealStatusPill();
  }, [statusPillVisible, hideStatusPill, revealStatusPill, tactile]);

  useEffect(
    () => () => {
      if (statusPillTimerRef.current !== null) {
        window.clearTimeout(statusPillTimerRef.current);
      }
    },
    [],
  );

  const setPhaseBoth = useCallback((next: Phase, note = "") => {
    phaseRef.current = next;
    setPhase(next);
    setPhaseNote(note);
  }, []);

  const border = borderById(borderId ?? status.data?.border ?? "teal-dots");

  const setBorderMutation = useMutation({
    mutationFn: (id: string) =>
      api.setBorder({ border: id as Parameters<typeof api.setBorder>[0]["border"] }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["emuStatus"] }),
  });

  const setVibrationMutation = useMutation({
    mutationFn: (vibration: boolean) => api.setVibration({ vibration }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["emuStatus"] }),
  });

  const setNotificationsMutation = useMutation({
    mutationFn: (enabled: boolean) => api.setNotifications({ enabled }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["emuStatus"] }),
  });

  const setCatchUpMutation = useMutation({
    mutationFn: (catchUp: boolean) => api.setCatchUp({ catchUp }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["emuStatus"] }),
  });

  // Start the emulator core while the status query is still in flight, so boot
  // never waits on instantiation after the ROM metadata arrives.
  useEffect(() => {
    void loadCore().catch(() => {});
    latestFlashRef.current = cacheGetLatestFlash();
  }, []);

  // Battery level for the status pill. getBattery needs no permission or
  // first touch on the Charm; where it is missing the pill just omits it.
  useEffect(() => {
    let manager: BatteryManagerLike | null = null;
    let cancelled = false;
    const update = () => {
      if (manager && !cancelled) {
        setBattery({ level: manager.level, charging: manager.charging });
      }
    };
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<BatteryManagerLike>;
    };
    nav
      .getBattery?.()
      .then((resolved) => {
        if (cancelled) return;
        manager = resolved;
        update();
        manager.addEventListener("levelchange", update);
        manager.addEventListener("chargingchange", update);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      manager?.removeEventListener("levelchange", update);
      manager?.removeEventListener("chargingchange", update);
    };
  }, []);

  // Stage scaling: Charm fills the square; elsewhere cap at native 480.
  useEffect(() => {
    const update = () => {
      const s = isCharm
        ? Math.min(window.innerWidth, window.innerHeight) / 480
        : Math.min(1, (window.innerWidth - 16) / 480);
      setScale(Math.max(0.3, s));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [isCharm]);

  const saveNow = useCallback(async (why: string): Promise<boolean> => {
    const emu = emuRef.current;
    if (!emu?.booted || saveBlockedRef.current) return false;
    if (phaseRef.current === "stopped" || phaseRef.current === "catchup") return false;
    if (saveInFlightRef.current) {
      // Queue instead of dropping: a hide/pagehide save landing during an
      // autosave is exactly the one that must not be lost on close.
      savePendingRef.current = true;
      return false;
    }
    saveInFlightRef.current = true;
    try {
      const M = emu.M;
      const dirty = M._tw_flash_dirty() === 1;
      const includeFlash = dirty || !hasStoredFlashRef.current;
      const flash = includeFlash ? grabFlash(M) : null;
      const savedAtMs = await writeSave({
        device: emu.device,
        romSha256: emu.romSha256,
        flash,
        ram: grabRam(M),
        session: grabSession(M),
        emuRtcSeconds: M._tw_rtc_seconds(),
        gapAppliedSeconds: gapAppliedRef.current,
      });
      if (dirty) M._tw_flash_clean();
      if (includeFlash) hasStoredFlashRef.current = true;
      // Cache the just-saved flash so the next open boots from local
      // bytes instead of re-downloading 8 MB. Not awaited: the server
      // save is already durable, and a slow IndexedDB write must not
      // hold the save slot (or the next autosave) hostage.
      if (flash) {
        void cachePutLatestFlash({ romSha256: emu.romSha256, savedAtMs, bytes: flash });
      }
      setLastSavedMs(savedAtMs);
      return true;
    } catch (error) {
      console.warn(`[tamaemu] save (${why}) failed`, error);
      setPhaseNote("Save failed, will retry");
      // Retry soon, not at the next 20 s tick: a transient failure right
      // before close would otherwise lose the session.
      if (saveRetryTimerRef.current !== null) {
        window.clearTimeout(saveRetryTimerRef.current);
      }
      saveRetryTimerRef.current = window.setTimeout(() => {
        saveRetryTimerRef.current = null;
        void saveNow("retry");
      }, 5000);
      return false;
    } finally {
      saveInFlightRef.current = false;
      if (savePendingRef.current) {
        savePendingRef.current = false;
        void saveNow("queued");
      }
    }
  }, []);

  // Boot sequence: core -> ROM -> save -> running. Catch-up ageing runs
  // only when the opt-in catchUp setting is on; otherwise the save
  // resumes exactly where it paused.
  const romKey = !status.data
    ? "pending"
    : status.data.rom
      ? `${status.data.rom.sha256}:${status.data.rom.device}:${bootNonce}`
      : `empty:${bootNonce}`;
  useEffect(() => {
    if (status.isError && !status.data) {
      setPhaseBoth("error", "Could not reach the app storage. Check the connection and retry.");
    }
  }, [status.isError, status.data, setPhaseBoth]);

  useEffect(() => {
    if (!status.data) return;
    if (bootedKeyRef.current === romKey) return;
    bootedKeyRef.current = romKey;
    let cancelled = false;

    (async () => {
      const bootStart = performance.now();
      try {
        setPhaseBoth("loading", "Starting core…");
        setLoadProgress(null);
        const M = await loadCore();
        if (cancelled) return;
        const devices = listDevices(M);
        const rom = status.data?.rom ?? null;
        if (!rom) {
          emuRef.current = { M, device: "", romSha256: "", booted: false };
          setPhaseBoth("empty", `Core ready · ${devices.length} models`);
          return;
        }
        const device = devices.find((d) => d.name === rom.device);
        if (!device) throw new Error(`Unknown device model ${rom.device}.`);

        // Load path, fastest first: a matching save flash is the boot image,
        // so the ROM itself is only fetched when no save exists. bootInfo
        // already carried the save chunk URLs, and the cached flash read
        // started in parallel with it, so repeat opens download nothing
        // but that one metadata call.
        setPhaseBoth("downloading", "Checking save…");
        const saveParts = status.data?.saveParts ?? { flash: [], ram: [], session: [] };
        const save = status.data?.save ?? null;
        const saveMatches =
          save !== null && save.romSha256 === rom.sha256 && save.device === rom.device;
        const partTotal = (refs: { size: number }[]) =>
          refs.reduce((sum, r) => sum + r.size, 0);
        // Incomplete parts (a lost chunk blob) do not brick boot: flash
        // falls back to the ROM, RAM/session to fresh. But a stored save
        // that could not load is never overwritten by autosave; it stays
        // put (with its backup) until a clean load or a restore.
        const flashRefs =
          saveMatches && save && partTotal(saveParts.flash) === save.flashSize
            ? saveParts.flash
            : [];
        const ramRefs =
          saveMatches && save && partTotal(saveParts.ram) === save.ramSize
            ? saveParts.ram
            : [];
        const sessionRefs =
          saveMatches && save && partTotal(saveParts.session) === save.sessionSize
            ? saveParts.session
            : [];
        const flashTotal = partTotal(flashRefs);
        const needRom = flashTotal === 0;
        let unreadableSave = Boolean(
          saveMatches && save && save.flashSize > 0 && flashTotal === 0,
        );
        const totalBytes =
          (needRom ? rom.size : flashTotal) +
          ramRefs.reduce((sum, r) => sum + r.size, 0) +
          sessionRefs.reduce((sum, r) => sum + r.size, 0);
        let doneBytes = 0;
        let lastProgressAt = 0;
        const reportProgress = (delta: number) => {
          doneBytes = Math.max(0, doneBytes + delta);
          const now = performance.now();
          if (now - lastProgressAt >= 100 || doneBytes >= totalBytes) {
            lastProgressAt = now;
            setLoadProgress({ done: Math.min(doneBytes, totalBytes), total: totalBytes });
          }
        };
        setLoadProgress({ done: 0, total: totalBytes });
        let cacheHit = false;
        const downloadTracked = async (refs: typeof flashRefs) => {
          let seen = 0;
          return downloadChunks(refs, (done) => {
            reportProgress(done - seen);
            seen = done;
          });
        };

        const loadRomImage = async (): Promise<Uint8Array> => {
          const key = `rom:${rom.sha256}`;
          const cached = await cacheGet(key, rom.size);
          if (cached) {
            cacheHit = true;
            reportProgress(rom.size);
            return cached;
          }
          setPhaseBoth("downloading", "Loading ROM…");
          const romRead = await withRetry(() => api.romRead({}), {
            attempts: 3,
            baseDelayMs: 500,
          });
          const bytes = await downloadTracked(romRead.chunks);
          const actualSha = await sha256Hex(bytes);
          if (actualSha !== rom.sha256) {
            throw new Error("Stored ROM failed its sha256 check; re-upload it.");
          }
          void cachePut(key, bytes);
          return bytes;
        };

        let bootedFromFlash = !needRom;
        const loadBootImage = async (): Promise<Uint8Array> => {
          if (needRom || !save) return loadRomImage();
          const latest = await (latestFlashRef.current ?? cacheGetLatestFlash());
          if (
            latest &&
            latest.romSha256 === rom.sha256 &&
            latest.savedAtMs === save.savedAtMs &&
            latest.bytes.length === flashTotal
          ) {
            cacheHit = true;
            reportProgress(flashTotal);
            return latest.bytes;
          }
          setPhaseBoth("downloading", "Loading save…");
          try {
            const bytes = await downloadTracked(flashRefs);
            void cachePutLatestFlash({
              romSha256: rom.sha256,
              savedAtMs: save.savedAtMs,
              bytes,
            });
            return bytes;
          } catch (error) {
            // A save that cannot be fetched must not brick the app, and
            // must not be overwritten either: boot the ROM fresh for
            // play with autosave blocked (see unreadableSave).
            console.warn("[tamaemu] save flash download failed, booting ROM", error);
            bootedFromFlash = false;
            unreadableSave = true;
            return loadRomImage();
          }
        };

        const [bootImage, ramBytes, sessionBytes] = await Promise.all([
          loadBootImage(),
          ramRefs.length > 0
            ? downloadTracked(ramRefs).catch(() => null)
            : Promise.resolve(null),
          sessionRefs.length > 0
            ? downloadTracked(sessionRefs).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (cancelled) return;
        const flashBytes = bootedFromFlash ? bootImage : null;
        setLoadProgress(null);

        setPhaseBoth("booting", `Booting ${device.title}…`);
        M._tw_set_awake(1);
        if (!boot(M, rom.device, bootImage, device.romSize)) {
          throw new Error("The core refused to boot this ROM.");
        }
        emuRef.current = { M, device: rom.device, romSha256: rom.sha256, booted: true };
        hasStoredFlashRef.current = flashBytes !== null;
        saveBlockedRef.current = unreadableSave;
        setSaveBlocked(unreadableSave);
        if (unreadableSave) {
          showToast("Save could not load. Autosave paused so it is not overwritten.");
        }
        let restored = false;
        if (bootedFromFlash && sessionBytes) restored = restoreSession(M, sessionBytes);
        if (bootedFromFlash && !restored && ramBytes) restoreRam(M, ramBytes);
        // Session restore can carry a sleeping panel state; re-assert
        // keep-awake after it or the LCD boots black.
        M._tw_set_awake(1);
        M._tw_flash_clean();
        const loadMs = Math.round(performance.now() - bootStart);
        const info = `${cacheHit ? "Cached" : "Downloaded"} load ${(loadMs / 1000).toFixed(1)}s`;
        setLoadInfo(info);
        console.info(`[tamaemu] ${info} (${loadMs} ms, cacheHit=${cacheHit})`);
        (window as unknown as { __tamaemuLoad?: object }).__tamaemuLoad = {
          loadMs,
          cacheHit,
          totalBytes,
        };
        heldRef.current = 0;
        pendingReleaseRef.current = 0;
        setHeldMask(0);
        if (saveMatches && save) setLastSavedMs(save.savedAtMs);
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d", { alpha: false });
        // Run a few frames so the first paint is the game, not a black LCD.
        if (M._tw_stopped() === 0) {
          M._tw_buttons(0);
          for (let i = 0; i < 3; i++) M._tw_run_frame();
        }
        if (ctx) drawFrame(M, ctx);

        // Optional catch-up: fast-forward the emulated clock by the
        // elapsed real time. Off by default, so a normal reopen applies
        // a zero gap and resumes exactly where it paused.
        const gap =
          saveMatches && status.data?.catchUp ? (status.data?.cappedGapSeconds ?? 0) : 0;
        gapAppliedRef.current = 0;
        setGapApplied(0);
        if (gap >= 30 && M._tw_stopped() === 0) {
          setPhaseBoth("catchup");
          skipCatchupRef.current = false;
          const speed = speedUpTo(M, 600);
          // At 600x RTC, one 60 Hz frame ages the pet by speed/60 seconds.
          const totalFrames = Math.ceil(gap / (speed / 60));
          let doneFrames = 0;
          const catchupStart = performance.now();
          setCatchup({ done: 0, total: totalFrames, gap });
          while (
            doneFrames < totalFrames &&
            !cancelled &&
            !skipCatchupRef.current &&
            performance.now() - catchupStart < 120_000
          ) {
            const sliceStart = performance.now();
            while (
              doneFrames < totalFrames &&
              performance.now() - sliceStart < 12 &&
              M._tw_stopped() === 0
            ) {
              M._tw_buttons(0);
              M._tw_run_frame();
              doneFrames++;
            }
            setCatchup({ done: doneFrames, total: totalFrames, gap });
            if (ctx) drawFrame(M, ctx);
            // Never let catch-up hang on a paused rAF in the WebView.
            await new Promise((resolve) => {
              let settled = false;
              const finish = () => {
                if (!settled) {
                  settled = true;
                  resolve(undefined);
                }
              };
              requestAnimationFrame(finish);
              setTimeout(finish, 50);
            });
          }
          M._tw_speed_reset();
          const applied = Math.min(gap, Math.floor(doneFrames * (speed / 60)));
          gapAppliedRef.current = applied;
          setGapApplied(applied);
          setCatchup(null);
          if (cancelled) return;
        }

        M._tw_speed_reset();
        setSpeed(1);
        M._tw_set_awake(1);

        if (M._tw_stopped() === 1) {
          setPhaseBoth("stopped", `CPU stopped, this ROM may not be a ${device.title}`);
        } else {
          setPhaseBoth(
            "running",
            saveMatches
              ? restored
                ? "Save restored"
                : "Flash and RAM restored"
              : "Fresh start",
          );
        }
      } catch (error) {
        if (cancelled) return;
        setLoadProgress(null);
        console.error("[tamaemu] boot failed", error);
        setPhaseBoth("error", error instanceof Error ? error.message : "Boot failed.");
      }
    })();

    return () => {
      cancelled = true;
    };
    // status.data identity changes on refetch; romKey is the real trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [romKey, setPhaseBoth]);

  // 60 Hz emulation loop while running.
  useEffect(() => {
    if (phase !== "running") return;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    let fpsT = last;
    let fpsN = 0;
    const loop = (now: number) => {
      const emu = emuRef.current;
      if (!emu?.booted) return;
      const M = emu.M;
      let dt = now - last;
      last = now;
      if (dt > 250) dt = 250;
      acc += dt;
      let n = 0;
      while (acc >= FRAME_MS && n < 6) {
        acc -= FRAME_MS;
        n++;
      }
      if (acc > FRAME_MS * 6) acc = 0;
      if (n > 0) {
        M._tw_buttons(heldRef.current);
        for (let i = 0; i < n; i++) M._tw_run_frame();
        if (pendingReleaseRef.current) {
          heldRef.current &= ~pendingReleaseRef.current;
          pendingReleaseRef.current = 0;
          setHeldMask(heldRef.current);
        }
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d", { alpha: false });
        if (ctx) drawFrame(M, ctx);
        audioRef.current?.pump(M);
        fpsN += n;
      }
      if (now - fpsT >= 500) {
        setFps(Math.round((fpsN * 1000) / (now - fpsT)));
        setEmuClock(M._tw_rtc_seconds());
        fpsT = now;
        fpsN = 0;
      }
      if (M._tw_stopped() === 1) {
        setPhaseBoth("stopped", "CPU stopped, this ROM may be for another model");
      }
    };
    // rAF drives the loop when the WebView delivers it; a 50 ms timer
    // fallback keeps the pet alive (and the LCD painted) if rAF stalls,
    // which otherwise looks exactly like a hang. The accumulator makes
    // double-driving harmless.
    const rafLoop = (now: number) => {
      raf = requestAnimationFrame(rafLoop);
      loop(now);
    };
    raf = requestAnimationFrame(rafLoop);
    const fallback = window.setInterval(() => loop(performance.now()), 50);
    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(fallback);
    };
  }, [phase, setPhaseBoth]);

  // Autosave every 20 s and on hide.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (phaseRef.current === "running") void saveNow("timer");
    }, AUTOSAVE_MS);
    const onVisibility = () => {
      if (document.hidden) void saveNow("hidden");
    };
    const onPageHide = () => void saveNow("pagehide");
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [saveNow]);

  const press = useCallback((bit: number, tactilePress = true) => {
    if (tactilePress) tactile(18);
    pendingReleaseRef.current &= ~bit;
    heldRef.current |= bit;
    setHeldMask(heldRef.current);
    const emu = emuRef.current;
    if (emu?.booted) {
      if (!audioRef.current) audioRef.current = new EmuAudio();
      audioRef.current.setMuted(muted);
      audioRef.current.start(emu.M);
    }
  }, [muted, tactile]);
  const release = useCallback((bit: number) => {
    pendingReleaseRef.current |= bit;
  }, []);
  const releaseNow = useCallback((bit: number) => {
    pendingReleaseRef.current &= ~bit;
    heldRef.current &= ~bit;
    setHeldMask(heldRef.current);
  }, []);

  // Desktop keyboard: Z/X/C and arrows.
  useEffect(() => {
    const keys: Record<string, number> = {
      KeyZ: 1, ArrowLeft: 1, KeyX: 2, ArrowDown: 2, KeyC: 4, ArrowRight: 4,
    };
    const down = (e: KeyboardEvent) => {
      const bit = keys[e.code];
      if (!bit || e.repeat) return;
      if (e.target instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      e.preventDefault();
      press(bit, false);
    };
    const up = (e: KeyboardEvent) => {
      const bit = keys[e.code];
      if (!bit) return;
      e.preventDefault();
      release(bit);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [press, release]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (!audioRef.current) audioRef.current = new EmuAudio();
    audioRef.current.setMuted(next);
    const emu = emuRef.current;
    if (!next && emu?.booted) audioRef.current.start(emu.M);
  };

  const chooseBorder = (id: string) => {
    setBorderId(id);
    setPickerOpen(false);
    setBorderMutation.mutate(id);
  };

  // Long-press and double-tap shortcuts. Each confirms with a double buzz
  // and a toast so the gesture never feels like it did nothing.
  const cycleBorder = useCallback(() => {
    const index = BORDER_STYLES.findIndex((style) => style.id === border.id);
    const next = BORDER_STYLES[(index + 1) % BORDER_STYLES.length] ?? BORDER_STYLES[0];
    if (!next) return;
    setBorderId(next.id);
    setBorderMutation.mutate(next.id);
    tactile([12, 40, 12]);
    showToast(`Border: ${next.name}`);
    // setBorderMutation identity is stable enough for this shortcut.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [border.id, showToast, tactile]);

  const toggleSpeed = useCallback(() => {
    const emu = emuRef.current;
    if (!emu?.booted || phaseRef.current !== "running") {
      showToast("Speed works while playing");
      return;
    }
    if (speed > 1) {
      emu.M._tw_speed_reset();
      setSpeed(1);
      showToast("Clock 1×");
    } else {
      const reached = speedUpTo(emu.M, FAST_CLOCK);
      setSpeed(reached);
      showToast(`Clock ${reached}×`);
    }
    tactile([12, 40, 12]);
  }, [speed, showToast, tactile]);

  const toggleVibration = useCallback(() => {
    const next = !vibrationRef.current;
    setVibrationChoice(next);
    vibrationRef.current = next;
    setVibrationMutation.mutate(next);
    if (next) buzz([12, 40, 12]);
    showToast(next ? "Vibration on" : "Vibration off");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showToast]);

  const toggleNotifications = useCallback(() => {
    const next = !notificationsOn;
    setNotificationsChoice(next);
    setNotificationsMutation.mutate(next);
    tactile([12, 40, 12]);
    showToast(next ? "Check-ins on" : "Check-ins off");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notificationsOn, showToast, tactile]);

  const toggleCatchUp = useCallback(() => {
    const next = !catchUpOn;
    setCatchUpChoice(next);
    setCatchUpMutation.mutate(next);
    tactile([12, 40, 12]);
    showToast(next ? "Catch-up on" : "Catch-up off");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catchUpOn, showToast, tactile]);

  const saveShortcut = useCallback(() => {
    if (phaseRef.current !== "running") {
      showToast("Nothing to save yet");
      return;
    }
    showToast("Saving…");
    void saveNow("shortcut").then((ok) => {
      tactile(ok ? [12, 40, 12] : 24);
      showToast(ok ? "Saved" : "Save failed, will retry");
    });
  }, [saveNow, showToast, tactile]);

  const startLongPress = useCallback((id: string, action: () => void) => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
    const record = { id, timer: 0, fired: false };
    record.timer = window.setTimeout(() => {
      record.fired = true;
      action();
    }, LONG_PRESS_MS);
    longPressRef.current = record;
  }, []);
  const cancelLongPressTimer = useCallback(() => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
  }, []);
  /** True when the click belongs to a long press that already fired. */
  const consumeLongPress = useCallback((id: string): boolean => {
    const record = longPressRef.current;
    if (record && record.id === id && record.fired) {
      longPressRef.current = null;
      return true;
    }
    return false;
  }, []);

  const statusText = (() => {
    switch (phase) {
      case "loading":
        return "Loading core…";
      case "empty":
        return phaseNote || "No ROM yet";
      case "downloading": {
        if (loadProgress && loadProgress.total > 0) {
          const pct = Math.floor((loadProgress.done / loadProgress.total) * 100);
          return `Loading ${pct}% · ${fmtBytes(loadProgress.done)}/${fmtBytes(loadProgress.total)}`;
        }
        return phaseNote;
      }
      case "booting":
        return phaseNote;
      case "catchup":
        return catchup
          ? `Catching up ${Math.floor((catchup.done / Math.max(1, catchup.total)) * 100)}%`
          : "Catching up…";
      case "running": {
        const parts = [`${fps} fps`, fmtDuration(emuClock)];
        if (speed > 1) parts.push(`${speed}× clock`);
        if (gapApplied >= 60) parts.push(`+${fmtDuration(gapApplied)} away`);
        if (lastSavedMs) parts.push(`saved ${fmtClock(lastSavedMs)}`);
        return parts.join(" · ");
      }
      case "stopped":
        return phaseNote;
      case "error":
        return phaseNote;
    }
  })();

  // The status pill carries the same facts on two 22px lines (the Charm
  // secondary-label floor), so nothing has to shrink to fit one line.
  const statusLines: [string, string] = (() => {
    switch (phase) {
      case "loading":
        return ["Loading core", "Please wait"];
      case "empty":
        return ["No ROM yet", "Send a ROM in chat"];
      case "downloading":
        return loadProgress && loadProgress.total > 0
          ? [
              `Loading ${Math.floor((loadProgress.done / loadProgress.total) * 100)}%`,
              `${fmtBytes(loadProgress.done)} of ${fmtBytes(loadProgress.total)}`,
            ]
          : ["Loading", phaseNote];
      case "booting":
        return [phaseNote, "Please wait"];
      case "catchup":
        return catchup
          ? [
              `Catching up ${Math.floor((catchup.done / Math.max(1, catchup.total)) * 100)}%`,
              `Aging ${fmtDuration(catchup.gap)}`,
            ]
          : ["Catching up", "Please wait"];
      case "running": {
        const first = [`${fps} fps`, fmtDuration(emuClock)];
        if (speed > 1) first.push(`${speed}× clock`);
        const second: string[] = [];
        if (saveBlocked) second.push("Autosave paused, save protected");
        if (gapApplied >= 60) second.push(`+${fmtDuration(gapApplied)} away`);
        second.push(lastSavedMs ? `Saved ${fmtClock(lastSavedMs)}` : "Not saved yet");
        return [first.join(" · "), second.join(" · ")];
      }
      case "stopped":
        return ["CPU stopped", "Wrong model?"];
      case "error":
        return ["Something broke", "Retry below"];
    }
  })();

  // Hint arcs live fully inside the 60px shell border, centered 16px in
  // from the stage edge and curved on the squircle's own corner radius
  // (144 outer, 128 for the arc path), Samsung navigation-hint style.
  // No labels, letters, or icons on them; they brighten while pressed.
  const hintArc = (d: string, active: boolean, dimmed = false) => (
    <>
      <path
        d={d}
        fill="none"
        stroke="rgba(0,0,0,0.28)"
        strokeWidth={active ? 17 : 15}
        strokeLinecap="round"
        style={{ opacity: active ? 0.5 : 0.32, transition: "opacity 160ms ease, stroke-width 160ms ease" }}
      />
      <path
        d={d}
        fill="none"
        stroke="#ffffff"
        strokeWidth={active ? 12 : 10}
        strokeLinecap="round"
        style={{
          opacity: active ? 0.98 : dimmed ? 0.24 : 0.52,
          transition: "opacity 160ms ease, stroke-width 160ms ease",
          filter: active ? "drop-shadow(0 0 7px rgba(255,255,255,0.75))" : undefined,
        }}
      />
    </>
  );

  // Hint touch zones: a main corner/bottom-third zone plus auxiliary
  // border-strip zones over each arc end, so the whole visible arc is
  // tappable while every zone's corners stay inside the squircle.
  const soundHandlers = {
    onPointerDown: () => {
      setPressedHint("sound");
      startLongPress("sound", toggleVibration);
    },
    onPointerUp: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onPointerLeave: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onPointerCancel: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onClick: () => {
      if (consumeLongPress("sound")) return;
      tactile(12);
      toggleMute();
      showToast(muted ? "Sound on" : "Sound off");
    },
  };
  const borderHandlers = {
    onPointerDown: () => {
      setPressedHint("border");
      startLongPress("border", cycleBorder);
    },
    onPointerUp: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onPointerLeave: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onPointerCancel: () => {
      setPressedHint(null);
      cancelLongPressTimer();
    },
    onClick: () => {
      if (consumeLongPress("border")) return;
      tactile(12);
      setPickerOpen(true);
    },
  };
  const zoneStyle = (left: number, top: number, width: number, height: number) =>
    ({
      left,
      top,
      width,
      height,
      zIndex: 5,
      background: "transparent",
      border: "none",
      padding: 0,
      touchAction: "none",
    }) as const;

  const stage = (
    <div
      className="relative overflow-hidden select-none"
      style={{
        width: 480,
        height: 480,
        borderRadius: 144,
        touchAction: "manipulation",
        ...border.shell,
      }}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        // Double-tap the exposed side border strips cycles the border.
        if (e.target !== e.currentTarget) return;
        const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
        const stageX = ((e.clientX - rect.left) / rect.width) * 480;
        const stageY = ((e.clientY - rect.top) / rect.height) * 480;
        if (!((stageX < 60 || stageX > 420) && stageY > 168 && stageY < 320)) return;
        const now = performance.now();
        const last = shellTapRef.current;
        if (
          last &&
          now - last.at < 350 &&
          Math.hypot(e.clientX - last.x, e.clientY - last.y) < 60
        ) {
          shellTapRef.current = null;
          cycleBorder();
        } else {
          shellTapRef.current = { at: now, x: e.clientX, y: e.clientY };
        }
      }}
    >
      {/* Game screen fills everything inside the 60px shell border:
          x60-420, y60-420, a 360px square whose corners stay inside the
          144px squircle. Tap thirds act as A/B/C; holding the screen
          toggles the fast clock. */}
      <div
        className="absolute bg-black overflow-hidden"
        style={{ left: 60, top: 60, width: 360, height: 360, borderRadius: 18 }}
        onPointerDown={(e) => {
          if (phaseRef.current !== "running") return;
          const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
          const third = Math.min(2, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * 3)));
          const bit = [1, 2, 4][third] ?? 2;
          press(bit);
          (e.currentTarget as HTMLDivElement).dataset.bit = String(bit);
          startLongPress("lcd", () => {
            releaseNow(bit);
            toggleSpeed();
          });
        }}
        onPointerUp={(e) => {
          cancelLongPressTimer();
          release(Number((e.currentTarget as HTMLDivElement).dataset.bit ?? 0));
        }}
        onPointerCancel={(e) => {
          cancelLongPressTimer();
          releaseNow(Number((e.currentTarget as HTMLDivElement).dataset.bit ?? 0));
        }}
      >
        <canvas
          ref={canvasRef}
          width={128}
          height={128}
          aria-label="Emulated Tamagotchi screen"
          className="block"
          style={{ width: 360, height: 360, imageRendering: "pixelated", touchAction: "none" }}
        />
        {phase !== "running" && phase !== "stopped" && (
          <div
            className="absolute flex flex-col items-center justify-center text-center"
            style={{ left: 0, top: 0, width: 360, height: 360, background: "#101216", padding: 28 }}
          >
            {phase === "empty" && (
              <>
                <p style={{ color: "#dbb6bd", fontSize: 30, fontWeight: 700, lineHeight: 1.2 }}>
                  No ROM yet
                </p>
                <p style={{ color: "#e8e2e4", fontSize: 27, lineHeight: 1.35, marginTop: 16 }}>
                  Send your ROM dump in chat. I will load it here.
                </p>
                <p style={{ color: "#c9bec2", fontSize: 22, lineHeight: 1.35, marginTop: 16 }}>
                  P's, iD L, iD, Plus Color, 4U+, Hexagontchi.
                </p>
              </>
            )}
            {(phase === "loading" || phase === "downloading" || phase === "booting") && (
              <>
                <p style={{ color: "#dbb6bd", fontSize: 30, fontWeight: 700, lineHeight: 1.2 }}>
                  {phase === "downloading" ? "Loading" : statusText}
                </p>
                {phase === "downloading" && loadProgress && loadProgress.total > 0 ? (
                  <>
                    <p
                      style={{
                        color: "#e8e2e4",
                        fontSize: 22,
                        lineHeight: 1.3,
                        marginTop: 14,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {Math.floor((loadProgress.done / loadProgress.total) * 100)}% ·{" "}
                      {fmtBytes(loadProgress.done)} of {fmtBytes(loadProgress.total)}
                    </p>
                    <div
                      role="progressbar"
                      aria-label="Loading progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.floor((loadProgress.done / loadProgress.total) * 100)}
                      style={{
                        width: 240,
                        height: 11,
                        borderRadius: 6,
                        background: "#2b3038",
                        marginTop: 18,
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          width: `${Math.floor((loadProgress.done / loadProgress.total) * 100)}%`,
                          height: "100%",
                          background: "#dbb6bd",
                          transition: "width 120ms linear",
                        }}
                      />
                    </div>
                  </>
                ) : (
                  phase === "downloading" && (
                    <p style={{ color: "#e8e2e4", fontSize: 22, lineHeight: 1.3, marginTop: 14 }}>{phaseNote}</p>
                  )
                )}
              </>
            )}
            {phase === "catchup" && catchup && (
              <>
                <p style={{ color: "#dbb6bd", fontSize: 30, fontWeight: 700, lineHeight: 1.2 }}>Catching up</p>
                <p style={{ color: "#e8e2e4", fontSize: 27, marginTop: 14, lineHeight: 1.35 }}>
                  Aging {fmtDuration(catchup.gap)} while away…
                </p>
                <div style={{ width: 240, height: 11, borderRadius: 6, background: "#2b3038", marginTop: 18, overflow: "hidden" }}>
                  <div
                    style={{
                      width: `${Math.floor((catchup.done / Math.max(1, catchup.total)) * 100)}%`,
                      height: "100%",
                      background: "#dbb6bd",
                    }}
                  />
                </div>
              </>
            )}
            {phase === "error" && (
              <>
                <p style={{ color: "#f0a3a3", fontSize: 30, fontWeight: 700, lineHeight: 1.2 }}>Something broke</p>
                <p style={{ color: "#e8e2e4", fontSize: 22, marginTop: 14, lineHeight: 1.35 }}>{phaseNote}</p>
              </>
            )}
          </div>
        )}
      </div>

      {/* Catch-up and error primary actions are non-game chrome, so they
          take the native filled role as a Wear EdgeButton-pattern bottom
          action: 384x96 stadium at the 40px bottom shelf, 31px/600. */}
      {(phase === "catchup" || phase === "error") && (
        <button
          type="button"
          className="charm-filled absolute"
          aria-label={phase === "catchup" ? "Skip catch-up" : "Retry booting"}
          onClick={() => {
            if (phase === "catchup") {
              skipCatchupRef.current = true;
            } else {
              bootedKeyRef.current = "";
              setPhaseBoth("loading", "Starting core…");
              void status.refetch();
              setBootNonce((n) => n + 1);
            }
          }}
          style={{
            left: 48,
            top: 344,
            width: 384,
            height: 96,
            background: "#dbb6bd",
            color: "#2a1a1e",
            fontSize: 31,
            fontWeight: 600,
            zIndex: 8,
          }}
        >
          {phase === "catchup" ? "Skip" : "Retry"}
        </button>
      )}

      {/* Camera keep-clear: x176-304, y0-64 stays empty black. */}
      <div
        aria-hidden
        className="absolute bg-black pointer-events-none"
        style={{ left: 176, top: 0, width: 128, height: 64, borderRadius: "0 0 28px 28px", zIndex: 3 }}
      />

      {/* The five hint arcs, all inside the border: top-left Sound,
          top-right Border, bottom-left A, bottom-center B, bottom-right C. */}
      <svg
        aria-hidden
        className="absolute pointer-events-none"
        style={{ left: 0, top: 0, width: 480, height: 480, zIndex: 4 }}
        viewBox="0 0 480 480"
      >
        {hintArc("M20.4,110.9 A128,128 0 0 1 110.9,20.4", pressedHint === "sound", muted)}
        {hintArc("M369.1,20.4 A128,128 0 0 1 459.6,110.9", pressedHint === "border" || pickerOpen)}
        {hintArc("M110.9,459.6 A128,128 0 0 1 20.4,369.1", (heldMask & 1) !== 0)}
        {/* B is a straight bar on the same bottom plane (y=459.6) where
            the A and C corner arcs end, so the three read as one
            continuous hint line along the bottom border. */}
        {hintArc("M188,459.6 L292,459.6", (heldMask & 2) !== 0)}
        {hintArc("M459.6,369.1 A128,128 0 0 1 369.1,459.6", (heldMask & 4) !== 0)}
      </svg>

      {/* Invisible touch zones, far larger than the arcs: whole top
          corners and bottom thirds, inset just enough that their corners
          stay inside the squircle. A tap or a swipe up from an arc both
          start with the same press. */}
      {[
        { left: 44, top: 44, width: 128, height: 124 },
        { left: 16, top: 84, width: 44, height: 56 },
        { left: 84, top: 16, width: 56, height: 44 },
        { left: 28, top: 64, width: 44, height: 76 },
        { left: 64, top: 28, width: 76, height: 44 },
      ].map((zone, i) => (
        <button
          key={`sound-${i}`}
          type="button"
          aria-label={
            i === 0
              ? `${muted ? "Unmute sound" : "Mute sound"}. Long press toggles vibration, currently ${vibrationOn ? "on" : "off"}`
              : undefined
          }
          aria-hidden={i !== 0}
          tabIndex={i === 0 ? undefined : -1}
          {...soundHandlers}
          className="absolute"
          style={zoneStyle(zone.left, zone.top, zone.width, zone.height)}
        />
      ))}
      {[
        { left: 308, top: 44, width: 128, height: 124 },
        { left: 420, top: 84, width: 44, height: 56 },
        { left: 340, top: 16, width: 56, height: 44 },
        { left: 408, top: 64, width: 44, height: 76 },
        { left: 340, top: 28, width: 76, height: 44 },
      ].map((zone, i) => (
        <button
          key={`border-${i}`}
          type="button"
          aria-label={i === 0 ? "Choose shell border. Long press for next border" : undefined}
          aria-hidden={i !== 0}
          tabIndex={i === 0 ? undefined : -1}
          {...borderHandlers}
          className="absolute"
          style={zoneStyle(zone.left, zone.top, zone.width, zone.height)}
        />
      ))}
      {(
        [
          {
            label: "A",
            bit: 1,
            zones: [
              { left: 44, top: 320, width: 116, height: 116 },
              { left: 16, top: 340, width: 44, height: 56 },
              { left: 84, top: 420, width: 56, height: 44 },
              { left: 28, top: 340, width: 44, height: 76 },
              { left: 64, top: 408, width: 76, height: 44 },
            ],
          },
          {
            label: "B",
            bit: 2,
            zones: [{ left: 160, top: 352, width: 160, height: 128 }],
          },
          {
            label: "C",
            bit: 4,
            zones: [
              { left: 320, top: 320, width: 116, height: 116 },
              { left: 420, top: 340, width: 44, height: 56 },
              { left: 340, top: 420, width: 56, height: 44 },
              { left: 408, top: 340, width: 44, height: 76 },
              { left: 340, top: 408, width: 76, height: 44 },
            ],
          },
        ] as const
      ).flatMap((btn) =>
        btn.zones.map((zone, i) => (
          <button
            key={`${btn.label}-${i}`}
            type="button"
            aria-label={i === 0 ? `Button ${btn.label}` : undefined}
            aria-hidden={i !== 0}
            tabIndex={i === 0 ? undefined : -1}
            className="absolute"
            style={zoneStyle(zone.left, zone.top, zone.width, zone.height)}
            onPointerDown={(e) => {
              e.preventDefault();
              try {
                (e.currentTarget as HTMLButtonElement).setPointerCapture(e.pointerId);
              } catch {
                // Capture is best-effort; the press still registers.
              }
              press(btn.bit);
            }}
            onPointerUp={() => release(btn.bit)}
            onPointerCancel={() => releaseNow(btn.bit)}
          />
        )),
      )}

      {/* Invisible camera-area touch zone: the notch itself (x176-304,
          y0-64) plus a comfortable margin below it, between the Sound and
          Border corner zones. The notch stays visually empty black;
          touching here toggles the status pill. */}
      <button
        type="button"
        aria-label={statusPillVisible ? "Hide status" : "Show status"}
        aria-expanded={statusPillVisible}
        onClick={toggleStatusPill}
        className="absolute"
        style={{
          left: 172,
          top: 0,
          width: 136,
          height: 112,
          background: "transparent",
          border: "none",
          padding: 0,
          touchAction: "manipulation",
          zIndex: 6,
        }}
      />

      {/* Minimal status overlay under the camera notch, hidden by default;
          it floats over the game without shrinking it and auto-hides a
          few seconds after the camera area reveals it. Tap hides it,
          long press saves now; battery rides at the right end when the
          device reports it. */}
      {statusPillVisible && (
      <button
        type="button"
        aria-label={`Status: ${statusText}${battery ? `, battery ${Math.round(battery.level * 100)} percent${battery.charging ? ", charging" : ""}` : ""}. Tap to hide, long press to save now`}
        onPointerDown={() => {
          revealStatusPill();
          startLongPress("status", saveShortcut);
        }}
        onPointerUp={cancelLongPressTimer}
        onPointerLeave={cancelLongPressTimer}
        onPointerCancel={cancelLongPressTimer}
        onClick={() => {
          if (consumeLongPress("status")) return;
          tactile(12);
          hideStatusPill();
        }}
        className="charm-status absolute flex items-center overflow-hidden"
        style={{
          left: 48,
          top: 68,
          width: 384,
          height: 96,
          background: "rgba(8,10,12,0.78)",
          color: "#f0dfe3",
          fontSize: 22,
          lineHeight: 1.25,
          fontVariantNumeric: "tabular-nums",
          textAlign: "left",
          padding: "0 32px",
          gap: 14,
          touchAction: "manipulation",
          zIndex: 7,
          animation: "status-pill-in 180ms ease-out",
        }}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="overflow-hidden whitespace-nowrap" style={{ textOverflow: "ellipsis", fontWeight: 700 }}>
            {statusLines[0]}
          </span>
          <span className="overflow-hidden whitespace-nowrap" style={{ textOverflow: "ellipsis" }}>
            {statusLines[1]}
          </span>
        </span>
        {battery && (
          <span
            aria-hidden
            className="flex shrink-0 items-center"
            style={{ gap: 6, color: battery.level <= 0.2 && !battery.charging ? "#f0a3a3" : "#f0dfe3" }}
          >
            <svg width="34" height="18" viewBox="0 0 24 12" fill="none">
              <rect x="0.8" y="0.8" width="19" height="10.4" rx="3" stroke="currentColor" strokeWidth="1.4" />
              <rect
                x="2.4"
                y="2.4"
                width={Math.max(1.5, 15.8 * Math.min(1, battery.level))}
                height="7.2"
                rx="1.6"
                fill="currentColor"
              />
              <path d="M22 4v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              {battery.charging && (
                <path d="M11.5 1.8 8.6 6.4h2.5l-1.1 3.8 3.4-5h-2.6z" fill="#0b0d10" />
              )}
            </svg>
            {Math.round(battery.level * 100)}%
          </span>
        )}
      </button>
      )}

      {/* Shortcut feedback toast, under the status pill. */}
      {toast && (
        <div
          role="status"
          className="absolute text-center pointer-events-none"
          style={{
            left: 48,
            top: statusPillVisible ? 178 : 78,
            width: 384,
            minHeight: 64,
            lineHeight: 1.25,
            borderRadius: 32,
            background: "rgba(8,10,12,0.88)",
            color: "#f4f1f2",
            fontSize: 22,
            fontWeight: 700,
            padding: "14px 24px",
            zIndex: 7,
          }}
        >
          {toast}
        </div>
      )}

      {pickerOpen && (
        <BorderPicker
          currentId={border.id}
          notificationsOn={notificationsOn}
          onToggleNotifications={toggleNotifications}
          catchUpOn={catchUpOn}
          onToggleCatchUp={toggleCatchUp}
          onChoose={chooseBorder}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );

  if (isCharm) {
    return (
      // Stage ground outside the shell is pure AMOLED black, #000000.
      <div
        className="fixed inset-0 overflow-hidden"
        style={{ backgroundColor: "#000000" }}
      >
        <div
          className="absolute"
          style={{
            left: "50%",
            top: "50%",
            width: 480,
            height: 480,
            transform: `translate(-50%, -50%) scale(${scale})`,
          }}
        >
          {stage}
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen text-[var(--text)]"
      style={{ backgroundColor: "#000000" }}
    >
      <main className="mx-auto flex max-w-6xl flex-col items-center gap-6 px-3 py-5 min-[900px]:flex-row min-[900px]:items-start min-[900px]:justify-center">
        <div
          className="relative shrink-0"
          style={{ width: 480 * scale, height: 480 * scale }}
        >
          <div
            className="absolute left-0 top-0"
            style={{ width: 480, height: 480, transform: `scale(${scale})`, transformOrigin: "top left" }}
          >
            {stage}
          </div>
        </div>
        <WidePanel
          status={status.data}
          phase={phase}
          battery={battery}
          vibrationOn={vibrationOn}
          notificationsOn={notificationsOn}
          onToggleNotifications={toggleNotifications}
          catchUpOn={catchUpOn}
          onToggleCatchUp={toggleCatchUp}
          loadInfo={loadInfo}
          onSaveNow={() => void saveNow("manual")}
          onChanged={() => {
            bootedKeyRef.current = "";
            setBootNonce((n) => n + 1);
            void queryClient.invalidateQueries({ queryKey: ["emuStatus"] });
          }}
        />
      </main>
    </div>
  );
}

function BorderPicker(props: {
  currentId: string;
  notificationsOn: boolean;
  onToggleNotifications: () => void;
  catchUpOn: boolean;
  onToggleCatchUp: () => void;
  onChoose: (id: string) => void;
  onClose: () => void;
}) {
  // One border per 112px row (the cross-Charm list-row token) in a
  // scrolling list: at the 22px text floor
  // a seven-across grid would force labels back down to 12px, so the
  // list scrolls instead of the text shrinking.
  return (
    <div
      role="dialog"
      aria-label="Choose shell border"
      className="absolute flex flex-col"
      style={{
        left: 48,
        top: 52,
        width: 384,
        height: 380,
        borderRadius: 28,
        background: "#101216",
        border: "2px solid rgba(219,182,189,0.4)",
        padding: 16,
        zIndex: 8,
      }}
    >
      <div className="flex items-center justify-between" style={{ gap: 14, height: 64 }}>
        <p style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.2, color: "#f4f1f2" }}>
          Shell border
        </p>
        <button
          type="button"
          className="charm-icon flex items-center justify-center"
          aria-label="Close border picker"
          onClick={props.onClose}
          style={{
            width: 64,
            height: 64,
            flexShrink: 0,
            background: "#2b3038",
            color: "#dbb6bd",
          }}
        >
          <svg aria-hidden width="30" height="30" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 5l14 14M19 5L5 19"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
      <button
        type="button"
        aria-label={`Toggle check-in notifications, currently ${props.notificationsOn ? "on" : "off"}`}
        aria-pressed={props.notificationsOn}
        onClick={props.onToggleNotifications}
        className="charm-compact flex items-center justify-between"
        style={{
          height: 64,
          flexShrink: 0,
          marginTop: 14,
          padding: "0 24px",
          background: props.notificationsOn ? "#dbb6bd" : "#2b3038",
          color: props.notificationsOn ? "#2a1a1e" : "#e8e2e4",
          fontSize: 24,
          fontWeight: 600,
          lineHeight: 1.2,
        }}
      >
        <span>Check-ins</span>
        <span>{props.notificationsOn ? "On" : "Off"}</span>
      </button>
      <button
        type="button"
        aria-label={`Toggle catch-up loading, currently ${props.catchUpOn ? "on" : "off"}`}
        aria-pressed={props.catchUpOn}
        onClick={props.onToggleCatchUp}
        className="charm-compact flex items-center justify-between"
        style={{
          height: 64,
          flexShrink: 0,
          marginTop: 14,
          padding: "0 24px",
          background: props.catchUpOn ? "#dbb6bd" : "#2b3038",
          color: props.catchUpOn ? "#2a1a1e" : "#e8e2e4",
          fontSize: 24,
          fontWeight: 600,
          lineHeight: 1.2,
        }}
      >
        <span>Catch-up</span>
        <span>{props.catchUpOn ? "On" : "Off"}</span>
      </button>
      <div
        className="flex flex-col overflow-y-auto"
        style={{
          gap: 14,
          marginTop: 14,
          paddingRight: 4,
          touchAction: "pan-y",
          flex: 1,
          minHeight: 0,
        }}
      >
        {BORDER_STYLES.map((style) => {
          const selected = style.id === props.currentId;
          return (
            <button
              key={style.id}
              type="button"
              aria-label={`Border ${style.name}${selected ? " (selected)" : ""}`}
              aria-pressed={selected}
              onClick={() => props.onChoose(style.id)}
              className="charm-row flex items-center text-left"
              style={{
                height: 112,
                flexShrink: 0,
                gap: 16,
                padding: "16px 20px",
                background: selected ? "rgba(219,182,189,0.18)" : "#1a1e24",
                outline: selected ? "3px solid #dbb6bd" : "1px solid rgba(255,255,255,0.14)",
              }}
            >
              <span
                aria-hidden
                className="relative block shrink-0 overflow-hidden"
                style={{
                  width: 68,
                  height: 68,
                  borderRadius: 22,
                  ...style.shell,
                }}
              >
                <span
                  className="absolute bg-black"
                  style={{ left: 17, top: 17, width: 34, height: 34, borderRadius: 8 }}
                />
              </span>
              <span className="flex min-w-0 flex-col">
                <span
                  style={{
                    fontSize: 24,
                    lineHeight: 1.2,
                    color: selected ? "#dbb6bd" : "#f4f1f2",
                    fontWeight: selected ? 600 : 500,
                  }}
                >
                  {style.name}
                </span>
                {selected && (
                  <span style={{ fontSize: 22, lineHeight: 1.25, color: "#c9bec2" }}>
                    Selected
                  </span>
                )}
              </span>
            </button>
          );
        })}
        <p style={{ fontSize: 22, color: "#e8e2e4", lineHeight: 1.35, marginTop: 4 }}>
          Hints: Sound top left, Border top right, A, B, C along the
          bottom. By default she pauses when closed and resumes where
          she left off. Catch-up ages her by the time away on reopen;
          Check-ins ping between opens, quiet 10 PM to 7 AM. Both are
          optional and off unless you turn them on.
        </p>
        <p style={{ fontSize: 22, color: "#c9bec2", lineHeight: 1.35 }}>
          Core: not bundled; vendor maragotchi TamaEmu (GPL-3.0) separately. Border picker inspired by
          Tamacube (borders there by Kip).
        </p>
      </div>
    </div>
  );
}

interface StatusData {
  rom: {
    name: string;
    device: string;
    deviceTitle: string;
    size: number;
    sha256: string;
    storedAtMs: number;
    sizeMatchesDevice: boolean;
    sizeCandidateDevices: string[];
  } | null;
  save: {
    device: string;
    flashSize: number;
    ramSize: number;
    sessionSize: number;
    gapAppliedSeconds: number;
    savedAtMs: number;
  } | null;
  saveBackup: {
    save: { savedAtMs: number; flashSize: number };
    backedUpAtMs: number;
  } | null;
  staleUploads: number;
  devices: { name: string; title: string; romSize: number }[];
}

function WidePanel(props: {
  status: StatusData | undefined;
  phase: Phase;
  battery: BatteryState | null;
  vibrationOn: boolean;
  notificationsOn: boolean;
  onToggleNotifications: () => void;
  catchUpOn: boolean;
  onToggleCatchUp: () => void;
  loadInfo: string;
  onSaveNow: () => void;
  onChanged: () => void;
}) {
  const [device, setDevice] = useState("4u-plain");
  const [romFile, setRomFile] = useState<File | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // Destructive actions take two taps: the first arms, the second runs.
  const [confirming, setConfirming] = useState<"save" | "rom" | null>(null);
  const devices = props.status?.devices ?? [];
  const rom = props.status?.rom ?? null;
  const save = props.status?.save ?? null;

  const guessDevice = (size: number) =>
    devices.find((d) => d.romSize === size)?.name ?? device;

  const upload = async () => {
    if (!romFile) {
      setNote("Pick a ROM file first.");
      return;
    }
    setBusy(true);
    setNote("Uploading…");
    try {
      const bytes = new Uint8Array(await romFile.arrayBuffer());
      await uploadRom(romFile.name, device, bytes, (done, total) =>
        setNote(`Uploading ${Math.floor((done / total) * 100)}%…`),
      );
      setNote("ROM stored. Booting…");
      props.onChanged();
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Upload failed.");
    } finally {
      setBusy(false);
    }
  };

  const exportSaveFile = async () => {
    setBusy(true);
    try {
      const manifest = await api.saveExport({});
      if (!manifest.save) {
        setNote("No save to export yet.");
        return;
      }
      const parts: Record<string, string> = {};
      for (const part of manifest.parts) {
        if (part.chunks.length > 0) {
          parts[part.part] = encodeBase64(await downloadChunks(part.chunks));
        }
      }
      const payload = {
        format: manifest.format,
        device: manifest.save.device,
        romSha256: manifest.save.romSha256,
        emuRtcSeconds: manifest.save.emuRtcSeconds,
        savedAtMs: manifest.save.savedAtMs,
        parts,
      };
      const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "tamaemu-save.json";
      a.click();
      URL.revokeObjectURL(url);
      setNote("Save exported.");
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Export failed.");
    } finally {
      setBusy(false);
    }
  };

  const importSaveFile = async (file: File) => {
    setBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as {
        format?: string;
        device?: string;
        romSha256?: string;
        emuRtcSeconds?: number;
        savedAtMs?: number;
        parts?: Record<string, string>;
      };
      if (parsed.format !== "tamaemu-save/1" || !parsed.device || !parsed.romSha256 || !parsed.parts?.flash) {
        throw new Error("That file is not a TamaEmu save export.");
      }
      await importSave({
        device: parsed.device,
        romSha256: parsed.romSha256,
        flash: decodeBase64(parsed.parts.flash),
        ram: parsed.parts.ram ? decodeBase64(parsed.parts.ram) : new Uint8Array(0),
        session: parsed.parts.session ? decodeBase64(parsed.parts.session) : null,
        emuRtcSeconds: parsed.emuRtcSeconds ?? 0,
        gapAppliedSeconds: 0,
        ...(parsed.savedAtMs !== undefined ? { savedAtMs: parsed.savedAtMs } : {}),
      });
      setNote("Save imported. Rebooting…");
      props.onChanged();
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Import failed.");
    } finally {
      setBusy(false);
    }
  };

  const btn =
    "inline-flex h-11 items-center justify-center rounded-full bg-[#2b3038] px-5 text-sm font-semibold text-[#dbb6bd] disabled:opacity-50";
  const primaryBtn =
    "inline-flex h-11 items-center justify-center rounded-full bg-[#dbb6bd] px-5 text-sm font-semibold text-[#2a1a1e] disabled:opacity-50";

  return (
    <section className="w-full max-w-md rounded-3xl bg-[var(--surface)] p-5" aria-label="Emulator controls">
      <h2 className="text-lg font-bold">TamaEmu</h2>
      <div className="mt-3 space-y-1 text-sm text-[var(--dim)]">
        {rom ? (
          <>
            <p>
              ROM: <span className="text-[var(--text)]">{rom.name}</span> · {rom.deviceTitle} ·{" "}
              {fmtBytes(rom.size)}
            </p>
            {!rom.sizeMatchesDevice && (
              <p>
                Size does not match {rom.deviceTitle}; size-matched models:{" "}
                {rom.sizeCandidateDevices.join(", ") || "none"}. The core pads or truncates.
              </p>
            )}
            <p>Stored {new Date(rom.storedAtMs).toLocaleString()}</p>
          </>
        ) : (
          <p>
            No ROM stored. On the Charm there is no file picker: send your ROM dump in chat and
            it will be loaded through the app's actions. Here you can also pick the file directly.
          </p>
        )}
        {save ? (
          <p>
            Save: {new Date(save.savedAtMs).toLocaleString()} · flash {fmtBytes(save.flashSize)} ·
            RAM {fmtBytes(save.ramSize)} · session {fmtBytes(save.sessionSize)}
            {save.gapAppliedSeconds >= 60
              ? ` · last catch-up aged ${fmtDuration(save.gapAppliedSeconds)}`
              : ""}
          </p>
        ) : (
          <p>No save yet. Autosave runs every 20 seconds while playing and on hide.</p>
        )}
        {props.status?.saveBackup && (
          <p>
            Backup save: {new Date(props.status.saveBackup.save.savedAtMs).toLocaleString()} ·
            flash {fmtBytes(props.status.saveBackup.save.flashSize)}. Every save and delete
            snapshots the previous save here first; restoring swaps the two, so it is reversible.
          </p>
        )}
        {(props.status?.staleUploads ?? 0) > 0 && (
          <p>
            {props.status?.staleUploads} stale upload(s) staged over a day ago; they are swept
            automatically on the next upload.
          </p>
        )}
        <p>State: {props.phase}</p>
        {props.loadInfo && <p>Last boot: {props.loadInfo}</p>}
        <p>
          Vibration: {props.vibrationOn ? "on" : "off"} · Catch-up loading:{" "}
          {props.catchUpOn ? "on" : "off (pauses on close, resumes on open)"} ·
          Check-in notifications:{" "}
          {props.notificationsOn ? "on (quiet 10:00 PM to 7:00 AM)" : "off"}
          {props.battery
            ? ` · Battery: ${Math.round(props.battery.level * 100)}%${props.battery.charging ? " (charging)" : ""}`
            : ""}
        </p>
        <p>
          Controls are unlabeled hint arcs inside the shell border: Sound
          top left, Border top right, A/B/C along the bottom, with touch
          zones covering the whole corners and bottom thirds. Shortcuts:
          hold the screen for the fast clock, tap the camera area to show
          the status pill (it hides itself after a few seconds, tap it or
          the camera area to hide it sooner), hold the pill to save now,
          hold the Sound hint to toggle vibration, double-tap the side
          border or hold the Border hint for the next border. A/B/C and
          screen taps buzz. By default she pauses when the Space closes
          and resumes exactly where she left off when it opens. The
          optional background mode is off unless turned on: catch-up
          loading ages her by the time away on reopen, and check-in
          notifications estimate from time since the last save and ping
          when she likely wants care.
        </p>
      </div>

      <div className="mt-5 space-y-[14px]">
        <label className="block text-sm font-semibold" htmlFor="rom-file">
          ROM file (your own dump)
        </label>
        <input
          id="rom-file"
          type="file"
          aria-label="ROM file"
          className="block w-full text-sm"
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            setRomFile(file);
            if (file) setDevice(guessDevice(file.size));
          }}
        />
        <label className="block text-sm font-semibold" htmlFor="rom-device">
          Model
        </label>
        <select
          id="rom-device"
          aria-label="Tamagotchi model"
          className="h-11 w-full rounded-full bg-[#2b3038] px-4 text-sm"
          value={device}
          onChange={(e) => setDevice(e.target.value)}
        >
          {devices.map((d) => (
            <option key={d.name} value={d.name}>
              {d.title} · {fmtBytes(d.romSize)}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-[14px]">
          <button type="button" className={primaryBtn} disabled={busy || !romFile} onClick={() => void upload()}>
            Store ROM
          </button>
          <button type="button" className={btn} disabled={busy || props.phase !== "running"} onClick={props.onSaveNow}>
            Save now
          </button>
          <button
            type="button"
            className={btn}
            aria-pressed={props.notificationsOn}
            onClick={props.onToggleNotifications}
          >
            Notifications {props.notificationsOn ? "on" : "off"}
          </button>
          <button
            type="button"
            className={btn}
            aria-pressed={props.catchUpOn}
            onClick={props.onToggleCatchUp}
          >
            Catch-up {props.catchUpOn ? "on" : "off"}
          </button>
          <button type="button" className={btn} disabled={busy || !save} onClick={() => void exportSaveFile()}>
            Export save
          </button>
          <label className={`${btn} cursor-pointer`}>
            Import save
            <input
              type="file"
              accept="application/json,.json"
              aria-label="Import save file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void importSaveFile(file);
                e.target.value = "";
              }}
            />
          </label>
        </div>
        <div className="flex flex-wrap gap-[14px]">
          <button
            type="button"
            className={btn}
            disabled={busy || !props.status?.saveBackup}
            onClick={() => {
              setBusy(true);
              api
                .restoreSaveBackup({})
                .then(() => {
                  setNote("Backup save restored. Rebooting…");
                  props.onChanged();
                })
                .catch((error: unknown) =>
                  setNote(error instanceof Error ? error.message : "Restore failed."),
                )
                .finally(() => setBusy(false));
            }}
          >
            Restore backup save
          </button>
          <button
            type="button"
            className={btn}
            disabled={busy || !save}
            onClick={() => {
              if (confirming !== "save") {
                setConfirming("save");
                setNote("Tap Delete save again to confirm. It moves to the backup slot.");
                return;
              }
              setConfirming(null);
              setBusy(true);
              api
                .saveDelete({})
                .then(() => {
                  setNote("Save deleted (recoverable from the backup slot).");
                  props.onChanged();
                })
                .catch(() => setNote("Delete failed."))
                .finally(() => setBusy(false));
            }}
          >
            {confirming === "save" ? "Confirm delete save" : "Delete save"}
          </button>
          <button
            type="button"
            className={btn}
            disabled={busy || !rom}
            onClick={() => {
              if (confirming !== "rom") {
                setConfirming("rom");
                setNote("Tap Delete ROM again to confirm. The save moves to the backup slot.");
                return;
              }
              setConfirming(null);
              setBusy(true);
              api
                .romDelete({})
                .then(() => {
                  setNote("ROM deleted; save kept in the backup slot.");
                  props.onChanged();
                })
                .catch(() => setNote("Delete failed."))
                .finally(() => setBusy(false));
            }}
          >
            {confirming === "rom" ? "Confirm delete ROM" : "Delete ROM"}
          </button>
        </div>
        {note && (
          <p role="status" className="text-sm text-[#dbb6bd]">
            {note}
          </p>
        )}
      </div>

      <div className="mt-6 space-y-2 text-xs leading-relaxed text-[var(--dim)]">
        <p>
          Emulator core: not bundled in this repository. Vendor TamaEmu by maragotchi
          (GPL-3.0) separately, with its source and license. Upstream:{" "}
          <a className="underline" href="https://github.com/maragotchi/tamaemu-web" target="_blank" rel="noreferrer">
            github.com/maragotchi/tamaemu-web
          </a>
          . No ROM or firmware is bundled; bring your own dump.
        </p>
        <p>
          Border picker inspired by Tamacube (borders there credited to Kip), measured against
          its 480px border template; patterns are original. Shell silhouette echoes Squalius's
          Tamacube case on Printables. Keyboard: Z, X, C or arrow keys.
        </p>
      </div>
    </section>
  );
}
