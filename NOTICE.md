# Notice and attribution

## No emulator core is included

This repository contains a shell only. It bundles **no emulator core in
any form**: no WebAssembly binary, no JS glue, no C source, and no
encoded blob of any of those. It also bundles **no ROM, no firmware,
and no save data**. The app starts empty and runs only a ROM the owner
supplies, on a core the owner vendors separately.

## Upstream core (not included, GPL-3.0)

The shell's core interface (`client/src/emu/core-interface.ts`) matches
**TamaEmu by maragotchi**, the browser sibling of the Tamacube project:

- Upstream: https://github.com/maragotchi/tamaemu-web
- License: GNU General Public License v3.0

Because the core is not present here, the GPL-3.0 license text is not
included in this repository; obtain it from upstream along with the
core. If you vendor the core and distribute the combined work, you must
comply with GPL-3.0 for that work: keep the corresponding source
available, include the license text, and preserve attribution and
notices. The MIT license on this shell (see `LICENSE`) covers the
shell code only and does not relicense the core.

Keep the in-app attribution (core name, maragotchi, GPL-3.0, upstream
link) in the border picker and wide panel when you vendor a core.

## Other credits

- Border styles are original CSS/SVG patterns drawn for this app,
  inspired by the Tamacube border picker (borders there credited to
  Kip) and measured against Tamacube's 480px border template geometry.
  No Tamacube code or assets are included.
- The shell silhouette echoes the Tamacube physical case by Squalius
  (Printables); no model geometry is copied.
- Tamagotchi is a trademark of Bandai. This is an unofficial shell; no
  Bandai artwork, wordmarks, ROM, or firmware are included.
