# TamaEmu for Muse Charm

A Tamagotchi emulator **shell** as a Muse Space, built for the Muse
Charm: a 2 inch, 480x480, touch-only device with rounded corners and a
camera notch. The shell frames a square game screen in a selectable
border, with label-free hint-arc controls inside the border (Sound and
Border in the top corners, A, B, C along the bottom, B as a straight bar
aligned with the A and C arcs), a status/battery pill hidden until you
touch the camera area, vibration, long-press shortcuts, and a wide
(phone/desktop) layout with management controls and keyboard input.

## What is NOT in this repository

**No emulator is bundled.** There is no emulator core here in any form:
no WebAssembly binary, no JS glue, no C source, and no encoded blob of
any of those. **No ROM is bundled either**, and no save data. The app
starts empty. Until you vendor a core (below) and supply your own ROM
dump, `loadCore()` fails with a clear "no emulator core bundled" message
and the shell shows its empty/error state. That is deliberate: the core
this shell was built against is GPL-3.0, and ROMs are the owner's own
dumps, so neither is redistributed here.

What you do get is the complete shell: UI, server actions, database
schema and migrations, chunked ROM/save transfer, IndexedDB caching,
tests, and a documented core interface
(`client/src/emu/core-interface.ts`) with a stub loader
(`client/src/emu/core.ts`) so the shell compiles and starts empty
without a core.

## Bring your own ROM

The ROM and save live in the Space backend (blob storage, chunked),
never in browser storage and never in this repo. Load a ROM by sending
your own dump to your Muse in chat and having it stored through the
agent actions (`romUploadBegin` / `romUploadChunk` / `romUploadCommit`,
512 KiB base64 chunks), or use the file picker in the wide layout, which
uses the same chunked path. File pickers do not work in the Charm
WebView, so there is no upload control in the Charm UI; the empty state
tells you to send the ROM in chat. The device model is chosen/stored at
upload (size alone is ambiguous across the 4 MiB models; the 8 MiB
model is unambiguous), and small header/trailer size differences are
tolerated. One ROM and one save slot.

## Vendoring the emulator core

The shell expects a core matching `TamaemuModule` in
`client/src/emu/core-interface.ts`: device catalog, boot from a flash
image, 60 Hz frame stepping, A/B/C button mask, 128x128 RGBA
framebuffer, mutable flash + RAM + opaque session snapshot, an RTC
speed ladder up to 600x, and tone-sample pull for WebAudio.

The upstream core this was built against is **TamaEmu by maragotchi**
(the browser sibling of the Tamacube ESP32-S3 firmware project):

- Upstream: https://github.com/maragotchi/tamaemu-web
- License: **GNU General Public License v3.0**. The core is not included
  here, so its license text is not either; get both from upstream.

To vendor it yourself:

1. Clone upstream and take its prebuilt web build (the Emscripten
   module: a `.wasm` binary plus its JS glue), or build it from the C
   source with Emscripten following upstream's build script.
2. Keep the corresponding C source and the GPL-3.0 license text with
   your copy, with attribution to maragotchi. If you distribute a build
   that includes the core, the combined work carries GPL-3.0
   obligations (source availability, license, notices). The MIT license
   on this shell does not relicense the core.
3. Implement `instantiateCore()` in `client/src/emu/core.ts` (marked
   `TODO(vendor)`): instantiate the module with the binary bytes fed
   through its `instantiateWasm` hook so the core makes no runtime
   fetch, race it against a 10 second timeout, and propagate
   instantiation errors. Keep the existing retry/cache behavior in
   `loadCore()`: one automatic second attempt, and a failure clears the
   cache so a manual Retry really retries. Nothing else in the shell
   needs to change; the helpers in `core.ts` already speak the
   interface.
4. Keep the in-app attribution line (core name, author, GPL-3.0,
   upstream link) in the border picker and wide panel.

No Bandai artwork, wordmarks, ROM, or firmware are included in this
shell, and none should be added. Border patterns are original CSS/SVG,
inspired by the Tamacube border picker (borders there credited to Kip)
and measured against its 480px border template.

## Behavior

- **Pause on close, resume on open, by default.** Like a normal Space:
  autosave periodically (every 20 seconds when dirty) and on
  pause/hide, restore flash + RAM + session on reopen exactly where you
  left off. No ageing while closed, no background automation.
- **Opt-in catch-up loading.** Turn on Catch-up (border picker or wide
  panel) and reopening fast-forwards the emulated clock by the elapsed
  real time, capped at 7 days, in time-sliced chunks with progress and
  a Skip button, then restores 1x.
- **Opt-in background check-ins.** Turn on Check-ins and an external
  hourly checker (a scheduled task you create; none is bundled or
  enabled) can call `notificationCheck` and message you as if the pet
  were alive in the background, respecting quiet hours (default
  10:00 PM to 7:00 AM, timezone configurable in settings; the shipped
  default timezone is America/New_York, change it in
  `server/src/actions.ts` or via `setNotifications`). Needs are honest
  estimates from elapsed time since the last save plus local time of
  day; real hunger/happiness live inside the opaque flash save and are
  not readable, and the response says so. Dedupe is via
  `markNotified` after actually sending.
- **Fast, retrying load.** Boot is one `bootInfo` round trip; when a
  save exists the app boots from the save flash and skips downloading
  the ROM. Chunk downloads run 8-way parallel with byte progress, 3
  attempts per chunk and a stall timeout. The verified ROM and latest
  save flash are cached in IndexedDB (keyed by sha256 / save time), so
  warm opens skip the download; the ROM hash is checked on first
  download only. Autosave uploads are parallelized, queue instead of
  dropping while one is in flight, and retry after failure.
- **Save safety.** ROM/save commits and deletes are single atomic DB
  batches; old blobs are deleted only after the batch lands and only
  when unreferenced. Before every save commit/delete and ROM
  replace/delete, the previous save is snapshotted into a backup slot;
  `restoreSaveBackup` swaps current and backup, so it is reversible.
  Commits are idempotent (a committed-marker row), so a lost response
  retries safely. A stored save that cannot load boots the ROM for play
  with autosave blocked, so it is never overwritten. Stale staged
  uploads (over a day) are swept.
- **Owner gating.** Every action is owner-only: verified non-owner
  viewers are refused; internal no-viewer lanes (the owner's agent in
  chat, a scheduled checker) are allowed, which is what makes
  chat-based ROM loading and the optional check-in automation work.
- **Controls.** Hint arcs brighten/glow while pressed and buzz
  (vibration toggle: long-press Sound). Long-press shortcuts (650 ms):
  screen toggles 1x/10x clock, status pill saves now, Sound toggles
  vibration, Border cycles border; double-tap the side border also
  cycles. Screen tap thirds act as A/B/C. Wide layout: keyboard Z, X, C
  or arrow keys, file picker, save export/import, two-tap-confirm
  deletes, backup restore.

## Architecture

A TypeScript Muse Space: React client, typed server actions, Drizzle
schema over SQLite, binaries in blob storage.

- `client/src/App.tsx`: the whole UI (Charm 480x480 stage, JS-scaled;
  wide layout above Charm width).
- `client/src/borders.ts`: border styles (including AMOLED Black).
- `client/src/transfer.ts`: chunked upload/download with retry,
  progress, sha256.
- `client/src/cache.ts`: IndexedDB cache for ROM and save flash.
- `client/src/retry.ts`: backoff helper used by load and transfer.
- `client/src/spaceTarget.ts`: stamps the device target (charm/tv) on
  `<html>`; Charm styling sits behind the `charm:` variant.
- `client/src/emu/core-interface.ts`: the expected core API (types
  only, no core).
- `client/src/emu/core.ts`: stub loader plus generic shell glue
  (boot, flash/RAM/session grab and restore, frame draw, WebAudio
  pump with master gain 0.45, created on first touch, mutable).
- `server/src/actions.ts`: 28 actions. Status/boot (`emuStatus`,
  `bootInfo`); settings (`setBorder`, `setVibration`, `setCatchUp`);
  notifications (`notificationSettings`, `setNotifications`,
  `notificationCheck`, `markNotified`); ROM (`romUploadBegin`,
  `romUploadChunk`, `romUploadCommit`, `romDelete`, `romRead`,
  `romDownloadChunk`); save (`saveWriteBegin`, `saveWriteChunk`,
  `saveWriteCommit`, `saveImportBegin`, `saveImportChunk`,
  `saveImportCommit`, `saveRead`, `saveDelete`, `restoreSaveBackup`,
  `saveExport`, `saveExportChunk`); housekeeping (`uploadsCleanup`,
  `uploadAbort`).
- `server/src/schema.ts` + `drizzle/`: `rom` + `rom_chunks`,
  `save_state` + `save_chunks` (flash/ram/session parts), `uploads` +
  `upload_chunks` staging, `backup_chunks`, `settings`. Bytes live in
  blobs, one per 512 KiB chunk; rows carry metadata and chunk keys
  only, never base64.
- `server/src/logic.ts`: pure helpers (chunk math, size match, quiet
  hours, owner gate, unreferenced-blob selection, stale uploads),
  covered by `tests/logic.test.ts` (`bun test`).

Time semantics: `saved_at` is a server epoch-ms instant; the elapsed
gap is computed server-side and returned with the save so catch-up is
deterministic. Emulated RTC seconds are stored alongside for status.

## Recreating the Space

1. Create a TypeScript Muse Space and copy this tree in. `space.json`
   carries the name, entry, and targets (mobile, desktop, charm).
2. Dependencies are in `package.json`. `@hatch/space-sdk` is provided
   by the Muse platform (the `file:./vendor/space-sdk.tgz` path is a
   placeholder for the platform-supplied SDK tarball; inside Muse the
   builder installs the recorded package set). The rest are public npm
   packages (React, TanStack Query, Drizzle, Zod, Tailwind).
3. Apply the Drizzle migrations in `drizzle/` in order.
4. Vendor an emulator core as described above, or ship the shell as-is
   and let it start empty with the no-core message.
5. Build through the Muse web-artifact tools; do not hand-edit build
   output. Run `bun test` for the logic tests and the typecheck script
   in `package.json`.
6. Supply your own ROM via chat actions or the wide-layout picker.
   Optionally enable Catch-up and Check-ins and create an hourly
   scheduled checker that calls `notificationCheck`, sends at most one
   message when `shouldNotify` is true, then calls `markNotified`.
   Both are off by default and nothing runs in the background until
   you set that up.

## Known limits

- No emulator core and no ROM are bundled (see above); without
  vendoring a core the shell cannot run a game.
- Older monochrome models (for example the original P1 generation via
  a TamaLIB-style core) are not included; the interface targets the
  color models the upstream web core supports (P's, iD L, iD,
  iD Melody, 4U+, 4U, +Color, +Color Hexa).
- One ROM and one save slot; no library or slot picker.
- DLC, link, and NFC features of the upstream core are out of scope.
- Check-in needs are elapsed-time estimates, not readings from the
  save; the emulated RTC has no wall-clock epoch.
- On-device confirmation (real Charm load timing, audio, vibration,
  hint-arc feel) needs a photo/test on actual hardware; the layout is
  verified against the 480x480 squircle geometry in simulation.

## License

Shell code in this repository: MIT (see `LICENSE`). The upstream
emulator core is GPL-3.0 and is **not** included; see `NOTICE.md`.
Tamagotchi is a trademark of Bandai; this is an unofficial shell with
no Bandai artwork or assets.
