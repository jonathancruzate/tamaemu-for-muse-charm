// Shell border styles: original CSS/SVG patterns drawn for this app,
// inspired by the Tamacube border picker (borders there credited to Kip)
// and measured against Tamacube's 480px border template (48px clear frame
// around a 384px game square). On Charm the A/B/C buttons and status live
// inside the safe box, so the LCD is smaller and the pattern band widens;
// pattern scale is keyed to that 48px frame. No Bandai artwork or wordmarks.

import type { CSSProperties } from "react";

export interface BorderStyle {
  id: string;
  name: string;
  /** Background of the whole 480 shell. */
  shell: CSSProperties;
  /** Background of the frame ring around the LCD. */
  frame: CSSProperties;
  /** Optional wordmark shown on the frame's bottom strip. */
  wordmark?: { text: string; color: string };
  /** Accent dots row on the frame's bottom strip. */
  accentDots?: string[];
}

function svgPattern(svg: string, size: number): CSSProperties {
  return {
    backgroundImage: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
    backgroundSize: `${size}px ${size}px`,
  };
}

const ninetiesSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
<rect width="96" height="96" fill="#fdf6ec"/>
<path d="M14 10l3.5 7 7.5 1-5.5 5.2 1.4 7.5L14 27l-6.9 3.7L8.5 23.2 3 18l7.5-1z" fill="#f2b705"/>
<circle cx="70" cy="18" r="9" fill="#ef6aa5"/>
<circle cx="70" cy="18" r="4" fill="#fdf6ec"/>
<path d="M8 58q8-10 16 0t16 0 16 0" fill="none" stroke="#2aa7a0" stroke-width="5" stroke-linecap="round"/>
<path d="M66 44l12 20H54z" fill="#5b8def"/>
<rect x="12" y="76" width="18" height="10" rx="5" fill="#ef6aa5" transform="rotate(-14 21 81)"/>
<circle cx="84" cy="80" r="6" fill="#2aa7a0"/>
<path d="M44 66l2.4 4.8 5.3.8-3.8 3.7.9 5.3-4.8-2.5-4.8 2.5.9-5.3-3.8-3.7 5.3-.8z" fill="#f2784b"/>
<circle cx="36" cy="40" r="3.5" fill="#5b8def"/>
<circle cx="90" cy="38" r="3" fill="#f2b705"/>
</svg>`;

const glitterSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
<rect width="120" height="120" fill="#1d4fa3"/>
<path d="M-10 118a34 34 0 0 1 68 0" fill="none" stroke="#ef6aa5" stroke-width="7"/>
<path d="M-2 118a26 26 0 0 1 52 0" fill="none" stroke="#f2b705" stroke-width="7"/>
<path d="M6 118a18 18 0 0 1 36 0" fill="none" stroke="#57c785" stroke-width="7"/>
<path d="M78 26a30 30 0 0 1 52 14" fill="none" stroke="#ef6aa5" stroke-width="6"/>
<path d="M84 30a22 22 0 0 1 38 10" fill="none" stroke="#f2b705" stroke-width="6"/>
<g fill="#ffffff">
<circle cx="18" cy="20" r="1.8"/><circle cx="46" cy="12" r="1.3"/><circle cx="72" cy="34" r="1.6"/>
<circle cx="102" cy="66" r="1.8"/><circle cx="30" cy="52" r="1.4"/><circle cx="88" cy="92" r="1.5"/>
<circle cx="58" cy="72" r="1.2"/><circle cx="12" cy="88" r="1.6"/><circle cx="108" cy="18" r="1.3"/>
<path d="M38 34l1.6 4.4 4.4 1.6-4.4 1.6L38 46l-1.6-4.4-4.4-1.6 4.4-1.6z"/>
<path d="M96 44l1.3 3.6 3.6 1.3-3.6 1.3L96 54l-1.3-3.6-3.6-1.3 3.6-1.3z"/>
</g>
<g fill="#bcd7ff"><circle cx="64" cy="18" r="1.4"/><circle cx="24" cy="70" r="1.3"/><circle cx="76" cy="104" r="1.4"/></g>
</svg>`;

const polkaSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="110" height="110" viewBox="0 0 110 110">
<rect width="110" height="110" fill="#2b7de0"/>
<circle cx="18" cy="20" r="11" fill="#ffd93b"/>
<circle cx="58" cy="12" r="7" fill="#ff8fc7"/>
<circle cx="92" cy="30" r="13" fill="#7ee08a"/>
<circle cx="34" cy="56" r="8" fill="#ffffff"/>
<circle cx="74" cy="66" r="11" fill="#ffd93b"/>
<circle cx="104" cy="88" r="8" fill="#ff8fc7"/>
<circle cx="14" cy="94" r="9" fill="#5b8def"/>
<circle cx="50" cy="100" r="6" fill="#ffffff"/>
<path d="M88 6l1.5 4 4 1.5-4 1.5L88 17l-1.5-4-4-1.5 4-1.5z" fill="#ffffff"/>
</svg>`;

const tealDots: CSSProperties = {
  backgroundColor: "#0d92a8",
  backgroundImage:
    "radial-gradient(circle at 6px 6px, rgba(255,255,255,0.35) 2.6px, transparent 3.2px)," +
    "linear-gradient(155deg, #2cc4d4 0%, #13aec2 55%, #0d92a8 100%)",
  backgroundSize: "26px 26px, 100% 100%",
};

const darkBezel: CSSProperties = {
  background: "linear-gradient(160deg, #2b3038 0%, #1a1e24 60%, #14171c 100%)",
  boxShadow: "inset 0 2px 6px rgba(255,255,255,0.12), inset 0 -6px 14px rgba(0,0,0,0.55), 0 10px 28px rgba(0,0,0,0.45)",
};

const greyShell: CSSProperties = {
  background: "linear-gradient(155deg, #d7d7dc 0%, #bdbdc4 60%, #a9a9b2 100%)",
};

const greyBezel: CSSProperties = {
  background: "linear-gradient(160deg, #c6c6cc 0%, #a8a8b0 60%, #94949e 100%)",
  boxShadow: "inset 0 2px 5px rgba(255,255,255,0.7), inset 0 -6px 14px rgba(0,0,0,0.25), 0 10px 28px rgba(0,0,0,0.35)",
};

// True AMOLED black: pure #000000 with no gradient, pattern, or shadow, so
// the border band's pixels switch fully off. The semi-transparent white
// hint arcs stay visible against it.
const amoledBlack: CSSProperties = {
  backgroundColor: "#000000",
  backgroundImage: "none",
  boxShadow: "none",
};

export const BORDER_STYLES: BorderStyle[] = [
  {
    id: "teal-dots",
    name: "Teal Dots",
    shell: tealDots,
    frame: darkBezel,
  },
  {
    id: "classic-grey",
    name: "Classic Grey",
    shell: greyShell,
    frame: greyBezel,
    wordmark: { text: "TamaEmu", color: "#6d6d76" },
  },
  {
    id: "color-accent",
    name: "Color Accent",
    shell: greyShell,
    frame: greyBezel,
    wordmark: { text: "TamaEmu", color: "#55555f" },
    accentDots: ["#ef6aa5", "#f2b705", "#57c785", "#2b7de0"],
  },
  {
    id: "nineties",
    name: "90s Party",
    shell: svgPattern(ninetiesSvg, 96),
    frame: darkBezel,
  },
  {
    id: "blue-glitter",
    name: "Blue Glitter",
    shell: svgPattern(glitterSvg, 120),
    frame: darkBezel,
  },
  {
    id: "polka-dot",
    name: "Polka Dot",
    shell: svgPattern(polkaSvg, 110),
    frame: darkBezel,
  },
  {
    id: "amoled-black",
    name: "AMOLED Black",
    shell: amoledBlack,
    frame: amoledBlack,
  },
];

const FALLBACK_BORDER: BorderStyle = {
  id: "teal-dots",
  name: "Teal Dots",
  shell: tealDots,
  frame: darkBezel,
};

export function borderById(id: string): BorderStyle {
  return BORDER_STYLES.find((b) => b.id === id) ?? FALLBACK_BORDER;
}
