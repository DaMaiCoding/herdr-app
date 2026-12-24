// The built-in Windows 11 notch bar, in its own native window.
//
// Herdr opens this window at start on Windows unless settings.json has
// "notch": false. It is the same island the older companion helper drew: a
// dark, top-centre notch (163 x 30) with the running agents' icons; a working
// agent has a golden ring after its icon. Hovering it expands a panel listing
// every session (name - space, state); clicking a session brings Herdr
// forward and focuses it, clicking anywhere else only brings Herdr forward.
// A session that starts waiting for you or finishes raises a pill notice:
// click it once for the full detail card, click it again to open Herdr.
//
// The settings gear opens the appearance/behaviour/interaction panel (JSON
// config at ~/.config/herdr-app/data/notch-island/config.json, hot-reloaded).
// The pin button fixes the island to the top; unpinned, the island can be
// dragged around and snaps back when dropped near the top edge.
//
// Shape, colours and sizes follow the xiaotang-daozai-style notch:
// `morphPolygon` is the notch outline (square top with flared shoulders,
// rounded bottom), painted through gpui-kit's `window.paint_path`.
//
// A copy placed in a layout (a block with { "mod": "notch-island" }) shows a
// small "Island on" / "Open island" button and opens the window if nothing
// else has: handy after closing it, or on macOS and Linux where Herdr leaves
// the notch off at start.

import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { readFile, writeFile, mkdir, readdir, unlink } from "fs/promises";
import * as herdrHost from "herdr";
import { agents, props, windows, openWindow, setWindowFrame, exec, theme, appHome, playSound, writeTextFile, window as appWindow } from "herdr";

// ---- defaults (the companion's config.json, at its scale 100) ---------------
const MOD = "notch-island";
const DEFAULT_CONFIG = {
  shape: "notch",
  always_show: false,
  scale: 100,
  collapsed: { width: 163, height: 30 },
  expanded: { width: 419, height: 140 },
  notice: { width: 334, height: 44 },
  minimal: { width: 44, height: 4.5 },
  flare: 17.6,
  flare_height: 16,
  radius: 33,
  pill_gap: 6,
  show_icons: true,
  max_icons: 3,
  max_agents: 8,
  theme: "dark",
  background: null,
  foreground: null,
  opacity: 1.0,
  notification_seconds: 5.0,
  sound: true,
  sound_choice: "auto",
  sound_volume: 0.7,
  hover_delay_ms: 200,
  leave_delay_ms: 120,
  animation: true,
  display: null,
};

const BAR_MIN_H = 30;
const SHADOW_DY = 1;
// Stacked outline layers fitted to a tighter blurred drop shadow (about 0.26
// at the edge, fading out over 12px). `d` and the padding scale with the
// island's scale. One outline per logical pixel with small per-layer alphas:
// coarser 2px steps produced visible concentric dark rings ("stacked
// shadows") on light backgrounds, because each outline has a hard edge.
const SHADOW_LAYERS = [
  { d: 0, a: 0.01477 },
  { d: 1, a: 0.05414 },
  { d: 2, a: 0.04205 },
  { d: 3, a: 0.02543 },
  { d: 4, a: 0.0386 },
  { d: 5, a: 0.02758 },
  { d: 6, a: 0.02264 },
  { d: 7, a: 0.02274 },
  { d: 8, a: 0.0114 },
  { d: 9, a: 0.01263 },
  { d: 10, a: 0.01167 },
  { d: 11, a: 0.00822 },
  { d: 12, a: 0.00442 },
];

// Settings panel (logical px; fixed so the panel does not jump when the
// island's own scale changes).
const SW = 700;
const SH = 560;
const SIDEBAR_W = 176;

// Notice detail card constants (companion's ND_*).
const ND_PAD_X = 14;
const ND_PAD_TOP = 11;
const ND_PAD_BOTTOM = 11;
const ND_ICON = 22;
const ND_ICON_GAP = 10;
const ND_TITLE_EXTRA = 1.5;
const ND_BODY_EXTRA = 1.5;
const ND_GAP_BODY = 3;
const ND_GAP_FOOTER = 8;
const ND_FOOTER_H = 16;
const ND_TITLE_LH = 1.32;
const ND_BODY_LH = 1.36;

const STATUS = {
  blocked: { label: "等你", color: "#F23046" },
  working: { label: "工作中", color: "#E5C07B" },
  done: { label: "完成", color: "#30D158" },
  idle: { label: "空闲", color: "#8E8E99" },
};
const LEVEL = {
  error: { badge: "#FF4A55", glyph: "!", label: "出错了" },
  attention: { badge: "#F5A524", glyph: "!", label: "需要你处理" },
  warning: { badge: "#F5A524", glyph: "!", label: "注意" },
  success: { badge: "#30D158", glyph: "✓", label: "已完成" },
  info: { badge: "#4AA8FF", glyph: "i", label: "提示" },
};

// Voice typing pill: the voice mod writes data/voice-state.json on every
// update; the island shows it as a wide pill with a level meter and the
// words so far, ahead of notices and hover expansion.
const VOICE_W = 420;
const VOICE_H = 46;
const VOICE_SPIN = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const VOICE_PHASES = {
  starting: { label: "启动中", color: "#F5A524" },
  listening: { label: "聆听中", color: "#E5484D" },
  finishing: { label: "识别中", color: "#4AA8FF" },
  done: { label: "已输入", color: "#30D158" },
  error: { label: "失败", color: "#FF453A" },
};

const SETTINGS_DARK = {
  bg: "#19191B", top: "#1B1B1E", sidebar: "#1D1D20", line: "#2A2A2D", card: "#232326",
  fg: "#FFFFFF", muted: "#AFAFB5", hint: "#9A9AA2", divider: "#FFFFFF12",
  segBg: "#1C1C1E", segSel: "#48484C", segFg: "#FFFFFF", segMuted: "#C8C8CC",
  control: "#303033", controlHover: "#414147", controlFg: "#FFFFFF",
  field: "#1D1D20", switchOn: "#30B85C", switchOff: "#525257",
  navSel: "#2B2B2E", navHover: "#232327", navFg: "#DCDCE0",
  label: "#96969C", hoverOverlay: "#FFFFFF10",
  tileDim: "#94949C", tileAccent: "#2E9BF0", tileViolet: "#7E6DF2", tileJson: "#4E4E58",
  accent: "#2FB35F", accentHover: "#3AC96B", knob: "#FFFFFF",
};
const SETTINGS_LIGHT = {
  bg: "#F2F3F6", top: "#F3F4F7", sidebar: "#E9ECF1", line: "#D5D9E1", card: "#FFFFFF",
  fg: "#1E2229", muted: "#5E6675", hint: "#737B89", divider: "#00000012",
  segBg: "#E2E6EC", segSel: "#FFFFFF", segFg: "#1E2229", segMuted: "#5B6472",
  control: "#DDE1E8", controlHover: "#CDD3DD", controlFg: "#1E2229",
  field: "#EEF0F4", switchOn: "#30B85C", switchOff: "#C1C7D0",
  navSel: "#D5DCE8", navHover: "#DFE4EC", navFg: "#3A414C",
  label: "#6B7280", hoverOverlay: "#0000000E",
  tileDim: "#8A8E96", tileAccent: "#3B9BF0", tileViolet: "#8B7BF2", tileJson: "#A2A8B4",
  accent: "#2FA85C", accentHover: "#37BC68", knob: "#FFFFFF",
};

const PI = Math.PI;
const TAU = PI * 2;

// ---- helpers ---------------------------------------------------------------
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const mix8 = (a, b, t) => Math.round(a + (b - a) * t);
const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const bool = (v, d) => (typeof v === "boolean" ? v : d);
function rgba(r, g, b, a) {
  const h = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}${h(a)}`;
}
function stripBom(text) {
  return text && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// The companion stored colours as #RRGGBB or #AARRGGBB (alpha first); GPUI
// wants #RRGGBB or #RRGGBBAA. Parse to channels so themes can blend.
function parseHex(value) {
  if (typeof value !== "string") return null;
  let t = value.trim();
  if (t.startsWith("#")) t = t.slice(1);
  if (t.length === 6 && /^[0-9a-fA-F]{6}$/.test(t)) {
    return { r: parseInt(t.slice(0, 2), 16), g: parseInt(t.slice(2, 4), 16), b: parseInt(t.slice(4, 6), 16), a: 255 };
  }
  if (t.length === 8 && /^[0-9a-fA-F]{8}$/.test(t)) {
    return { r: parseInt(t.slice(2, 4), 16), g: parseInt(t.slice(4, 6), 16), b: parseInt(t.slice(6, 8), 16), a: parseInt(t.slice(0, 2), 16) };
  }
  return null;
}
const hexCss = (c) => `#${[c.r, c.g, c.b, c.a].map((n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0")).join("")}`;
function blend(a, b, t) {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
    a: Math.round(a.a + (b.a - a.a) * t),
  };
}

function formatApp(app) {
  const s = String(app ?? "").toLowerCase();
  if (s === "claude-code") return "Claude Code";
  if (s === "claude") return "Claude";
  if (s === "codex") return "Codex";
  if (s === "gemini" || s === "gemini-cli") return "Gemini";
  if (s === "pi") return "Pi";
  if (s === "omp" || s === "oh-my-pi") return "oh-my-pi";
  if (s === "opencode") return "OpenCode";
  if (s === "qoder") return "Qoder";
  if (s === "") return "Agent";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Working first, then by address, so the header icons and the list agree.
function sortAgents(list) {
  return [...list].sort((a, b) => {
    const wa = a.status === "working" ? 0 : 1;
    const wb = b.status === "working" ? 0 : 1;
    if (wa !== wb) return wa - wb;
    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  });
}

function programName(a) {
  const p = a.program;
  return p?.name ? p.name : formatApp(a.app);
}

// The program icon, the way the companion picked it: the program's own icon,
// else its key, else a known app prefix from the shipped icon set, else the
// generic agent glyph.
const ICON_APPS = ["claude", "codex", "gemini", "kimi", "grok", "qoder", "cursor", "opencode", "copilot", "amp", "pi"];
function iconInfo(a) {
  const p = a.program || {};
  let path = p.icon || "";
  if (!path && p.key) path = `icons/${p.key}.svg`;
  if (!path) {
    const app = String(a.app ?? "").toLowerCase();
    const hit = ICON_APPS.find((k) => app.startsWith(k));
    path = `icons/${hit || "agent"}.svg`;
  }
  const color = p.color || p.tile || "#5B8DEF";
  return { path, tint: !!p.tint, color, tile: color };
}

// A notice that belongs to an Agent shows its program icon; Herdr's own
// notices (no agent, or no program icon) show the Herdr icon.
const HERDR_ICON = "mods/notch-island/herdr.png";
function noticeIcon(n) {
  return n.agent && n.icon ? n.icon : HERDR_ICON;
}

// ---- config ----------------------------------------------------------------
function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_CONFIG;
  const size = (key, minW, minH) => {
    const v = src[key] && typeof src[key] === "object" ? src[key] : {};
    return {
      width: clamp(num(v.width, d[key].width), minW, 4000),
      height: clamp(num(v.height, d[key].height), minH, 2000),
    };
  };
  const shape = ["notch", "pill", "minimal"].includes(src.shape) ? src.shape : d.shape;
  const themeName = ["dark", "light", "cream", "glass-dark", "glass-light"].includes(src.theme) ? src.theme : d.theme;
  const choice = ["auto", "glass", "ping", "sosumi", "basso", "pop", "asterisk", "exclamation", "question", "hand"].includes(src.sound_choice)
    ? src.sound_choice
    : d.sound_choice;
  const colour = (key) => {
    const v = src[key];
    if (typeof v !== "string") return null;
    const t = v.trim();
    return parseHex(t) ? t : null;
  };
  return {
    shape,
    always_show: bool(src.always_show, d.always_show),
    scale: clamp(num(src.scale, d.scale), 50, 200),
    collapsed: size("collapsed", 40, 12),
    expanded: size("expanded", 120, 60),
    notice: size("notice", 100, 18),
    minimal: size("minimal", 12, 2),
    flare: clamp(num(src.flare, d.flare), 0, 60),
    flare_height: clamp(num(src.flare_height, d.flare_height), 0, 60),
    radius: clamp(num(src.radius, d.radius), 0, 90),
    pill_gap: clamp(num(src.pill_gap, d.pill_gap), 0, 40),
    show_icons: bool(src.show_icons, d.show_icons),
    max_icons: Math.round(clamp(num(src.max_icons, d.max_icons), 0, 10)),
    // Like the companion: the list always holds up to 8 rows; smaller values
    // in older config files are ignored.
    max_agents: 8,
    theme: themeName,
    background: colour("background"),
    foreground: colour("foreground"),
    opacity: clamp(num(src.opacity, d.opacity), 0.2, 1),
    notification_seconds: clamp(num(src.notification_seconds, d.notification_seconds), 1, 60),
    sound: bool(src.sound, d.sound),
    sound_choice: choice,
    sound_volume: clamp(num(src.sound_volume, d.sound_volume), 0.1, 1),
    hover_delay_ms: clamp(num(src.hover_delay_ms, d.hover_delay_ms), 0, 1000),
    leave_delay_ms: clamp(num(src.leave_delay_ms, d.leave_delay_ms), 0, 1000),
    animation: bool(src.animation, d.animation),
    // The display the island docks to, by device name (e.g. \\.\DISPLAY18).
    display: typeof src.display === "string" && src.display ? src.display : null,
  };
}

function deriveDims(cfg) {
  let s = cfg.scale / 100;
  if (!Number.isFinite(s)) s = 1;
  s = clamp(s, 0.5, 2);
  const shape = cfg.shape;
  const cw = (shape === "minimal" ? cfg.minimal.width : cfg.collapsed.width) * s;
  const ch = (shape === "minimal" ? cfg.minimal.height : cfg.collapsed.height) * s;
  let nw;
  let nh;
  if (shape === "notch") {
    nh = Math.min(cfg.notice.height, cfg.collapsed.height) * s;
    const ratio = cfg.notice.height > 0 ? clamp(nh / (cfg.notice.height * s), 0, 1) : 1;
    nw = cfg.notice.width * s * ratio * 0.8;
  } else {
    nw = cfg.notice.width * s;
    nh = cfg.notice.height * s;
  }
  return {
    s,
    shape,
    cw,
    ch,
    ew: cfg.expanded.width * s,
    nw,
    nh,
    flare: cfg.flare * s,
    flareH: cfg.flare_height * s,
    radius: cfg.radius * s,
    gap: cfg.pill_gap * s,
    barH: cfg.collapsed.height * s,
  };
}

const THEME_BASE = {
  dark: { bg: "#0A0A0C", fg: "#F4F4F6", dim: "#8E8E99", sub: "#9A9AA2", rim: "#1FFFFFFF", chip: "#28282B", chipFg: "#E8E8EC", hover: "#FFFFFF14", button: "#FFFFFF1C" },
  light: { bg: "#F7F7FA", fg: "#1C1C1E", dim: "#75757E", sub: "#9A9AA2", rim: "#14000000", chip: "#E7E7EB", chipFg: "#3A3A40", hover: "#0000000F", button: "#00000014" },
  cream: { bg: "#F4EEE3", fg: "#2C241B", dim: "#8A7E6E", sub: "#A2947F", rim: "#1A5A4A35", chip: "#E8DFCF", chipFg: "#4A3F30", hover: "#0000000F", button: "#00000012" },
  "glass-dark": { bg: "#E6161618", fg: "#F4F4F6", dim: "#9A9AA2", sub: "#B4B4BC", rim: "#26FFFFFF", chip: "#33FFFFFF", chipFg: "#FFFFFF", hover: "#FFFFFF12", button: "#FFFFFF1A" },
  "glass-light": { bg: "#E6F7F7FA", fg: "#1C1C1E", dim: "#6E6E76", sub: "#8E8E96", rim: "#1F000000", chip: "#22000000", chipFg: "#1C1C1E", hover: "#00000010", button: "#00000014" },
};

function derivePalette(cfg) {
  const base = THEME_BASE[cfg.theme] ?? THEME_BASE.dark;
  // The companion stored colours as #AARRGGBB; gpui-kit paints CSS
  // #RRGGBBAA, so every value goes through parseHex/hexCss. (Passing
  // "#26FFFFFF" straight through painted a cyan rim instead of white 15%.)
  const argb = (value) => {
    const c = parseHex(value);
    return c ? hexCss(c) : "#000000FF";
  };
  let bg = parseHex(base.bg) ?? { r: 0, g: 0, b: 0, a: 255 };
  if (cfg.background) {
    const c = parseHex(cfg.background);
    if (c) bg = c;
  }
  const fg = cfg.foreground ? argb(cfg.foreground) : argb(base.fg);
  const lightish = cfg.theme === "light" || cfg.theme === "cream";
  const top = blend(bg, { r: 255, g: 255, b: 255, a: 255 }, lightish ? 0.45 : 0.06);
  return {
    bg: hexCss(bg),
    top: hexCss(top),
    fg,
    dim: argb(base.dim),
    sub: argb(base.sub),
    rim: argb(base.rim),
    chip: argb(base.chip),
    chipFg: argb(base.chipFg),
    rowHover: base.hover,
    buttonHover: base.button,
    pin: "#E5C07B",
  };
}

// ---- text measuring for the notice detail card -----------------------------
function charWidth(ch, size, bold) {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x2e80) return size;
  if (ch === " " || ch === "\t") return size * 0.3;
  if (ch >= "A" && ch <= "Z") return size * (bold ? 0.7 : 0.64);
  if (ch >= "0" && ch <= "9") return size * (bold ? 0.62 : 0.58);
  if ("il.,:;'|!()[]".includes(ch)) return size * 0.32;
  return size * (bold ? 0.58 : 0.54);
}
function textWidth(text, size, bold) {
  let w = 0;
  for (const ch of Array.from(String(text))) w += charWidth(ch, size, bold);
  return w;
}
// Keep the end of a live preview visible: trim the oldest characters from the
// front and mark the cut with an ellipsis (GPUI's own truncation cuts the tail).
function fitTail(text, size, bold, maxW) {
  const chars = Array.from(String(text ?? ""));
  let w = 0;
  let i = chars.length;
  for (; i > 0; i--) {
    const cw = charWidth(chars[i - 1], size, bold);
    if (w + cw > maxW - size * 0.8) break;
    w += cw;
  }
  if (i === 0) return chars.join("");
  return `…${chars.slice(i).join("")}`;
}
// Break text to fit maxW: CJK per character, Latin preferably at spaces.
function wrapNoticeText(text, size, bold, maxW) {
  const out = [];
  for (const para of String(text).split("\n")) {
    let cur = "";
    let curW = 0;
    let lastSpace = -1;
    for (const ch of Array.from(para)) {
      const cw = charWidth(ch, size, bold);
      if (curW + cw > maxW && cur.length > 0) {
        if (lastSpace > 0 && lastSpace < cur.length) {
          const head = cur.slice(0, lastSpace).trimEnd();
          const tail = cur.slice(lastSpace);
          out.push(head);
          cur = tail;
          curW = textWidth(cur, size, bold);
          if (curW + cw > maxW && cur.length > 0) {
            out.push(cur);
            cur = "";
            curW = 0;
          }
        } else {
          out.push(cur);
          cur = "";
          curW = 0;
        }
        lastSpace = -1;
      }
      if (ch === " " && curW > 0) lastSpace = cur.length + 1;
      cur += ch;
      curW += cw;
    }
    out.push(cur.trimEnd());
  }
  if (out.length === 0) out.push("");
  return out;
}

// ---- geometry --------------------------------------------------------------
// The island outline: a rectangle with flared shoulders at the top and a
// rounded bottom. At t = 1 it is the docked notch; t = 0 is a rounded rect of
// `roundRadius`.
function morphPolygon(x, y, w, h, flare, flareH, notchRadius, roundRadius, t, nTop = 12, nArc = 14) {
  t = clamp(t, 0, 1);
  const baseR = clamp(roundRadius, 0, Math.min(h * 0.5, w * 0.5));
  const botR = baseR + (notchRadius - baseR) * t;
  const topR = baseR * (1 - t);
  const wingMax = flare * t;
  const fh = Math.min(flareH * t, h * 0.5);
  const rows = [];
  const topZone = clamp(Math.max(fh, topR, 0.5), 0.5, h);
  const n = nTop;
  for (let i = 0; i <= n; i++) {
    const d = (topZone * i) / n;
    let inset = 0;
    if (topR > 0.5 && d < topR) {
      const q = topR * topR - (topR - d) * (topR - d);
      inset = topR - Math.sqrt(Math.max(0, q));
    }
    const wing = fh > 0.5 ? wingMax * Math.pow(1 - Math.min(1, d / fh), 2.4) : 0;
    rows.push([y + d, x + inset - wing, x + w - inset + wing]);
  }
  if (y + h - botR > rows[rows.length - 1][0]) rows.push([y + h - botR, x, x + w]);
  const nc = nArc;
  for (let i = 1; i <= nc; i++) {
    const a = (i / nc) * (PI / 2);
    rows.push([y + h - botR + botR * Math.sin(a), x + botR - botR * Math.cos(a), x + w - botR + botR * Math.cos(a)]);
  }
  const pts = [];
  for (const r of rows) pts.push([r[2], r[0]]);
  for (let i = rows.length - 1; i >= 0; i--) pts.push([rows[i][1], rows[i][0]]);
  return pts;
}

function spring(pos, vel, target, k, zeta, dt) {
  const damp = 2 * zeta * Math.sqrt(k);
  const acc0 = -k * (pos - target) - damp * vel;
  const vMid = vel + acc0 * dt * 0.5;
  const p2 = pos + vMid * dt;
  const acc1 = -k * (p2 - target) - damp * vMid;
  const v2 = vel + acc1 * dt;
  if (Math.abs(p2 - target) < 0.06 && Math.abs(v2) < 0.6) return [target, 0, true];
  return [p2, v2, false];
}

// "N" roughly, for the +N count.
const plusWidth = (text) => text.length * 5.6;

export default class NotchIsland extends View {
  init(p, cx) {
    // A mod window's copy gets its props through props(), not init().
    this.winId = p?.window ?? props()?.window ?? null;
    this.screenData = p?.screen ?? props()?.screen ?? null;
    this.expanded = false;
    this.hovered = false;
    this.hoverEpoch = 0;
    this.pinned = true;
    // Hidden while Herdr's own window is visible and always_show is off: the
    // window is parked off-screen, like the companion's show_notch(false).
    this.hidden = false;
    this.parked = false;
    // Until the config file has been read, treat the notch as hidden so a
    // saved always_show=true does not blink off for a frame at startup.
    this.configReady = false;
    this.fresh = true;
    this.outsideArmed = false;
    this.outsideDown = false;
    this.hoverToggle = null;
    this.notifySeen = new Set();
    this.notifyPolling = false;
    this.nextNotifyPoll = 0;
    this.hoverBtn = null;
    this.bodyW = 163;
    this.bodyH = 30;
    this.targetW = 163;
    this.targetH = 30;
    this.velW = 0;
    this.velH = 0;
    this.animating = false;
    this.tween = null;
    // The window's body-area envelope (logical px). While an animation runs
    // the native window stays at this size instead of being resized on every
    // frame: it grows once when the animation starts and shrinks once when it
    // settles.
    this.envW = 163;
    this.envH = 30;
    this.animStartedAt = 0;
    this.lastFrameKey = "";
    this.regionKey = "";
    this.loopWake = null;
    this.redrawCtx = null;
    this.redrawPending = false;
    this.k = 330;
    this.zeta = 0.7;
    this.spin = 0;
    this.notice = null;
    this.noticeDetail = false;
    this.noticeLayout = null;
    this.noticeDeadline = 0;
    this.queue = [];
    // Voice typing state, polled from data/voice-state.json (written by the
    // voice mod): null when no take is running.
    this.voice = null;
    this.voicePath = "";
    this.voiceNextAt = 0;
    this.voiceReading = false;
    this.voiceSig = "";
    this.statusMap = null;
    this.sorted = [];
    this.shapeCache = new Map();
    // The spinner ring is drawn by nested views of its own (created below), so
    // a spin tick only rebuilds those tiny ring views and never the whole
    // island (13 shadow paths, fill, rim, header). ringViews is the pool of
    // ring entities (one per working agent per header layout), ringCursor the
    // next free slot while a render hands them out, and ringMounted the ones
    // the last render showed: the spin ticks notify exactly those.
    this.ringViews = [];
    this.ringMounted = [];
    this.ringCursor = 0;

    // Config and frame state.
    this.cfg = normalizeConfig({});
    this.dims = deriveDims(this.cfg);
    this.pal = derivePalette(this.cfg);
    this.bodyW = this.dims.cw;
    this.bodyH = this.dims.ch;
    this.targetW = this.dims.cw;
    this.targetH = this.dims.ch;
    this.envW = this.dims.cw;
    this.envH = this.dims.ch;
    const home = appHome();
    this.cfgDir = `${home}/data/notch-island`;
    this.cfgPath = `${this.cfgDir}/config.json`;
    this.voicePath = `${home}/data/voice-state.json`;
    this.legacyCfgPath = `${home}/data/herdr-notch/config.json`;
    this.cfgRaw = null;
    this.lastSaveAt = 0;
    this.saveDue = 0;

    // Dragging / pinning.
    this.freePos = null; // { cx, top } island centre x and shape top, screen logical px
    this.morphT = 1;
    this.press = null;
    this.dragging = false;
    this.snapAnim = null;
    this.suppressClickUntil = 0;
    this.frameX = 0;
    this.frameY = 0;
    this.frameW = 0;
    this.frameH = 0;

    // Displays, in global logical desktop coordinates (primary top-left = 0,0).
    this.monitors = null;
    this.displayBusy = false;
    this.displayCheckedAt = 0;

    // Settings panel.
    this.settingsOpen = false;
    this.settingsTab = 0;
    this.settingsX = 0;
    this.settingsY = 0;
    this.settingsDrag = null;
    this.sliderDrag = null;

    if (!this.winId) {
      // A copy in a layout opens the island window once if nothing else has.
      if (!(windows() ?? []).some((w) => w.mod === MOD)) this.open();
      return;
    }
    this.loadConfig(cx);
    this.watchConfig(cx);
    this.syncFrame();
    this.refreshDisplays();
    this.startNotifyFeed(cx);
    // A retained nested view per ring slot: cx.notify(ring) rebuilds only that
    // ring's description (a 11x11 box with a few stroked arcs), where notifying
    // the island rebuilt every shadow/fill path on every spinner frame.
    {
      const owner = this;
      class SpinRing extends View {
        render() {
          return owner.ringEl();
        }
      }
      const slots = 2 * Math.max(2, this.cfg.max_icons || 3);
      try {
        for (let i = 0; i < slots; i++) this.ringViews.push(cx.new(SpinRing));
      } catch {
        this.ringViews = [];
      }
    }
    this.loop(cx);
  }

  open() {
    return openWindow({
      mod: MOD,
      width: this.baseEnvW() + this.marginX() * 2,
      height: this.baseEnvH() + this.shadowPad(),
      y: 0,
      noActivate: true,
    });
  }

  // The native window keeps one fixed size: the largest shape the island can
  // take (expanded panel, notices), so expanding or collapsing never resizes
  // or re-centers the OS window at the end of an animation. What is visible
  // and clickable is clipped to the current shape by syncRegion().
  baseEnvW() {
    const d = this.dims;
    const s = d.s;
    return Math.max(d.cw, d.ew, VOICE_W * s, 300 * s, d.nw + 36 * s);
  }

  baseEnvH() {
    const d = this.dims;
    const s = d.s;
    return Math.max(d.ch, d.nh, this.expandedHeight(this.cfg.max_agents), 420 * s);
  }

  screen() {
    const s = this.screenData ?? null;
    if (s && Number.isFinite(s.width) && Number.isFinite(s.height)) return s;
    return { width: 1920, height: 1080, scale: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  }

  // ---- displays -------------------------------------------------------------
  // Positions are global logical desktop pixels, the primary screen's
  // top-left at (0, 0); a display to the left or above it has negative x/y.
  // The mod-window API uses the same space for "free" frames, so the island
  // can be dragged to a secondary display and docked to its top-center.
  primaryScreen() {
    const s = this.screen();
    return { name: "", x: 0, y: 0, width: s.width, height: s.height, primary: true };
  }
  displays() {
    return Array.isArray(this.monitors) && this.monitors.length ? this.monitors : [this.primaryScreen()];
  }
  dockDisplay() {
    const list = this.displays();
    if (this.cfg.display) {
      const hit = list.find((m) => m.name && m.name === this.cfg.display);
      if (hit) return hit;
    }
    return list.find((m) => m.primary) ?? list[0];
  }
  displayAt(x, y) {
    const list = this.displays();
    let best = list[0] ?? this.primaryScreen();
    let bestDist = Infinity;
    for (const m of list) {
      const dx = x < m.x ? m.x - x : x > m.x + m.width ? x - (m.x + m.width) : 0;
      const dy = y < m.y ? m.y - y : y > m.y + m.height ? y - (m.y + m.height) : 0;
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }
  dockCx(mon = this.dockDisplay()) {
    return mon.x + mon.width / 2;
  }
  dockTop(mon = this.dockDisplay()) {
    return mon.y + (this.notice || this.voice ? this.dims.gap : 0);
  }
  setDockDisplay(mon) {
    if (!mon || !mon.name || this.cfg.display === mon.name) return;
    this.cfg = normalizeConfig({ ...this.cfg, display: mon.name });
    this.scheduleSave(80);
  }
  maybeRefreshDisplays() {
    if (this.displayBusy) return;
    if (Date.now() - this.displayCheckedAt < 4000) return;
    this.refreshDisplays();
  }
  refreshDisplays() {
    if (this.displayBusy) return;
    if (typeof herdrHost.checking === "function" && herdrHost.checking()) return;
    this.displayBusy = true;
    this.displayCheckedAt = Date.now();
    const script =
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [pscustomobject]@{ name=$_.DeviceName; x=$_.Bounds.X; y=$_.Bounds.Y; width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary } } | ConvertTo-Json -Compress";
    Promise.resolve()
      .then(() => exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 5000 }))
      .then((r) => {
        if (!r || r.code !== 0 || !r.stdout) return;
        const parsed = JSON.parse(String(r.stdout).trim());
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        const scr = this.screen();
        const prim = rows.find((row) => row && row.primary) ?? rows[0];
        const pw = prim ? num(prim.width, 0) : 0;
        // DPI-unaware PowerShell already reports the primary in logical px;
        // if it isn't, rescale to the app's logical screen size.
        const k = pw > 0 && Number.isFinite(scr.width) ? scr.width / pw : 1;
        const list = [];
        for (const row of rows) {
          if (!row) continue;
          const x = num(row.x, NaN);
          const y = num(row.y, NaN);
          const w = num(row.width, NaN);
          const h = num(row.height, NaN);
          if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
          list.push({ name: String(row.name ?? ""), x: x * k, y: y * k, width: w * k, height: h * k, primary: !!row.primary });
        }
        if (!list.length) return;
        list.sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.x - b.x || a.y - b.y);
        const same = this.monitors && JSON.stringify(this.monitors) === JSON.stringify(list);
        this.monitors = list;
        if (!same) this.syncFrame();
      })
      .catch(() => {})
      .then(() => {
        this.displayBusy = false;
      });
  }

  marginX() {
    return 20 * this.dims.s;
  }
  shadowPad() {
    return 20 * this.dims.s;
  }

  // Clips the fixed-size native window to the shape currently drawn. Without
  // it the transparent area of the fixed window would swallow clicks meant
  // for whatever is behind it (and during an animation the whole window has
  // to stay open so the growing/shrinking body is not cut off).
  syncRegion() {
    if (!this.winId) return;
    let key = "full";
    let region = null;
    if (!this.hidden && !this.settingsOpen && !this.animating) {
      const margin = this.marginX();
      const pad = this.shadowPad();
      const bx = this.bodyLeft();
      const x = Math.round((bx - margin) * 100) / 100;
      const w = Math.round((this.bodyW + margin * 2) * 100) / 100;
      const h = Math.round((this.bodyH + pad) * 100) / 100;
      key = `${x},${w},${h}`;
      region = { x, y: 0, width: w, height: h };
    }
    if (key === this.regionKey) return;
    this.regionKey = key;
    try {
      if (typeof herdrHost.setWindowRegion === "function") herdrHost.setWindowRegion(this.winId, region);
    } catch {}
  }
  dockThreshold() {
    return this.dims.gap + 26 * this.dims.s;
  }
  islandTop() {
    if (this.freePos) return this.freePos.top;
    return this.dockTop();
  }

  // ---- config I/O -----------------------------------------------------------
  async loadConfig(cx) {
    try {
      let raw = null;
      try {
        raw = await readFile(this.cfgPath, "utf8");
      } catch {}
      if (raw != null && raw.trim() !== "") {
        this.cfgRaw = raw;
        this.applyLoadedConfig(raw);
        return;
      }
      let legacy = null;
      try {
        legacy = await readFile(this.legacyCfgPath, "utf8");
      } catch {}
      if (legacy != null && legacy.trim() !== "") {
        // First run beside the old companion: import its config (a copy stays
        // there untouched until settings are saved, which writes the new file).
        this.cfgRaw = null;
        this.applyLoadedConfig(legacy);
      } else {
        this.cfgRaw = null;
      }
    } catch (e) {
      console.warn?.("notch-island: cannot read config:", e?.message ?? e);
    } finally {
      this.configReady = true;
    }
  }

  applyLoadedConfig(raw) {
    let obj;
    try {
      obj = JSON.parse(stripBom(raw));
    } catch (e) {
      console.warn?.("notch-island: config.json is not valid JSON:", e?.message ?? e);
      return false;
    }
    const next = normalizeConfig(obj);
    const changed = JSON.stringify(next) !== JSON.stringify(this.cfg);
    this.cfg = next;
    this.dims = deriveDims(next);
    this.pal = derivePalette(next);
    this.shapeCache.clear();
    if (changed) this.onConfigChanged();
    return true;
  }

  onConfigChanged() {
    if (this.settingsOpen) return;
    // Keep the island's size in step with the new shape/scale/theme.
    if (this.voice) {
      this.applyTween(240);
    } else if (this.notice) {
      if (this.noticeDetail) this.noticeLayout = this.buildNoticeDetail(this.notice);
      this.applyTarget(320, 0.78);
    } else if (this.expanded) {
      this.applyTween(300);
    } else if (Math.abs(this.bodyW - this.dims.cw) > 0.05 || Math.abs(this.bodyH - this.dims.ch) > 0.05) {
      this.applyTarget(340, 0.88);
    } else {
      this.syncFrame();
    }
  }

  scheduleSave(delay = 150) {
    if (!this.winId) return;
    this.saveDue = Date.now() + delay;
  }

  async saveConfig() {
    if (!this.winId) return;
    this.saveDue = 0;
    const text = JSON.stringify(this.cfg, null, 2) + "\n";
    if (text === this.cfgRaw) return;
    const expected = this.cfgRaw;
    this.lastSaveAt = Date.now();
    // Optimistically remember what we are writing so the watcher ignores our
    // own save and a stale external edit is noticed on the next poll.
    this.cfgRaw = text;
    try {
      try {
        await mkdir(this.cfgDir, { recursive: true });
      } catch {}
      if (expected != null) {
        try {
          await writeFile(`${this.cfgPath}.bak`, expected, "utf8");
        } catch {}
      }
      try {
        await writeTextFile(this.cfgPath, text, expected);
      } catch (e) {
        // A stale snapshot (the file was edited outside while the panel was
        // open): keep the panel's value on screen, but let the next watcher
        // poll bring us back in step with the disk.
        console.warn?.("notch-island: config save rejected:", e?.message ?? e);
        this.cfgRaw = expected;
        if (expected == null) {
          // The first save creates the file; retry once without the stale check.
          try {
            await writeTextFile(this.cfgPath, text, null);
            this.cfgRaw = text;
          } catch {}
        }
      }
    } catch (e) {
      console.warn?.("notch-island: cannot save config:", e?.message ?? e);
    }
  }

  watchConfig(cx) {
    cx.spawn(async (c) => {
      for (;;) {
        try {
          await c.sleep(800);
        } catch {
          break;
        }
        if (!this.winId) break;
        if (Date.now() - this.lastSaveAt < 900) continue;
        let raw = null;
        try {
          raw = await readFile(this.cfgPath, "utf8");
        } catch {
          continue;
        }
        if (raw == null || raw === this.cfgRaw) continue;
        this.cfgRaw = raw;
        if (this.applyLoadedConfig(raw)) {
          try {
            c.notify();
          } catch {
            break;
          }
        }
      }
    });
  }

  // ---- window frame --------------------------------------------------------
  /// The companion showed the notch only while Herdr was hidden (minimized,
  /// closed or closed to the tray), unless always_show is on. A notice or the
  /// settings panel pulls it out temporarily and it goes back afterwards.
  herdrHidden() {
    if (!this.configReady) return true;
    if (this.cfg.always_show) return true;
    if (typeof appWindow !== "function") return true;
    try {
      const w = appWindow();
      return w ? !w.visible : true;
    } catch {
      return true;
    }
  }

  /// The companion's show_notch(): presents or parks the window and resets
  /// the transient state. `freePos` survives hiding so the island returns to
  /// where it was dragged.
  setShown(show) {
    if (!this.winId) return;
    if (show === !this.hidden) return;
    this.hoverEpoch++;
    this.hovered = false;
    this.press = null;
    this.dragging = false;
    this.expanded = false;
    this.notice = null;
    this.noticeDetail = false;
    this.noticeLayout = null;
    this.queue = [];
    this.sliderDrag = null;
    this.settingsDrag = null;
    this.snapAnim = null;
    this.animating = false;
    this.tween = null;
    this.velW = 0;
    this.velH = 0;
    this.bodyW = this.dims.cw;
    this.bodyH = this.dims.ch;
    this.targetW = this.dims.cw;
    this.targetH = this.dims.ch;
    this.envW = this.baseEnvW();
    this.envH = this.baseEnvH();
    if (show) {
      this.hidden = false;
      this.maybeRefreshDisplays();
      // Re-seed the status map: transitions while hidden raise no notice.
      this.fresh = true;
      if (this.pinned) {
        this.freePos = null;
        this.morphT = 1;
      } else {
        this.morphT = this.freePos ? 0 : 1;
      }
      this.syncFrame();
    } else {
      this.hidden = true;
      this.syncFrame();
    }
  }

  // Wakes the main loop right away so an animation that starts from an idle
  // poll tick does not sit still until that tick's sleep ends.
  wakeLoop() {
    const w = this.loopWake;
    this.loopWake = null;
    if (w) {
      try {
        w();
      } catch {}
    }
  }

  // Sends a frame to the window only when its rounded geometry changed.
  sendFrame(x, y, w, h) {
    const rx = Math.round(x * 100) / 100;
    const ry = Math.round(y * 100) / 100;
    const rw = Math.round(w * 100) / 100;
    const rh = Math.round(h * 100) / 100;
    const key = `${rx},${ry},${rw},${rh}`;
    if (key === this.lastFrameKey) return;
    this.lastFrameKey = key;
    setWindowFrame(this.winId, { placement: "free", x: rx, y: ry, width: rw, height: rh });
    // The frame is applied by the host a moment later; without a redraw right
    // after it, the resized window keeps showing the previous surface clipped
    // or stretched for a frame (a blink/jolt when the animation settles).
    const ctx = this.redrawCtx;
    if (ctx && !this.redrawPending) {
      this.redrawPending = true;
      try {
        ctx.timer.after(1, (c) => {
          this.redrawPending = false;
          try {
            c.notify();
          } catch {}
        });
      } catch {
        this.redrawPending = false;
      }
    }
  }

  // Left edge of the island body inside the window canvas: the body stays
  // horizontally centered in the (possibly larger) animation envelope.
  bodyLeft() {
    return this.marginX() + Math.max(0, (this.envW - this.bodyW) / 2);
  }

  syncFrame() {
    if (!this.winId) return;
    if (this.hidden) {
      if (!this.parked) {
        this.parked = true;
        this.lastFrameKey = "";
        // Way off the virtual desktop: a hidden window keeps its placement
        // and size bookkeeping while nothing is on screen.
        this.frameX = -20000;
        this.frameY = 0;
        setWindowFrame(this.winId, { placement: "free", x: -20000, y: 0 });
      }
      return;
    }
    this.parked = false;
    if (this.settingsOpen) {
      this.frameX = this.settingsX;
      this.frameY = this.settingsY;
      this.frameW = SW;
      this.frameH = SH;
      this.sendFrame(this.settingsX, this.settingsY, SW, SH);
      this.syncRegion();
      return;
    }
    // One fixed envelope for every normal state: the window never resizes or
    // moves because the shape grew or shrank, so nothing shifts at settle.
    // The body is centered in it; syncRegion() clips the unused margins.
    this.envW = this.baseEnvW();
    this.envH = this.baseEnvH();
    const margin = this.marginX();
    const pad = this.shadowPad();
    const w = this.envW + margin * 2;
    const h = this.envH + pad;
    this.frameW = w;
    this.frameH = h;
    if (this.freePos) {
      const fx = this.freePos.cx - w / 2;
      const fy = this.freePos.top;
      this.frameX = fx;
      this.frameY = fy;
      this.sendFrame(fx, fy, w, h);
      this.syncRegion();
      return;
    }
    // Docked: top-center of the display the island belongs to. "notch"
    // placement would always center on the primary screen, so position a
    // docked island freely on whichever display is selected.
    const mon = this.dockDisplay();
    const fx = mon.x + (mon.width - w) / 2;
    const fy = mon.y + (this.notice || this.voice ? this.dims.gap : 0);
    this.frameX = fx;
    this.frameY = fy;
    this.sendFrame(fx, fy, w, h);
    this.syncRegion();
  }

  expandedHeight(count) {
    const d = this.dims;
    const rows = Math.max(1, Math.min(count, this.cfg.max_agents));
    const extra = count > this.cfg.max_agents ? 18 * d.s : 0;
    return d.barH + 2 * d.s + rows * 27 * d.s + extra + 26 * d.s;
  }

  targetSize() {
    let w = this.dims.cw;
    let h = this.dims.ch;
    if (this.voice) {
      w = VOICE_W * this.dims.s;
      h = VOICE_H * this.dims.s;
    } else if (this.notice) {
      if (this.noticeDetail && this.noticeLayout) {
        w = this.noticeLayout.width;
        h = this.noticeLayout.height;
      } else {
        w = this.dims.nw + 36 * this.dims.s;
        h = this.dims.nh;
      }
    } else if (this.expanded) {
      w = this.dims.ew;
      h = this.expandedHeight((agents() ?? []).length);
    }
    return { w, h };
  }

  applyTarget(k, zeta) {
    const { w, h } = this.targetSize();
    this.targetW = w;
    this.targetH = h;
    this.k = k;
    this.zeta = zeta;
    this.tween = null;
    if (!this.cfg.animation) {
      this.bodyW = w;
      this.bodyH = h;
      this.animating = false;
      this.velW = 0;
      this.velH = 0;
      this.syncFrame();
      return;
    }
    if (
      Math.abs(this.bodyW - w) < 0.06 &&
      Math.abs(this.bodyH - h) < 0.06 &&
      Math.abs(this.velW) < 0.6 &&
      Math.abs(this.velH) < 0.6
    ) {
      this.bodyW = w;
      this.bodyH = h;
      this.velW = 0;
      this.velH = 0;
      this.animating = false;
      this.syncFrame();
      return;
    }
    this.animating = true;
    this.animStartedAt = Date.now();
    this.syncFrame();
    this.wakeLoop();
  }

  // Expand/collapse use the same 300 ms cubic ease-out as the original
  // standalone notch app: fast start, smoothly decelerating, no overshoot.
  // The native window stays fixed and unclipped while it runs; the region
  // clip is applied again once the tween settles.
  applyTween(duration = 300) {
    const { w, h } = this.targetSize();
    this.targetW = w;
    this.targetH = h;
    this.tween = null;
    if (!this.cfg.animation) {
      this.bodyW = w;
      this.bodyH = h;
      this.animating = false;
      this.velW = 0;
      this.velH = 0;
      this.syncFrame();
      return;
    }
    if (Math.abs(this.bodyW - w) < 0.06 && Math.abs(this.bodyH - h) < 0.06) {
      this.bodyW = w;
      this.bodyH = h;
      this.velW = 0;
      this.velH = 0;
      this.animating = false;
      this.syncFrame();
      return;
    }
    this.tween = {
      fromW: this.bodyW,
      fromH: this.bodyH,
      toW: w,
      toH: h,
      duration,
    };
    this.velW = 0;
    this.velH = 0;
    this.animating = true;
    this.animStartedAt = Date.now();
    this.syncFrame();
    this.wakeLoop();
  }

  stepAnim(dt) {
    if (this.tween) {
      const a = this.tween;
      const t = clamp((Date.now() - this.animStartedAt) / Math.max(1, a.duration), 0, 1);
      const e = 1 - Math.pow(1 - t, 3);
      this.bodyW = a.fromW + (a.toW - a.fromW) * e;
      this.bodyH = a.fromH + (a.toH - a.fromH) * e;
      this.velW = 0;
      this.velH = 0;
      if (t >= 1) {
        this.bodyW = a.toW;
        this.bodyH = a.toH;
        this.animating = false;
        this.tween = null;
        this.animStartedAt = Date.now();
      }
      this.syncFrame();
      return;
    }
    const steps = dt > 0.024 ? 2 : 1;
    const sub = dt / steps;
    let w = this.bodyW;
    let h = this.bodyH;
    let vw = this.velW;
    let vh = this.velH;
    let settled = false;
    for (let i = 0; i < steps; i++) {
      const rw = spring(w, vw, this.targetW, this.k, this.zeta, sub);
      w = rw[0];
      vw = rw[1];
      const rh = spring(h, vh, this.targetH, this.k, this.zeta, sub);
      h = rh[0];
      vh = rh[1];
      settled = rw[2] && rh[2];
      if (settled) break;
    }
    this.bodyW = w;
    this.bodyH = h;
    this.velW = vw;
    this.velH = vh;
    if (settled) {
      this.animating = false;
      this.animStartedAt = Date.now();
    }
    this.syncFrame();
  }

  // Snap the island back to the top-center (after pinning or dropping near
  // the top edge), tweening position and the notch flare together.
  startSnap(mon = this.dockDisplay()) {
    const target = mon ?? this.dockDisplay();
    const from = this.freePos ?? { cx: this.dockCx(target), top: this.islandTop() };
    this.hoverEpoch++;
    this.dragging = false;
    if (!this.cfg.animation) {
      this.freePos = null;
      this.morphT = 1;
      this.snapAnim = null;
      this.syncFrame();
      return;
    }
    this.snapAnim = {
      t0: Date.now(),
      dur: 0.26,
      fromCx: from.cx,
      fromTop: from.top,
      toCx: target.x + target.width / 2,
      toTop: target.y,
      fromMorph: this.morphT,
      toMorph: 1,
    };
    this.animStartedAt = Date.now();
    this.wakeLoop();
  }

  stepSnap(now) {
    const a = this.snapAnim;
    if (!a) return false;
    const t = clamp((now - a.t0) / 1000 / a.dur, 0, 1);
    const e = t * t * (3 - 2 * t);
    this.morphT = a.fromMorph + (a.toMorph - a.fromMorph) * e;
    this.freePos = {
      cx: a.fromCx + (a.toCx - a.fromCx) * e,
      top: a.fromTop + (a.toTop - a.fromTop) * e,
    };
    if (t >= 1) {
      this.snapAnim = null;
      this.morphT = a.toMorph;
      if (a.toMorph >= 0.999) this.freePos = null;
      else this.freePos = { cx: a.toCx, top: a.toTop };
    }
    this.syncFrame();
    return true;
  }

  // ---- hover ---------------------------------------------------------------
  scheduleHoverExpand(cx, extraDelay, epoch) {
    if (this.hidden || this.settingsOpen || this.notice || this.voice || this.expanded || this.dragging || this.press || this.snapAnim) return;
    const delay = this.cfg.hover_delay_ms + extraDelay;
    const id = this.winId;
    cx.spawn(async (c) => {
      if (delay > 0) await c.sleep(delay);
      if (
        epoch !== this.hoverEpoch ||
        !this.hovered ||
        this.hidden ||
        this.expanded ||
        this.notice ||
        this.voice ||
        this.dragging ||
        this.press ||
        this.snapAnim ||
        this.settingsOpen ||
        !this.herdrHidden() ||
        id !== this.winId
      )
        return;
      this.expanded = true;
      this.applyTween(300);
      c.notify();
    });
  }

  onHover(hovered, cx) {
    if (hovered === this.hovered) return;
    this.hovered = hovered;
    const epoch = ++this.hoverEpoch;
    if (hovered) {
      this.scheduleHoverExpand(cx, 0, epoch);
    } else {
      if (!this.expanded) return;
      const delay = this.cfg.leave_delay_ms;
      const id = this.winId;
      cx.spawn(async (c) => {
        if (delay > 0) await c.sleep(delay);
        if (
          epoch !== this.hoverEpoch ||
          this.hovered ||
          !this.expanded ||
          this.dragging ||
          this.press ||
          this.settingsOpen ||
          id !== this.winId
        )
          return;
        this.expanded = false;
        this.applyTween(300);
        c.notify();
      });
    }
  }

  // ---- drag / pin -----------------------------------------------------------
  islandDown(e, cx) {
    if (this.settingsOpen || this.notice || this.voice) return;
    if (this.pinned) return;
    this.maybeRefreshDisplays();
    const scrX = this.frameX + e.position.x;
    const scrY = this.frameY + e.position.y;
    const home = this.dockDisplay();
    const curCx = this.freePos ? this.freePos.cx : this.dockCx(home);
    const curTop = this.freePos ? this.freePos.top : this.dockTop(home);
    this.press = {
      startX: scrX,
      startY: scrY,
      offCx: scrX - curCx,
      offTop: scrY - curTop,
      moved: false,
    };
    this.snapAnim = null;
    // Stop any pending hover expand/collapse while the press is down.
    this.hoverEpoch++;
    cx.notify();
  }

  islandMove(e, cx) {
    const p = this.press;
    if (!p || this.settingsOpen) return;
    const scrX = this.frameX + e.position.x;
    const scrY = this.frameY + e.position.y;
    if (!p.moved) {
      const dx = scrX - p.startX;
      const dy = scrY - p.startY;
      if (Math.hypot(dx, dy) < Math.max(4 * this.dims.s, 3)) return;
      p.moved = true;
      this.dragging = true;
      // An expanded panel stays expanded while dragged (it is drawn with the
      // smaller suspended corner radius); dropping it near the top collapses
      // and docks it in islandUp.
      this.snapAnim = null;
      this.hoverEpoch++;
    }
    // Follow the pointer across displays: clamp to the display under it, so
    // the island can cross onto a secondary screen beside the primary one.
    const wantCx = scrX - p.offCx;
    const wantTop = scrY - p.offTop;
    const scr = this.displayAt(wantCx, wantTop);
    const cxWanted = clamp(wantCx, scr.x, scr.x + scr.width);
    const topWanted = clamp(wantTop, scr.y, scr.y + Math.max(0, scr.height - 10));
    this.freePos = { cx: cxWanted, top: topWanted };
    if (this.dims.shape === "notch") {
      this.morphT = 1 - smoothstep(0, Math.max(1, this.dockThreshold()), topWanted - scr.y);
    }
    this.syncFrame();
    cx.notify();
  }

  islandUp(e, cx) {
    const p = this.press;
    this.press = null;
    if (!p) return;
    if (!p.moved) {
      cx.notify();
      return;
    }
    this.dragging = false;
    this.suppressClickUntil = Date.now() + 180;
    const top = this.islandTop();
    const home = this.freePos ? this.displayAt(this.freePos.cx, this.freePos.top) : this.dockDisplay();
    this.setDockDisplay(home);
    if (top - home.y <= this.dockThreshold()) {
      // Dropped near the top: collapse and snap into that display's notch.
      if (this.expanded) {
        this.expanded = false;
        this.applyTween(300);
      }
      this.startSnap(home);
    } else {
      if (this.dims.shape === "notch") {
        this.morphT = 1 - smoothstep(0, Math.max(1, this.dockThreshold()), top - home.y);
      }
      this.syncFrame();
    }
    // A drag keeps GPUI's hover state on the shape, so on_hover does not fire
    // again after release; restart the hover-expand delay ourselves when the
    // pointer is still over the island (after a dock the snap takes 0.26 s).
    const bx = this.bodyLeft();
    const inBody =
      e.position &&
      e.position.x >= bx &&
      e.position.x <= bx + this.bodyW &&
      e.position.y >= 0 &&
      e.position.y <= this.bodyH;
    if (inBody) {
      this.hovered = true;
      const epoch = ++this.hoverEpoch;
      this.scheduleHoverExpand(cx, top - home.y <= this.dockThreshold() ? 300 : 0, epoch);
    }
    cx.notify();
  }

  clickSuppressed() {
    if (this.suppressClickUntil && Date.now() < this.suppressClickUntil) {
      this.suppressClickUntil = 0;
      return true;
    }
    return false;
  }

  togglePin(cx) {
    this.pinned = !this.pinned;
    if (this.pinned && this.freePos) {
      if (this.expanded) {
        this.expanded = false;
        this.applyTween(300);
      }
      this.startSnap();
    } else if (this.pinned && !this.freePos) {
      this.morphT = 1;
    }
    cx.notify();
  }

  // ---- actions -------------------------------------------------------------
  openHerdr(cx, address) {
    cx.spawn(async () => {
      // A second launch raises the running window; `do agent.focus` then
      // selects the session in it.
      try {
        await exec("herdr-app", [], { timeout: 3000 });
      } catch {}
      if (address) {
        try {
          await exec("herdr-app", ["do", "agent.focus", "--terminal", address], { timeout: 5000 });
        } catch {}
      }
    });
  }

  clickRow(a, cx) {
    cx.stop_propagation();
    if (this.clickSuppressed()) return;
    this.expanded = false;
    this.applyTween(300);
    this.openHerdr(cx, a.address);
    cx.notify();
  }

  // ---- notices -------------------------------------------------------------
  buildNotice(a, status) {
    const name = programName(a);
    const where = a.space_name || a.title || "";
    const line = a.title || (status === "blocked" ? "有一个会话在等你" : "会话已完成");
    const p = a.program || {};
    const icon = p.icon || (p.key ? `icons/${p.key}.svg` : "");
    return {
      title: line,
      body: `${name} · ${where}`,
      level: status === "blocked" ? "attention" : "success",
      agent: true,
      icon,
      terminal: a.address || "",
    };
  }

  enqueueNotice(a, status) {
    this.queue.push(this.buildNotice(a, status));
  }

  showNotice() {
    const n = this.queue.shift();
    if (!n || this.notice || this.voice || this.settingsOpen) return;
    this.notice = n;
    this.noticeDetail = false;
    this.noticeLayout = null;
    this.expanded = false;
    this.hoverEpoch++;
    this.noticeDeadline = Date.now() + this.cfg.notification_seconds * 1000;
    this.playNoticeSound(n.level);
    this.applyTarget(300, 0.78);
  }

  dismissNotice(cx) {
    if (!this.notice) return;
    this.notice = null;
    this.noticeDetail = false;
    this.noticeLayout = null;
    this.applyTarget(340, 0.88);
    // The pointer may still rest on the island (GPUI sends no new hover event
    // when it never left), so pick the hover expand back up after a notice.
    if (cx && this.hovered && !this.expanded && this.herdrHidden()) {
      const epoch = ++this.hoverEpoch;
      this.scheduleHoverExpand(cx, 0, epoch);
    }
  }

  clickNotice(n, cx) {
    cx.stop_propagation();
    if (this.clickSuppressed()) return;
    if (!this.noticeDetail) {
      this.expandNoticeDetail(n, cx);
      return;
    }
    this.dismissNotice();
    this.openHerdr(cx, n.terminal || "");
    cx.notify();
  }

  expandNoticeDetail(n, cx) {
    const layout = this.buildNoticeDetail(n);
    if (!layout || layout.width <= 0 || layout.height <= 0) return;
    this.noticeDetail = true;
    this.noticeLayout = layout;
    this.noticeDeadline = Date.now() + this.cfg.notification_seconds * 1000;
    this.applyTarget(320, 0.78);
    cx.notify();
  }

  buildNoticeDetail(n) {
    const s = this.dims.s;
    const width = Math.max(300 * s, this.dims.nw + 36 * s);
    const padX = ND_PAD_X * s;
    const padTop = ND_PAD_TOP * s;
    const padBottom = ND_PAD_BOTTOM * s;
    const icon = ND_ICON * s;
    const iconGap = ND_ICON_GAP * s;
    const textX = padX + icon + iconGap;
    const textW = Math.max(40, width - textX - padX);
    const titleTrim = (n.title || "").trim();
    const bodyTrim = (n.body || "").trim();
    const titleText = titleTrim || bodyTrim;
    const bodyText = titleTrim ? bodyTrim : "";
    const titleFs = Math.max(13.5 * s, 9);
    const bodyFs = Math.max(12 * s, 9);
    const footFs = Math.max(11 * s, 8);
    const titleLh = titleFs * ND_TITLE_LH;
    const bodyLh = bodyFs * ND_BODY_LH;
    const titleStep = titleLh + ND_TITLE_EXTRA * s;
    const bodyStep = bodyLh + ND_BODY_EXTRA * s;
    const titleLines = titleText ? wrapNoticeText(titleText, titleFs, true, textW) : [];
    const bodyLines = bodyText ? wrapNoticeText(bodyText, bodyFs, false, textW) : [];
    const titleH = titleLines.length ? titleLines.length * titleStep - ND_TITLE_EXTRA * s : 0;
    const bodyH = bodyLines.length ? bodyLines.length * bodyStep - ND_BODY_EXTRA * s : 0;
    let contentH = Math.max(icon, titleH);
    if (bodyLines.length) contentH += ND_GAP_BODY * s + bodyH;
    const height = padTop + contentH + ND_GAP_FOOTER * s + ND_FOOTER_H * s + padBottom;
    return {
      width,
      height,
      s,
      padX,
      padTop,
      padBottom,
      icon,
      iconGap,
      textX,
      textW,
      titleFs,
      bodyFs,
      footFs,
      titleLh,
      bodyLh,
      titleStep,
      bodyStep,
      titleLines,
      bodyLines,
      titleH,
    };
  }

  playNoticeSound(level) {
    if (!this.cfg.sound) return;
    const choice = this.cfg.sound_choice;
    let name;
    if (["glass", "ping", "sosumi", "basso", "pop"].includes(choice)) name = choice;
    else if (choice === "asterisk") name = "glass";
    else if (choice === "exclamation") name = "sosumi";
    else if (choice === "question") name = "pop";
    else if (choice === "hand") name = "basso";
    else if (level === "error") name = "basso";
    else if (level === "warning") name = "sosumi";
    else if (level === "attention") name = "ping";
    else name = "glass";
    const path = `${appHome()}/mods/${MOD}/sounds/${name}.wav`;
    try {
      playSound(path, { volume: this.cfg.sound_volume });
    } catch {}
  }

  previewSound() {
    this.playNoticeSound("success");
  }

  // ---- settings ------------------------------------------------------------
  settingsColors() {
    const light = ["light", "cream", "glass-light"].includes(this.cfg.theme);
    return light ? SETTINGS_LIGHT : SETTINGS_DARK;
  }

  openSettings(cx) {
    if (this.settingsOpen) return;
    if (this.hidden) this.setShown(true);
    this.settingsOpen = true;
    this.settingsTab = 0;
    this.outsideArmed = false;
    this.outsideDown = false;
    this.hoverToggle = null;
    this.settingsDrag = null;
    this.sliderDrag = null;
    this.expanded = false;
    this.hovered = false;
    this.dragging = false;
    this.press = null;
    this.snapAnim = null;
    this.queue = [];
    this.notice = null;
    this.noticeDetail = false;
    this.noticeLayout = null;
    this.hoverEpoch++;
    this.animating = false;
    this.tween = null;
    this.bodyW = this.dims.cw;
    this.bodyH = this.dims.ch;
    this.targetW = this.dims.cw;
    this.targetH = this.dims.ch;
    this.envW = this.dims.cw;
    this.envH = this.dims.ch;
    this.velW = 0;
    this.velH = 0;
    const mon = this.dockDisplay();
    this.settingsX = Math.round(mon.x + Math.max(0, (mon.width - SW) / 2));
    this.settingsY = Math.round(mon.y + Math.max(0, (mon.height - SH) / 2));
    this.syncFrame();
    cx.notify();
  }

  closeSettings(cx) {
    if (!this.settingsOpen) return;
    this.settingsOpen = false;
    this.settingsDrag = null;
    this.sliderDrag = null;
    this.outsideArmed = false;
    this.outsideDown = false;
    this.hoverToggle = null;
    this.expanded = false;
    this.bodyW = this.dims.cw;
    this.bodyH = this.dims.ch;
    this.targetW = this.dims.cw;
    this.targetH = this.dims.ch;
    this.envW = this.baseEnvW();
    this.envH = this.baseEnvH();
    this.velW = 0;
    this.velH = 0;
    this.animating = false;
    this.tween = null;
    if (this.pinned) {
      this.freePos = null;
      this.morphT = 1;
    }
    // Like the companion: closing the panel hides the notch again when Herdr
    // itself is on screen; otherwise it drops back to the island (any queued
    // notice follows from the loop). A voice take in progress keeps it up.
    if (!this.herdrHidden() && !this.voice) {
      this.setShown(false);
      cx.notify();
      return;
    }
    if (this.voice) {
      this.applyTween(240);
      cx.notify();
      return;
    }
    this.syncFrame();
    cx.notify();
  }

  openJsonFile(cx) {
    cx.spawn(async () => {
      try {
        if (this.cfgRaw == null) await this.saveConfig();
        await exec("notepad.exe", [this.cfgPath], { timeout: 3000 });
      } catch {}
    });
  }

  applySetting(act, cx) {
    if (!act) return;
    if (act.type === "tab") {
      if (act.v >= 0 && act.v < 3) {
        this.settingsTab = act.v;
        cx.notify();
      }
      return;
    }
    if (act.type === "done") {
      this.closeSettings(cx);
      return;
    }
    if (act.type === "json") {
      this.openJsonFile(cx);
      return;
    }
    const cfg = this.cfg;
    let soundPreview = false;
    switch (act.type) {
      case "shape":
        cfg.shape = ["notch", "pill", "minimal"][act.v] ?? "notch";
        break;
      case "theme":
        cfg.theme = ["dark", "light", "cream", "glass-dark", "glass-light"][act.v] ?? "dark";
        break;
      case "scale":
        cfg.scale = clamp(Math.round(cfg.scale + act.delta), 50, 200);
        break;
      case "opacity":
        cfg.opacity = clamp(Math.round((cfg.opacity + act.delta) * 100) / 100, 0.2, 1);
        break;
      case "toggle":
        cfg[act.key] = !cfg[act.key];
        break;
      case "sound":
        cfg.sound_choice = ["auto", "glass", "sosumi", "pop", "basso"][act.v] ?? "auto";
        soundPreview = true;
        break;
      default:
        return;
    }
    this.cfg = normalizeConfig(cfg);
    this.dims = deriveDims(this.cfg);
    this.pal = derivePalette(this.cfg);
    this.shapeCache.clear();
    // The panel keeps its size; apply the change to the island and save.
    if (soundPreview) this.previewSound();
    this.scheduleSave(40);
    cx.notify();
  }

  beginSlider(act, x, min, max, integer, cx) {
    const trackX = 214 + 78; // row_x (content x + 16) + label column
    const trackW = 448 - 78 - 72 - 14;
    this.sliderDrag = { act, trackX, trackW, min, max, integer };
    this.applySliderAt(x);
    this.scheduleSave(120);
    cx.notify();
  }

  applySliderAt(x) {
    const s = this.sliderDrag;
    if (!s) return;
    const frac = clamp((x - s.trackX) / Math.max(1, s.trackW), 0, 1);
    let v = s.min + (s.max - s.min) * frac;
    v = s.integer ? Math.round(v) : Math.round(v * 100) / 100;
    const cfg = this.cfg;
    switch (s.act) {
      case "volume":
        cfg.sound_volume = clamp(v, 0.1, 1);
        break;
      case "notif":
        cfg.notification_seconds = clamp(v, 1, 60);
        break;
      case "maxicons":
        cfg.max_icons = Math.round(clamp(v, 0, 10));
        break;
      case "hover":
        cfg.hover_delay_ms = clamp(v, 0, 1000);
        break;
      case "leave":
        cfg.leave_delay_ms = clamp(v, 0, 1000);
        break;
      default:
        return;
    }
    this.dims = deriveDims(cfg);
    this.pal = derivePalette(cfg);
  }

  settingsDown(e, cx) {
    if (this.sliderDrag) return;
    this.settingsDrag = { offX: e.position.x, offY: e.position.y };
    cx.notify();
  }

  settingsMove(e, cx) {
    if (this.sliderDrag) {
      this.applySliderAt(e.position.x);
      cx.notify();
      return;
    }
    if (!this.settingsDrag) return;
    const mon = this.dockDisplay();
    const cursorX = this.settingsX + e.position.x;
    const cursorY = this.settingsY + e.position.y;
    let nx = cursorX - this.settingsDrag.offX;
    let ny = cursorY - this.settingsDrag.offY;
    nx = clamp(nx, mon.x - (SW - 120), mon.x + mon.width - 120);
    ny = clamp(ny, mon.y, mon.y + mon.height - 80);
    this.settingsX = Math.round(nx);
    this.settingsY = Math.round(ny);
    this.syncFrame();
    cx.notify();
  }

  settingsUp(e, cx) {
    if (this.sliderDrag) {
      const act = this.sliderDrag.act;
      this.sliderDrag = null;
      this.cfg = normalizeConfig(this.cfg);
      if (act === "volume") this.previewSound();
      this.scheduleSave(30);
      cx.notify();
      return;
    }
    if (this.settingsDrag) {
      this.settingsDrag = null;
      cx.notify();
    }
  }

  // ---- live data -----------------------------------------------------------
  // ---- voice typing ---------------------------------------------------------
  // Reads data/voice-state.json (written by the voice mod on every update).
  // Fast while a take is running, slower at rest; a missing, idle or stale
  // file means no take. A half-written file keeps the last good state.
  async pollVoice(now) {
    if (this.voiceReading || now < this.voiceNextAt) return false;
    this.voiceReading = true;
    let raw = null;
    let missing = false;
    try {
      raw = await readFile(this.voicePath, "utf8");
    } catch {
      raw = null;
      missing = true;
    } finally {
      this.voiceReading = false;
    }
    const at = Date.now();
    let next = null;
    if (raw != null) {
      let j;
      let parsed = true;
      try {
        j = JSON.parse(raw);
      } catch {
        parsed = false;
      }
      if (!parsed) {
        next = this.voice && at - this.voice.ts <= 2500 ? this.voice : null;
      } else if (!j || typeof j !== "object" || j.v !== 1) {
        next = null;
      } else {
        const phase = String(j.phase ?? "");
        const ts = Number(j.ts) || 0;
        if (phase === "idle" || !Object.prototype.hasOwnProperty.call(VOICE_PHASES, phase) || at - ts > 2500 || ts - at > 60000) {
          next = null;
        } else {
          const levels = Array.from({ length: 12 }, (_, i) => {
            const v = Number(Array.isArray(j.levels) ? j.levels[i] : 0) || 0;
            return Math.max(0, Math.min(1, v));
          });
          next = {
            phase,
            levels,
            preview: String(j.preview ?? ""),
            text: String(j.text ?? ""),
            error: String(j.error ?? ""),
            ts,
          };
        }
      }
    } else if (this.voice && at - this.voice.ts <= 2500) {
      // A write in progress can leave the file momentarily empty or absent:
      // keep the take on screen instead of dropping the pill and back.
      next = this.voice;
    }
    this.voiceNextAt = at + (next ? 45 : missing ? 250 : 120);
    const sig = next
      ? `${next.phase}|${next.error}|${next.preview}|${next.text}|${next.levels.map((v) => Math.round(v * 100)).join(",")}`
      : "";
    if (sig === this.voiceSig) return false;
    this.voiceSig = sig;
    this.voice = next;
    return true;
  }

  pollAgents(notify, list) {
    list = list ?? agents() ?? [];
    const next = new Map(list.filter((a) => a.address).map((a) => [a.address, a.status]));
    let dirty = false;
    // Like the companion's process_status(): state changes raise notices only
    // while the notch is the one on screen (Herdr hidden, or always_show).
    // Otherwise just keep the map current and let Herdr's toasts do the work.
    if (notify && !this.hidden) {
      if (this.fresh) {
        this.fresh = false;
      } else {
        for (const a of list) {
          if (!a.address) continue;
          const prev = this.statusMap ? this.statusMap.get(a.address) : undefined;
          if (prev === undefined) {
            if (a.status === "blocked") {
              this.enqueueNotice(a, a.status);
              dirty = true;
            }
          } else if (prev !== a.status && (a.status === "blocked" || a.status === "done")) {
            this.enqueueNotice(a, a.status);
            dirty = true;
          }
        }
      }
    }
    // The header (icons, rings, +N) follows the agent list. The old spin tick
    // rebuilt the whole island every 25 ms, which hid this; now a change in the
    // list is what asks for that rebuild.
    const prev = this.statusMap;
    this.statusMap = next;
    if (prev && prev.size !== next.size) dirty = true;
    else if (prev) {
      for (const [addr, st] of next) {
        if (prev.get(addr) !== st) {
          dirty = true;
          break;
        }
      }
    }
    return dirty;
  }

  spinning() {
    return !this.hidden && !this.notice && (agents() ?? []).some((a) => a.status === "working");
  }

  // The companion's notify/ queue, fed by the herdr-notch-toast forwarding
  // mod: Herdr's in-app toasts land there as req-<ms>-<rand>.json and the
  // notch shows them as its own notices. While Herdr is hidden, agent toasts
  // are skipped because the status poll above already raises those. Polled
  // like the companion did (every 700 ms shown, 1200 ms hidden).
  notifyDir() {
    return `${appHome()}/data/herdr-notch/notify`;
  }

  startNotifyFeed(cx) {
    cx.spawn(async () => {
      try {
        await mkdir(this.notifyDir(), { recursive: true });
      } catch {}
    });
  }

  async pollNotifyFiles() {
    if (this.notifyPolling) return;
    this.notifyPolling = true;
    try {
      let names = null;
      try {
        names = await readdir(this.notifyDir());
      } catch {
        return;
      }
      if (!Array.isArray(names)) return;
      const reqs = names.filter((n) => /^req-.*\.json$/i.test(n)).sort();
      for (const name of reqs) {
        if (this.notifySeen.has(name)) continue;
        this.notifySeen.add(name);
        const path = `${this.notifyDir()}/${name}`;
        let raw = null;
        try {
          raw = await readFile(path, "utf8");
        } catch {}
        // Drop it once read, like the companion (the name stays remembered
        // even if the delete fails).
        try {
          await unlink(path);
        } catch {}
        const n = this.parseNotifyRequest(name, raw);
        if (!n) continue;
        // While Herdr is hidden the agent's own completion/blocked change is
        // raised by the status poll above; skip its toast to avoid doubles.
        if (this.herdrHidden() && n.agent) continue;
        if (this.hidden) this.setShown(true);
        this.queue.push(n);
      }
      if (this.notifySeen.size > 500) {
        this.notifySeen = new Set(reqs.slice(-200));
      }
    } catch {
    } finally {
      this.notifyPolling = false;
    }
  }

  parseNotifyRequest(name, raw) {
    if (raw == null) return null;
    let n;
    try {
      n = JSON.parse(stripBom(raw));
    } catch {
      return null;
    }
    if (!n || typeof n !== "object") return null;
    const m = /^req-(\d+)-/.exec(name);
    const stamp = m ? Number(m[1]) : 0;
    // Stale requests (the companion also ignored anything older than 90 s).
    if (stamp && Date.now() - stamp > 90000) return null;
    const out = {
      title: String(n.title ?? ""),
      body: String(n.body ?? ""),
      level: String(n.level ?? "info"),
      agent: !!n.agent,
      icon: String(n.icon ?? ""),
      terminal: String(n.terminal ?? ""),
    };
    const list = agents() ?? [];
    if (out.terminal) {
      const a = list.find((x) => x.address === out.terminal);
      if (a) {
        const p = a.program || {};
        // Toast requests often carry no icon: look it up from the agent.
        if (p.icon) out.icon = p.icon;
        else if (p.key) out.icon = `icons/${p.key}.svg`;
        if (a.title) out.title = a.title;
        out.agent = true;
      }
    }
    // Herdr reports an agent's blocked toast as "error"; it is a warning that
    // needs attention, not a failure. Red stays for real errors.
    if (out.agent && out.level === "error") out.level = "attention";
    if (!out.title.trim() && !out.body.trim()) return null;
    return out;
  }

  // A press outside the settings panel closes it (the companion polled the
  // global mouse button for this; herdr.cursor() exposes the same state).
  checkSettingsOutsideClick(cx) {
    if (!this.settingsOpen || this.sliderDrag || this.settingsDrag) return;
    let c = null;
    try {
      if (typeof herdrHost.cursor === "function") c = herdrHost.cursor();
    } catch {
      c = null;
    }
    if (!c || !c.ok) return;
    const scale = this.screen().scale || 1;
    const x = c.x / scale;
    const y = c.y / scale;
    const inside =
      x >= this.settingsX && x <= this.settingsX + SW && y >= this.settingsY && y <= this.settingsY + SH;
    const down = !!c.left;
    const pressedNow = down && !this.outsideDown;
    this.outsideDown = down;
    if (!this.outsideArmed) {
      this.outsideArmed = true;
      return;
    }
    if (pressedNow && !inside) {
      this.closeSettings(cx);
    }
  }

  loop(cx) {
    cx.spawn(async (cx) => {
      this.redrawCtx = cx;
      let last = Date.now();
      let first = true;
      let prevBusy = false;
      let wait = 0;
      for (;;) {
        if (wait > 0) {
          // Sleep until the next tick, or until wakeLoop() says an animation
          // started and wants this tick right now.
          try {
            await Promise.race([cx.sleep(wait), new Promise((res) => { this.loopWake = res; })]);
          } catch {
            break;
          }
        }
        const wake = Date.now();
        if (first) {
          first = false;
          // The frame may have landed before the window was registered.
          this.syncFrame();
        }
        const busyNow = !this.hidden && (this.animating || this.snapAnim);
        let dt = clamp((wake - last) / 1000, 0.001, 0.04);
        if (busyNow && !prevBusy) {
          // The animation just began: advance from the moment its target
          // changed instead of banking the idle poll sleep into the first
          // frame, which used to make the motion start with a jump.
          const started = this.animStartedAt || wake;
          dt = clamp((wake - started) / 1000, 0.001, 0.024);
        }
        prevBusy = busyNow;
        const now = wake;
        last = now;
        let dirty = false;
        let ringDirty = false;
        let spinning = false;
        try {
          // Shown while Herdr is hidden (or always_show); a pending notice, a
          // voice take or the settings panel pulls it out while Herdr is visible.
          const herdrHidden = this.herdrHidden();
          const list = agents() ?? [];
          const prevVoiceOn = !!this.voice;
          let voiceChanged = false;
          try {
            voiceChanged = await this.pollVoice(now);
          } catch {}
          if (voiceChanged) dirty = true;
          const voiceOn = !!this.voice;
          const want = herdrHidden || !!this.notice || voiceOn || this.queue.length > 0 || this.settingsOpen;
          if (want === this.hidden) {
            this.setShown(want);
            dirty = true;
          }
          if (voiceOn !== prevVoiceOn) {
            if (voiceOn) {
              // A take takes the island over: drop hover/notice/drag state and
              // spring out to the wide voice pill.
              this.hoverEpoch++;
              this.expanded = false;
              this.notice = null;
              this.noticeDetail = false;
              this.noticeLayout = null;
              this.noticeDeadline = 0;
              this.hoverToggle = null;
              this.press = null;
              this.dragging = false;
              if (!this.hidden && !this.settingsOpen) this.applyTween(240);
            } else if (!this.hidden && !this.settingsOpen) {
              // The take ended: shrink back, and pick hover expansion up again
              // if the pointer still rests on the island.
              if (this.hovered && !this.expanded && !this.notice && this.herdrHidden()) {
                const epoch = ++this.hoverEpoch;
                this.scheduleHoverExpand(cx, 0, epoch);
              }
            }
            dirty = true;
          }
          if (voiceOn && (this.voice.phase === "starting" || this.voice.phase === "finishing")) {
            dirty = true; // spins the mic/status glyph even when the file text is unchanged
          }
          if (!this.hidden) {
            if (this.snapAnim) {
              this.stepSnap(now);
              dirty = true;
            }
            if (this.animating) {
              this.stepAnim(dt);
              dirty = true;
            }
            spinning = !this.notice && !voiceOn && list.some((a) => a.status === "working");
            if (spinning) {
              // Only the ring views move; the island's own description is unchanged.
              this.spin = (this.spin + 4.5833 * dt) % TAU;
              ringDirty = true;
            }
          }
          if (this.pollAgents(herdrHidden, list)) dirty = true;
          if (now >= this.nextNotifyPoll) {
            this.nextNotifyPoll = now + (this.hidden ? 1200 : 700);
            this.pollNotifyFiles();
          }
          if (this.saveDue && now >= this.saveDue) {
            this.saveDue = 0;
            this.saveConfig();
          }
          if (this.suppressClickUntil && now > this.suppressClickUntil) this.suppressClickUntil = 0;
          if (!this.hidden && this.settingsOpen) {
            this.checkSettingsOutsideClick(cx);
          } else if (!this.hidden && !this.settingsOpen) {
            // The expanded panel's height follows the session count.
            const wantH = this.expanded && !this.notice && !this.voice ? this.expandedHeight(list.length) : null;
            if (wantH !== null && Math.abs(wantH - this.targetH) > 0.1) {
              this.applyTarget(this.k, this.zeta);
              dirty = true;
            }
            if (this.notice) {
              if (this.hovered) {
                // A compact notice waits 300 ms after the pointer leaves; a
                // detail card gets the full notification time to be read.
                const hold = this.noticeDetail ? this.cfg.notification_seconds * 1000 : 300;
                this.noticeDeadline = now + hold;
              } else if (now >= this.noticeDeadline) {
                this.dismissNotice(cx);
                dirty = true;
              }
            } else if (this.queue.length && !this.voice && !this.expanded && !this.animating && !this.hovered && !this.dragging && !this.press) {
              this.showNotice();
              dirty = true;
            }
          }
        } catch {
          break;
        }
        if (dirty) {
          try {
            cx.notify();
          } catch {
            break;
          }
        }
        if (ringDirty) {
          try {
            for (const r of this.ringMounted) cx.notify(r);
          } catch {
            break;
          }
        }
        // Pace the next tick: while animating, aim for one ~60 Hz period and
        // subtract the time this tick already spent. The requested sleep stays
        // below the 15.6 ms Windows timer tick: asking for 16 ms crosses two
        // ticks and stretches every frame to ~31 ms (a visibly choppy 30 fps).
        const busyAfter = !this.hidden && (this.animating || this.snapAnim);
        const frameMs = this.hidden
          ? 150
          : busyAfter
            ? 12
            : this.settingsOpen
              ? 50
              : this.voice
                ? 45
                : spinning
                  ? 33
                  : this.notice
                    ? 25
                    : 100;
        const spent = Date.now() - wake;
        wait = busyAfter ? Math.max(2, frameMs - spent) : frameMs;
      }
    });
  }

  // ---- drawing -------------------------------------------------------------
  shapeParams(w, h, pc, morph, isDetail) {
    const d = this.dims;
    const s = d.s;
    const pillR = Math.min(h * 0.5, w * 0.5);
    if (d.shape === "minimal") {
      return { flare: 0, flareH: 0, radius: h * 0.5, roundR: h * 0.5, t: 0 };
    }
    if (d.shape === "pill") {
      const cap = 15 * s + (26 * s - 15 * s) * pc;
      const r = Math.min(pillR, cap);
      return { flare: 0, flareH: 0, radius: r, roundR: r, t: 0 };
    }
    const flare = 5 * s + (d.flare - 5 * s) * pc;
    const flareH = 8 * s + (d.flareH - 8 * s) * pc;
    const limit = d.radius * Math.min(w / Math.max(1, d.ew), 1);
    const notchR = 12.5 * s + (limit - 12.5 * s) * pc;
    const want = 16 * s;
    let roundR;
    if (isDetail) roundR = Math.min(want, pillR);
    else roundR = pillR + (Math.min(want, pillR) - pillR) * Math.max(0, pc);
    return { flare, flareH, radius: notchR, roundR, t: clamp(morph, 0, 1) };
  }

  paths(w, h, pc, morph, isDetail, bx) {
    const d = this.dims;
    const s = d.s;
    const key = `${d.shape}|${Math.round(s * 100)}|${Math.round(d.flare * 10)}|${Math.round(d.radius * 10)}|${isDetail ? 1 : 0}|${Math.round(bx * 20)}|${Math.round(w * 20)}|${Math.round(h * 20)}|${Math.round(pc * 200)}|${Math.round(morph * 100)}`;
    const hit = this.shapeCache.get(key);
    if (hit) return hit;
    const sp = this.shapeParams(w, h, pc, morph, isDetail);
    const pts = morphPolygon(bx, 0, w, h, sp.flare, sp.flareH, sp.radius, sp.roundR, sp.t);
    let fill = null;
    let rim = null;
    try {
      fill = PathBuilder.fill().add_polygon(pts, true).build();
      rim = PathBuilder.stroke(1).add_polygon(pts, true).build();
    } catch {}
    // The companion drew a blurred, slightly lowered copy of the outline.
    // Stack inflated copies at the fitted alphas above. They are built for
    // every size, including the in-between sizes of the expand/collapse
    // spring, so the shadow moves with the shape instead of popping in once
    // the animation settles.
    const shadows = [];
    for (const layer of SHADOW_LAYERS) {
      const dd = layer.d * s;
      const spts = morphPolygon(
        bx - dd,
        SHADOW_DY * s - dd,
        w + 2 * dd,
        h + 2 * dd,
        sp.flare + dd,
        sp.flareH,
        sp.radius + dd,
        sp.roundR + dd,
        sp.t,
        8,
        8,
      );
      let path = null;
      try {
        path = PathBuilder.fill().add_polygon(spts, true).build();
      } catch {}
      if (path) shadows.push({ path, a: layer.a });
    }
    const out = { fill, rim, shadows };
    // Every animated frame has a fresh geometry, so old entries are dead
    // weight: their path command lists are large JS object graphs and keeping
    // hundreds of them made QuickJS collections long enough to blow the
    // render time budget (which shows the "could not be re-rendered" strip).
    // A handful still covers idle re-renders (same size every tick).
    if (this.shapeCache.size > 16) this.shapeCache.clear();
    this.shapeCache.set(key, out);
    return out;
  }

  bgLayer(w, h, pc, morph, isDetail, bx) {
    const ps = this.paths(w, h, pc, morph, isDetail, bx);
    const margin = this.marginX();
    const pad = this.shadowPad();
    const layer = div().absolute().top(0).left(0).w(this.envW + margin * 2).h(this.envH + pad);
    if (ps.shadows.length) {
      for (const s of ps.shadows) {
        const a = Math.round(s.a * 255);
        if (a <= 0) continue;
        layer.child(window.paint_path(s.path, rgba(0, 0, 0, a)).absolute().top(0).left(0).size_full());
      }
    }
    if (ps.fill) {
      layer.child(
        window.paint_path(ps.fill, Background.linear_gradient(180, this.pal.top, this.pal.bg)).absolute().top(0).left(0).size_full(),
      );
    }
    if (ps.rim) {
      layer.child(window.paint_path(ps.rim, this.pal.rim).absolute().top(0).left(0).size_full());
    }
    return layer;
  }

  iconEl(a, size) {
    const info = iconInfo(a);
    if (info.tint) return svg(info.path).size(size).flex_none().text_color(info.color);
    return image(info.path).size(size).flex_none();
  }

  // The working ring: an almost closed golden circle, bright at its head and
  // fading out along the tail (the same reading as Herdr's own list).
  ringEl() {
    const s = this.dims.s;
    const r = 5.5 * s;
    const lw = 2 * s;
    const rr = r - lw / 2;
    const span = TAU * 0.9;
    const steps = 24;
    const box = div().w(r * 2).h(r * 2).flex_none().relative();
    const pt = (a) => [r + rr * Math.cos(a), r + rr * Math.sin(a)];
    // The companion's round caps overlapped, building the tail alpha up from
    // 34/255 to about 0.4. The constant part of the arc is one continuous
    // stroke (smooth); only the bright gradient near the head is segmented.
    const headT = 0.72;
    const headStep = Math.floor(steps * headT);
    const tailAlpha = Math.round((1 - Math.pow(1 - 34 / 255, 4)) * 255);
    let basePath = null;
    try {
      const b = PathBuilder.stroke(lw);
      const p0 = pt(this.spin);
      b.move_to(p0[0], p0[1]);
      for (let i = 1; i <= headStep; i++) {
        const p = pt(this.spin + span * (i / steps));
        b.line_to(p[0], p[1]);
      }
      basePath = b.build();
    } catch {}
    if (basePath) {
      box.child(window.paint_path(basePath, rgba(196, 166, 104, tailAlpha)).absolute().top(0).left(0).size_full());
    }
    for (let i = 0; i < steps; i++) {
      const t0 = i / steps;
      const t1 = (i + 1) / steps;
      if (t1 <= headT) continue;
      const a0 = this.spin + span * t0 - 0.02;
      const a1 = this.spin + span * t1 + 0.02;
      const fade = Math.pow(clamp((t1 - headT) / (1 - headT), 0, 1), 1.3);
      const baseA = (34 + 221 * fade) / 255;
      const alpha = Math.round((1 - Math.pow(1 - baseA, 4)) * 255);
      const col = rgba(mix8(196, 245, fade), mix8(166, 218, fade), mix8(104, 158, fade), alpha);
      const p0 = pt(a0);
      const p1 = pt(a1);
      let path = null;
      try {
        path = PathBuilder.stroke(lw).move_to(p0[0], p0[1]).line_to(p1[0], p1[1]).build();
      } catch {}
      if (path) box.child(window.paint_path(path, col).absolute().top(0).left(0).size_full());
    }
    return box;
  }

  // Header icons: layoutW is the width the row is laid out for (the collapsed
  // or expanded width), while the row is centered on the body (the current
  // body width is this.bodyW). During expand/collapse the two layouts stay put
  // and cross-fade, instead of reflowing the icon count every frame.
  header(layoutW, expandedLook, alpha = 1) {
    const d = this.dims;
    const s = d.s;
    const list = this.sorted;
    const iconSize = 15 * s;
    const ringW = 11 * s;
    const iconGap = 7 * s;
    const groupGap = 10 * s;
    const rightPad = (expandedLook ? 34 : 23) * s;
    const avail = Math.max(0, layoutW - rightPad);
    const dotW = (a) => (a.status === "working" ? iconGap + ringW : 0);
    const p = this.pal;
    const maxIcons = Math.max(0, this.cfg.max_icons);
    const showIcons = this.cfg.show_icons && maxIcons > 0;
    let shown = showIcons ? Math.min(list.length, Math.max(0, list.length)) : 0;
    let plusText = "";
    if (showIcons) {
      for (;;) {
        const series = list.slice(0, shown).reduce((sum, a) => sum + iconSize + dotW(a), 0) + Math.max(0, shown - 1) * groupGap;
        plusText = shown < list.length ? `+${list.length - shown}` : "";
        const plus = plusText ? plusWidth(plusText) * s + groupGap : 0;
        if (shown === 0 || series + plus <= avail) break;
        shown--;
      }
    }
    const centerW = expandedLook ? Math.max(0, layoutW - 34 * s) : layoutW;
    const row = h_flex().gap(groupGap).items_center();
    if (showIcons) {
      for (const a of list.slice(0, shown)) {
        const g = h_flex().items_center().gap(iconGap).flex_none().child(this.iconEl(a, iconSize));
        if (a.status === "working") {
          const slot = this.ringCursor++;
          const ring = this.ringViews?.[slot];
          if (ring) {
            this.ringMounted.push(ring);
            g.child(ring);
          } else {
            g.child(this.ringEl());
          }
        }
        row.child(g);
      }
      if (plusText) {
        row.child(div().text_size(Math.max(10 * s, 7.5)).text_color(p.dim).child(plusText));
      }
    }
    // Centered on the body: both the collapsed and expanded layouts use this
    // same anchor, so their icons stay where they are while the shape grows.
    return div()
      .absolute()
      .top(0)
      .left((this.bodyW - layoutW) / 2)
      .w(centerW)
      .h(Math.min(d.barH, this.bodyH))
      .opacity(alpha)
      .flex()
      .items_center()
      .justify_center()
      .child(row);
  }

  // layoutW is the expanded panel width; the rows keep that width and are
  // centered on the current body (`w`), so while the shape's width springs
  // they are revealed by the clip instead of sliding left and right with the
  // moving edges. At rest w === layoutW and nothing changes.
  listEl(layoutW, w, reveal) {
    const d = this.dims;
    const s = d.s;
    const p = this.pal;
    const top = d.barH + 2 * s;
    const x = (w - layoutW) / 2 + 12 * s;
    const rw = layoutW - 24 * s;
    const rowH = 25 * s;
    const rowGap = 2 * s;
    const list = this.sorted;
    const wrap = v_flex().absolute().left(x).top(top).w(rw).opacity(reveal).gap(rowGap);
    if (list.length === 0) {
      wrap.child(
        div().flex_none().pt(8 * s).pl(6 * s).child(div().text_size(Math.max(11.5 * s, 9)).text_color(p.dim).child("没有运行中的会话")),
      );
    } else {
      const max = Math.max(1, this.cfg.max_agents);
      list.slice(0, max).forEach((a) => {
        const st = STATUS[a.status] ?? STATUS.idle;
        const name = programName(a);
        const sub = a.space_name || a.pane_name || a.title || "";
        const label = sub ? `${name} · ${sub}` : name;
        const row = h_flex()
          .id(`notch-row-${a.address}`)
          .w(rw)
          .h(rowH)
          .flex_none()
          .rounded(8 * s)
          .items_center()
          .pl(7 * s)
          .pr(7 * s)
          .cursor_pointer()
          .hover((style) => style.bg(p.rowHover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.clickRow(a, cx))
          .child(this.iconEl(a, 17 * s))
          .child(
            div()
              .ml(8 * s)
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(Math.max(11.5 * s, 9))
              .text_color(p.fg)
              .child(label),
          )
          .child(div().ml(8 * s).flex_none().text_size(Math.max(10 * s, 8)).text_color(st.color).child(st.label));
        wrap.child(row);
      });
      if (list.length > max) {
        wrap.child(
          div()
            .h(18 * s)
            .ml(7 * s)
            .flex()
            .items_center()
            .text_size(Math.max(10 * s, 8))
            .text_color(p.dim)
            .child(`还有 ${list.length - max} 个会话`),
        );
      }
    }
    // The footer follows the rows in the layout, so while the shape grows or
    // shrinks it is clipped with them instead of sliding over the last row.
    wrap.child(
      div()
        .h(17 * s)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .child(div().text_size(Math.max(10.5 * s, 8.5)).text_color(p.dim).child("点击打开 Herdr")),
    );
    return wrap;
  }

  // Like listEl: positions are in the fixed expanded width (layoutW), centered
  // on the body (`w`), so the buttons stay put while the width springs.
  buttons(layoutW, w, alpha) {
    const s = this.dims.s;
    const p = this.pal;
    const size = 18 * s;
    const x0 = (w - layoutW) / 2;
    const btn = (id, icon, color, hoverColor, right, action) =>
      div()
        .id(id)
        .absolute()
        .top(6 * s)
        .left(right ? x0 + layoutW - 12 * s - size : x0 + 12 * s)
        .size(size)
        .rounded(5 * s)
        .opacity(alpha)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover((style) => style.bg(p.buttonHover))
        .on_hover((hovered, cx) => {
          if (hovered) this.hoverBtn = id;
          else if (this.hoverBtn === id) this.hoverBtn = null;
          cx.notify();
        })
        // The panel's own click opens Herdr; these buttons must not fall
        // through to it, nor start a drag.
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          action(cx);
        })
        .child(svg(icon).size(14 * s).flex_none().text_color(this.hoverBtn === id ? hoverColor : color));
    const pinIcon = this.pinned ? "mods/notch-island/pin.svg" : "mods/notch-island/pin-off.svg";
    return [
      btn("notch-settings-btn", "mods/notch-island/settings.svg", p.dim, p.fg, false, (cx) => this.openSettings(cx)),
      btn("notch-pin-btn", pinIcon, this.pinned ? p.pin : p.dim, this.pinned ? p.pin : p.fg, true, (cx) => this.togglePin(cx)),
    ];
  }

  noticeEl(w, h, n) {
    const d = this.dims;
    const s = d.s;
    const p = this.pal;
    const compact = h < 38 * s;
    const st = LEVEL[n.level] ?? LEVEL.info;
    const badgeR = (compact ? 10 : 13) * s;
    const badgeCx = (compact ? 8 * s : 10) + badgeR;
    const badgeCy = h / 2;
    const line = n.title || n.body || "";
    // Center the icon box on the badge anchor (the old /2 on the compact size
    // put the 18px icon 4.5px right and 4.5px below the text).
    const iconSize = compact ? 18 * s : 22;
    const iconPath = noticeIcon(n);
    // herdr.png has a 10% transparent margin on each side; measure the text
    // gap from its visible edge so it matches the gap to the status label.
    const iconRight = badgeCx + iconSize / 2 - (iconPath === HERDR_ICON ? iconSize * 0.1 : 0);
    const gap = compact ? 6 * s : 10;
    // The level is shown as a right-aligned label, like the session rows'
    // status text, instead of a status dot.
    const statusFs = Math.max(10 * s, 8);
    const statusRight = compact ? 12 * s : 14;
    const statusW = textWidth(st.label, statusFs, false);
    // Text sits centered in the space between the icon and the status label,
    // with the same gap on both sides, so long titles truncate evenly.
    const tx = iconRight + gap;
    const textW = Math.max(20, w - statusRight - statusW - gap - tx);
    const left = div()
      .absolute()
      .left(badgeCx - iconSize / 2)
      .top(badgeCy - iconSize / 2)
      .child(image(iconPath).size(iconSize).flex_none());
    const status = div()
      .absolute()
      .right(statusRight)
      .top(0)
      .h(h)
      .flex()
      .items_center()
      .text_size(statusFs)
      .text_color(st.badge)
      .whitespace_nowrap()
      .child(st.label);
    const titleFs = compact ? Math.max(10.5 * s, 9) : Math.max(13 * s, 10);
    return [
      left,
      div()
        .absolute()
        .left(tx)
        .top(0)
        .h(h)
        .w(textW)
        .flex()
        .items_center()
        .overflow_hidden()
        .child(
          div()
            .w(textW)
            .text_size(titleFs)
            .font_bold()
            .text_color(p.fg)
            .text_center()
            .whitespace_nowrap()
            .overflow_hidden()
            .text_ellipsis()
            .child(line),
        ),
      status,
    ];
  }

  noticeDetailEl(w, h, n, layout) {
    const s = layout.s;
    const p = this.pal;
    const st = LEVEL[n.level] ?? LEVEL.info;
    const els = [];
    // Left icon: the Agent's program icon, else the Herdr icon (aligned with
    // the first title line).
    const iconCy = layout.padTop + Math.max(layout.titleLh, layout.icon) / 2;
    const iconTop = iconCy - layout.icon / 2;
    els.push(div().absolute().left(layout.padX).top(iconTop).child(image(noticeIcon(n)).size(layout.icon).flex_none()));
    layout.titleLines.forEach((line, i) => {
      els.push(
        div()
          .absolute()
          .left(layout.textX)
          .top(layout.padTop + i * layout.titleStep)
          .w(layout.textW)
          .text_size(layout.titleFs)
          .line_height(`${(layout.titleFs * ND_TITLE_LH).toFixed(1)}px`)
          .font_bold()
          .text_color(p.fg)
          .whitespace_nowrap()
          .overflow_hidden()
          .text_ellipsis()
          .child(line),
      );
    });
    if (layout.bodyLines.length) {
      const bodyTop = layout.padTop + layout.titleH + ND_GAP_BODY * s;
      layout.bodyLines.forEach((line, i) => {
        els.push(
          div()
            .absolute()
            .left(layout.textX)
            .top(bodyTop + i * layout.bodyStep)
            .w(layout.textW)
            .text_size(layout.bodyFs)
            .line_height(`${(layout.bodyFs * ND_BODY_LH).toFixed(1)}px`)
            .text_color(p.dim)
            .whitespace_nowrap()
            .overflow_hidden()
            .text_ellipsis()
            .child(line),
        );
      });
    }
    // Footer: level label on the left (plain text like the session rows and
    // the compact notice), "click again to open" on the right.
    const footTop = h - layout.padBottom - ND_FOOTER_H * s;
    els.push(
      div()
        .absolute()
        .left(layout.textX)
        .top(footTop)
        .h(ND_FOOTER_H * s)
        .flex()
        .items_center()
        .text_size(layout.footFs)
        .text_color(st.badge)
        .whitespace_nowrap()
        .child(st.label),
    );
    els.push(
      div()
        .absolute()
        .right(layout.padX)
        .top(footTop)
        .h(ND_FOOTER_H * s)
        .flex()
        .items_center()
        .text_size(layout.footFs)
        .text_color(p.dim)
        .whitespace_nowrap()
        .child("再次点击打开"),
    );
    return els;
  }

  // The voice pill's contents: mic glyph, loudness meter (or phase glyph),
  // the live preview / final text (tail kept in view) and a status label.
  voiceEl(w, h, v) {
    const s = this.dims.s;
    const p = this.pal;
    const phase = v.phase;
    const info = VOICE_PHASES[phase] ?? VOICE_PHASES.starting;
    const accent = info.color;
    const iconSize = 18 * s;
    const meterX = 36 * s;
    const meterW = 58 * s;
    const gap = 8 * s;
    const right = 12 * s;
    const statusFs = Math.max(10 * s, 8);
    const statusW = textWidth(info.label, statusFs, false);
    const tx = meterX + meterW + gap;
    const textW = Math.max(20 * s, w - right - statusW - gap - tx);
    const titleFs = Math.max(12 * s, 9.5);
    const bars = phase === "starting" || phase === "listening";
    let text = "";
    if (phase === "listening") text = v.preview || "正在聆听…";
    else if (phase === "starting") text = "正在启动麦克风…";
    else if (phase === "finishing") text = v.preview || "识别中…";
    else if (phase === "done") text = v.text || v.preview || "已输入";
    else text = v.error || "语音输入失败";
    text = text.replace(/\s+/g, " ").trim();
    const fitted = fitTail(text, titleFs, true, Math.max(8, textW - 4 * s));
    const dimText = phase === "starting" || (phase === "listening" && !v.preview) || (phase === "finishing" && !v.preview);
    const textColor = phase === "error" ? accent : dimText ? p.dim : p.fg;

    const els = [
      div()
        .absolute()
        .left(12 * s)
        .top((h - iconSize) / 2)
        .size(iconSize)
        .flex()
        .items_center()
        .justify_center()
        .child(svg("mods/notch-island/mic.svg").size(iconSize).flex_none().text_color(accent)),
    ];
    if (bars) {
      const meter = h_flex().absolute().left(meterX).top(0).h(h).w(meterW).gap(2 * s).items_center().justify_center();
      for (let i = 0; i < 12; i++) {
        const l = v.levels?.[i] ?? 0;
        meter.child(div().id(`voice-bar-${i}`).w(3 * s).h((3 + Math.round(l * 17)) * s).rounded(1.5 * s).bg(accent));
      }
      els.push(meter);
    } else {
      const glyph = phase === "finishing" ? VOICE_SPIN[Math.floor(Date.now() / 80) % VOICE_SPIN.length] : phase === "error" ? "!" : "✓";
      els.push(
        div()
          .absolute()
          .left(meterX)
          .top(0)
          .w(meterW)
          .h(h)
          .flex()
          .items_center()
          .justify_center()
          .text_size(Math.max(16 * s, 11))
          .font_bold()
          .text_color(accent)
          .child(glyph),
      );
    }
    els.push(
      div()
        .absolute()
        .left(tx)
        .top(0)
        .w(textW)
        .h(h)
        .flex()
        .items_center()
        .justify_center()
        .overflow_hidden()
        .child(div().text_size(titleFs).font_bold().text_color(textColor).whitespace_nowrap().child(fitted)),
    );
    els.push(
      div()
        .absolute()
        .right(right)
        .top(0)
        .h(h)
        .flex()
        .items_center()
        .text_size(statusFs)
        .text_color(accent)
        .whitespace_nowrap()
        .child(info.label),
    );
    return els;
  }

  island(id) {
    this.ringCursor = 0;
    this.ringMounted = [];
    const sorted = sortAgents(agents() ?? []);
    this.sorted = sorted;
    const d = this.dims;
    const s = d.s;
    const p = this.pal;
    const margin = this.marginX();
    const pad = this.shadowPad();
    const w = this.bodyW;
    const h = this.bodyH;
    const voice = this.voice;
    const notice = voice ? null : this.notice;
    const pill = !!notice || !!voice;
    const isDetail = notice && this.noticeDetail && this.noticeLayout;
    const pc = pill ? 0 : clamp((w - d.cw) / Math.max(1, d.ew - d.cw), 0, 1);
    const morph = pill ? 0 : this.morphT;
    const expandedLook = !pill && (this.expanded || pc > 0.35);
    const reveal = !pill && (this.expanded || pc > 0) ? smoothstep(0.55, 0.92, pc) : 0;
    const bx = this.bodyLeft();

    const body = div()
      .id("notch-island")
      .absolute()
      .top(0)
      .left(bx)
      .w(w)
      .h(h)
      // The animation keeps the native window at its larger envelope, so the
      // window edge no longer clips the shrinking body: clip it here, or the
      // list rows/footer spill outside the shape while it collapses.
      .overflow_hidden()
      .on_hover((hovered, cx) => this.onHover(hovered, cx))
      .on_mouse_down("left", (e, cx) => this.islandDown(e, cx))
      .on_window_mouse_move((e, cx) => this.islandMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.islandUp(e, cx))
      .on_click((_e, cx) => {
        if (this.clickSuppressed()) return;
        if (voice) return; // the voice pill is informational: clicks don't open Herdr
        if (notice) this.clickNotice(notice, cx);
        else if (!this.dragging) this.openHerdr(cx, "");
      });

    if (!pill) {
      // Cross-fade the compact notch header with the expanded one using fixed
      // layouts, so icons never pop in/out or shift while the shape animates.
      const compactAlpha = 1 - smoothstep(0.06, 0.3, pc);
      const expandedAlpha = smoothstep(0.34, 0.62, pc);
      if (compactAlpha > 0.01) body.child(this.header(d.cw, false, compactAlpha));
      if (expandedAlpha > 0.01) body.child(this.header(d.ew, true, expandedAlpha));
    }
    if (!pill && expandedLook && reveal > 0.02) {
      body.child(this.listEl(d.ew, w, reveal));
    }
    if (expandedLook) {
      const buttonAlpha = smoothstep(0.5, 0.85, pc);
      if (buttonAlpha > 0.01) for (const b of this.buttons(d.ew, w, buttonAlpha)) body.child(b);
    }
    if (voice) {
      for (const el of this.voiceEl(w, h, voice)) body.child(el);
    } else if (notice) {
      if (isDetail) {
        for (const el of this.noticeDetailEl(w, h, notice, this.noticeLayout)) body.child(el);
      } else {
        for (const el of this.noticeEl(w, h, notice)) body.child(el);
      }
    }

    const canvasW = this.envW + margin * 2;
    const canvas = div()
      .id("notch-canvas")
      .w(canvasW)
      .h(this.envH + pad)
      .relative()
      .when(this.cfg.opacity < 0.999, (el) => el.opacity(this.cfg.opacity))
      .child(this.bgLayer(w, h, pc, morph, !!isDetail, bx))
      .child(body);
    return canvas;
  }

  // ---- settings drawing ----------------------------------------------------
  settingsNavItem(c, id, label, idx, icon, selected, onAct) {
    const y = 44 + idx * 39;
    const tileCol = idx === 0 ? c.tileAccent : idx === 1 ? c.tileViolet : c.tileDim;
    const item = div()
      .id(id)
      .absolute()
      .left(10)
      .top(y)
      .w(SIDEBAR_W - 20)
      .h(36)
      .rounded(8)
      .when(selected, (el) => el.bg(c.navSel))
      .when(!selected, (el) => el.hover((style) => style.bg(c.navHover)))
      .flex()
      .items_center()
      .pl(12)
      .gap(8)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onAct(cx);
      });
    if (selected) {
      item.child(div().absolute().left(1).top(9).w(3).h(18).rounded(2).bg(c.accent));
    }
    item.child(
      div()
        .size(25)
        .rounded(8)
        .bg(tileCol)
        .flex()
        .items_center()
        .justify_center()
        .flex_none()
        .child(svg(icon).size(15).text_color("#FFFFFF")),
    );
    item.child(div().text_size(13).text_color(selected ? c.fg : c.navFg).child(label));
    return item;
  }

  settingsJsonItem(c) {
    const y = SH - 46;
    return div()
      .id("settings-json")
      .absolute()
      .left(10)
      .top(y)
      .w(SIDEBAR_W - 20)
      .h(36)
      .rounded(8)
      .hover((style) => style.bg(c.navHover))
      .flex()
      .items_center()
      .pl(12)
      .gap(8)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.applySetting({ type: "json" }, cx);
      })
      .child(
        div()
          .size(25)
          .rounded(8)
          .bg(c.tileJson)
          .flex()
          .items_center()
          .justify_center()
          .flex_none()
          .child(div().text_size(10.5).font_bold().text_color("#FFFFFF").child("{}")),
      )
      .child(div().text_size(12.5).text_color(c.navFg).child("打开 JSON 文件"));
  }

  settingsSegmented(c, id, x, y, options, onPick) {
    const row = h_flex().id(id).absolute().left(x).top(y).p(3).gap(2).rounded(8).bg(c.segBg);
    options.forEach((opt, i) => {
      const selected = opt.selected;
      // Fixed option width (labels are 2–4 CJK characters): keeps the control
      // compact and the hit geometry predictable.
      const w = Math.max(40, textWidth(opt.label, 12, false) + 16);
      const item = div()
        .id(`${id}-${i}`)
        .w(w)
        .h(26)
        .rounded(6)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(selected, (el) => el.bg(c.segSel))
        .when(!selected, (el) => el.hover((style) => style.bg(c.hoverOverlay)))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onPick(i, cx);
        })
        .child(div().text_size(12).text_color(selected ? c.segFg : c.segMuted).child(opt.label));
      row.child(item);
    });
    return row;
  }

  settingsRowLabel(c, rowX, rowY, rowH, label) {
    return div()
      .absolute()
      .left(rowX)
      .top(rowY + (rowH - 20) / 2)
      .h(20)
      .flex()
      .items_center()
      .text_size(13.5)
      .text_color(c.fg)
      .child(label);
  }

  settingsDivider(c, rowX, y, rowW) {
    return div().absolute().left(rowX).top(y).w(rowW).h(1).bg(c.divider);
  }

  settingsToggleRow(c, rowX, rowY, rowW, title, desc, on, onToggle) {
    const id = `toggle-${title}`;
    const hovered = this.hoverToggle === id;
    const light = ["light", "cream", "glass-light"].includes(this.cfg.theme);
    // Same colours and geometry as the companion's draw_settings_row_toggle:
    // a 34x20 track with a 14px knob inset 3px, centred vertically, with the
    // hover tint on the whole row.
    const hoverOff = light ? "#B4BBC7" : "#64646A";
    const trackCol = on ? (hovered ? "#38C766" : c.switchOn) : hovered ? hoverOff : c.switchOff;
    const knobX = on ? 24 : 10; // knob centre inside the 34px track
    const row = div()
      .id(id)
      .absolute()
      .left(rowX)
      .top(rowY)
      .w(rowW)
      .h(52)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onToggle(cx);
      })
      .on_hover((h, cx) => {
        if (h) {
          if (this.hoverToggle !== id) {
            this.hoverToggle = id;
            cx.notify();
          }
        } else if (this.hoverToggle === id) {
          this.hoverToggle = null;
          cx.notify();
        }
      });
    row.child(
      div().absolute().left(0).top(8).text_size(13.5).text_color(c.fg).child(title),
    );
    row.child(
      div().absolute().left(0).top(27).text_size(11.5).text_color(c.muted).child(desc),
    );
    const track = div()
      .absolute()
      .left(rowW - 34)
      .top(16)
      .w(34)
      .h(20)
      .rounded(10)
      .bg(trackCol);
    track.child(
      div()
        .absolute()
        .left(knobX - 7.6)
        .top(2.9)
        .size(15.2)
        .rounded(7.6)
        .bg("#0000002E"),
    );
    track.child(
      div()
        .absolute()
        .left(knobX - 7)
        .top(3)
        .size(14)
        .rounded(7)
        .bg(c.knob),
    );
    row.child(track);
    return row;
  }

  settingsStepperRow(c, rowX, rowY, rowW, title, value, canMinus, canPlus, onMinus, onPlus) {
    const row = div().absolute().left(rowX).top(rowY).w(rowW).h(44);
    row.child(div().absolute().left(0).top(12).h(20).flex().items_center().text_size(13.5).text_color(c.fg).child(title));
    const btn = (id, right, glyph, enabled, act) => {
      const x = rowW - 46 - 6 - 26 - 6 - 26 + (right ? 26 + 6 : 0);
      return div()
        .id(id)
        .absolute()
        .left(x)
        .top(9)
        .size(26)
        .rounded(7)
        .bg(c.control)
        .when(!enabled, (el) => el.opacity(0.45))
        .when(enabled, (el) => el.hover((style) => style.bg(c.controlHover)))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (enabled) act(cx);
        })
        .child(div().text_size(14).text_color(c.controlFg).child(glyph));
    };
    row.child(btn(`step-${title}-minus`, false, "−", canMinus, onMinus));
    row.child(btn(`step-${title}-plus`, true, "+", canPlus, onPlus));
    row.child(
      div()
        .absolute()
        .left(rowW - 46)
        .top(0)
        .w(46)
        .h(44)
        .flex()
        .items_center()
        .justify_center()
        .text_size(13)
        .text_color(c.muted)
        .child(value),
    );
    return row;
  }

  settingsSliderRow(c, rowX, rowY, rowW, title, value, frac, act, min, max, integer) {
    const trackW = rowW - 78 - 72 - 14;
    const row = div().absolute().left(rowX).top(rowY).w(rowW).h(44);
    row.child(div().absolute().left(0).top(12).w(78).h(20).text_size(13.5).text_color(c.fg).child(title));
    row.child(
      div()
        .absolute()
        .left(rowW - 72)
        .top(0)
        .w(72)
        .h(44)
        .flex()
        .items_center()
        .justify_end()
        .text_size(13)
        .text_color(c.muted)
        .child(value),
    );
    const fillW = Math.max(5, trackW * clamp(frac, 0, 1));
    const active = this.sliderDrag && this.sliderDrag.act === act;
    // Hit area: the row's slider zone, 10px wider on each side of the track.
    const hit = div()
      .id(`slider-${act}`)
      .absolute()
      .left(78 - 10)
      .top(0)
      .w(trackW + 20)
      .h(44)
      .cursor_pointer()
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.beginSlider(act, e.position.x, min, max, integer, cx);
      });
    hit.child(
      div().absolute().left(10).top(19.5).w(trackW).h(5).rounded(2.5).bg(c.switchOff),
    );
    hit.child(
      div()
        .absolute()
        .left(10)
        .top(19.5)
        .w(fillW)
        .h(5)
        .rounded(2.5)
        .bg(active ? c.accentHover : c.accent),
    );
    const kx = trackW * clamp(frac, 0, 1);
    hit.child(
      div().absolute().left(10 + kx - 8.5).top(13.5).size(17).rounded(8.5).bg(active ? c.accentHover : c.accent),
    );
    hit.child(div().absolute().left(10 + kx - 5.5).top(16.5).size(11).rounded(5.5).bg(c.knob));
    row.child(hit);
    return row;
  }

  settingsHint(c, x, y, text) {
    return div().absolute().left(x).top(y).text_size(11.5).text_color(c.hint).child(text);
  }

  settingsContent(c) {
    const cx = SIDEBAR_W + 22;
    const cw = SW - SIDEBAR_W - 44;
    const rowX = cx + 16;
    const rowW = cw - 32;
    const cardY = 74;
    const title = ["外观", "行为", "交互"][clamp(this.settingsTab, 0, 2)];
    const els = [
      div().absolute().left(cx).top(16).text_size(18).font_bold().text_color(c.fg).child(title),
      this.settingsHint(c, cx, 52, ["岛体", "显示与通知", "悬停与收起"][this.settingsTab]),
    ];
    if (this.settingsTab === 0) {
      els.push(div().absolute().left(cx).top(cardY).w(cw).h(192).rounded(10).bg(c.card));
      let ry = cardY + 8;
      const shapeIdx = ["notch", "pill", "minimal"].indexOf(this.cfg.shape);
      els.push(this.settingsRowLabel(c, rowX, ry, 44, "形状"));
      els.push(
        this.settingsSegmented(
          c,
          "settings-shape",
          rowX + 84,
          ry + 6,
          ["刘海", "胶囊", "细条"].map((label, i) => ({ label, selected: i === shapeIdx })),
          (i, cx2) => this.applySetting({ type: "shape", v: i }, cx2),
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      const themeIdx = ["dark", "light", "cream", "glass-dark", "glass-light"].indexOf(this.cfg.theme);
      els.push(this.settingsRowLabel(c, rowX, ry, 44, "主题"));
      els.push(
        this.settingsSegmented(
          c,
          "settings-theme",
          rowX + 84,
          ry + 6,
          ["深色", "浅色", "奶油", "毛玻璃深", "毛玻璃浅"].map((label, i) => ({ label, selected: i === themeIdx })),
          (i, cx2) => this.applySetting({ type: "theme", v: i }, cx2),
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsStepperRow(
          c,
          rowX,
          ry,
          rowW,
          "缩放",
          `${Math.round(this.cfg.scale)}%`,
          this.cfg.scale > 50,
          this.cfg.scale < 200,
          (cx2) => this.applySetting({ type: "scale", delta: -5 }, cx2),
          (cx2) => this.applySetting({ type: "scale", delta: 5 }, cx2),
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsStepperRow(
          c,
          rowX,
          ry,
          rowW,
          "不透明度",
          `${Math.round(this.cfg.opacity * 100)}%`,
          this.cfg.opacity > 0.2,
          this.cfg.opacity < 1,
          (cx2) => this.applySetting({ type: "opacity", delta: -0.05 }, cx2),
          (cx2) => this.applySetting({ type: "opacity", delta: 0.05 }, cx2),
        ),
      );
      els.push(this.settingsHint(c, cx, cardY + 192 + 12, "外观修改会立即应用到刘海并写入 config.json。"));
    } else if (this.settingsTab === 1) {
      const cardH = 16 + 52 * 4 + 44 + 44 * 3;
      els.push(div().absolute().left(cx).top(cardY).w(cw).h(cardH).rounded(10).bg(c.card));
      let ry = cardY + 8;
      els.push(
        this.settingsToggleRow(c, rowX, ry, rowW, "始终显示", "Herdr 可见时也保持刘海显示", this.cfg.always_show, (cx2) =>
          this.applySetting({ type: "toggle", key: "always_show" }, cx2),
        ),
      );
      ry += 52;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsToggleRow(c, rowX, ry, rowW, "显示 Agent 图标", "收起时在刘海内列出各会话图标", this.cfg.show_icons, (cx2) =>
          this.applySetting({ type: "toggle", key: "show_icons" }, cx2),
        ),
      );
      ry += 52;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsToggleRow(c, rowX, ry, rowW, "动画", "展开、收起和形变使用弹簧过渡", this.cfg.animation, (cx2) =>
          this.applySetting({ type: "toggle", key: "animation" }, cx2),
        ),
      );
      ry += 52;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsToggleRow(c, rowX, ry, rowW, "通知提示音", "状态通知弹出时播放系统提示音", this.cfg.sound, (cx2) =>
          this.applySetting({ type: "toggle", key: "sound" }, cx2),
        ),
      );
      ry += 52;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      const soundIdx = { auto: 0, glass: 1, ping: 1, asterisk: 1, sosumi: 2, exclamation: 2, pop: 3, question: 3, basso: 4, hand: 4 }[
        this.cfg.sound_choice
      ] ?? 0;
      els.push(this.settingsRowLabel(c, rowX, ry, 44, "通知声音"));
      els.push(
        this.settingsSegmented(
          c,
          "settings-sound",
          rowX + 84,
          ry + 6,
          ["默认", "提示", "警告", "询问", "错误"].map((label, i) => ({ label, selected: i === soundIdx })),
          (i, cx2) => this.applySetting({ type: "sound", v: i }, cx2),
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      const vol = this.cfg.sound_volume;
      els.push(
        this.settingsSliderRow(
          c,
          rowX,
          ry,
          rowW,
          "提示音音量",
          `${Math.round(vol * 100)}%`,
          (vol - 0.1) / 0.9,
          "volume",
          0.1,
          1,
          false,
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      const secs = this.cfg.notification_seconds;
      els.push(
        this.settingsSliderRow(
          c,
          rowX,
          ry,
          rowW,
          "通知时长",
          `${Math.round(secs)} 秒`,
          (secs - 1) / 59,
          "notif",
          1,
          60,
          true,
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsSliderRow(
          c,
          rowX,
          ry,
          rowW,
          "最多图标",
          String(this.cfg.max_icons),
          this.cfg.max_icons / 10,
          "maxicons",
          0,
          10,
          true,
        ),
      );
      els.push(this.settingsHint(c, cx, cardY + cardH + 12, "通知设置在刘海收起后同样生效。"));
    } else {
      els.push(div().absolute().left(cx).top(cardY).w(cw).h(104).rounded(10).bg(c.card));
      let ry = cardY + 8;
      els.push(
        this.settingsSliderRow(
          c,
          rowX,
          ry,
          rowW,
          "悬停展开",
          `${Math.round(this.cfg.hover_delay_ms)} ms`,
          this.cfg.hover_delay_ms / 1000,
          "hover",
          0,
          1000,
          true,
        ),
      );
      ry += 44;
      els.push(this.settingsDivider(c, rowX, ry, rowW));
      els.push(
        this.settingsSliderRow(
          c,
          rowX,
          ry,
          rowW,
          "离开收起",
          `${Math.round(this.cfg.leave_delay_ms)} ms`,
          this.cfg.leave_delay_ms / 1000,
          "leave",
          0,
          1000,
          true,
        ),
      );
      els.push(this.settingsHint(c, cx, cardY + 104 + 12, "悬停延迟控制鼠标停留多久后展开；离开延迟可避免擦边立刻收起。"));
    }
    return els;
  }

  settingsView() {
    const c = this.settingsColors();
    const root = div()
      .id("notch-settings")
      .w(SW)
      .h(SH)
      .relative()
      .rounded(14)
      .bg(c.bg)
      .on_mouse_down("left", (e, cx) => this.settingsDown(e, cx))
      .on_window_mouse_move((e, cx) => this.settingsMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.settingsUp(e, cx));

    root.child(div().absolute().left(0).top(0).w(SIDEBAR_W).h(SH).rounded_l(14).bg(c.sidebar));
    root.child(div().absolute().left(SIDEBAR_W - 1).top(8).w(1).h(SH - 16).bg(c.line));
    root.child(div().absolute().left(22).top(14).text_size(11).text_color(c.label).child("设置"));
    root.child(
      this.settingsNavItem(c, "settings-tab-0", "外观", 0, "mods/notch-island/icon-appearance.svg", this.settingsTab === 0, (cx) =>
        this.applySetting({ type: "tab", v: 0 }, cx),
      ),
    );
    root.child(
      this.settingsNavItem(c, "settings-tab-1", "行为", 1, "mods/notch-island/icon-behavior.svg", this.settingsTab === 1, (cx) =>
        this.applySetting({ type: "tab", v: 1 }, cx),
      ),
    );
    root.child(
      this.settingsNavItem(c, "settings-tab-2", "交互", 2, "mods/notch-island/icon-interaction.svg", this.settingsTab === 2, (cx) =>
        this.applySetting({ type: "tab", v: 2 }, cx),
      ),
    );
    root.child(this.settingsJsonItem(c));

    // Done button (top-right).
    root.child(
      div()
        .id("settings-done")
        .absolute()
        .left(SW - 22 - 68)
        .top(14)
        .w(68)
        .h(30)
        .rounded(8)
        .bg(c.accent)
        .hover((style) => style.bg(c.accentHover))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.applySetting({ type: "done" }, cx);
        })
        .child(div().text_size(13).font_bold().text_color("#FFFFFF").child("完成")),
    );
    for (const el of this.settingsContent(c)) root.child(el);
    return root;
  }

  anchor() {
    const t = theme();
    const open = (windows() ?? []).some((w) => w.mod === MOD);
    return h_flex()
      .size_full()
      .items_center()
      .justify_center()
      .child(
        div()
          .id("notch-anchor")
          .px(8)
          .py(2)
          .rounded(5)
          .text_size(11)
          .cursor_pointer()
          .text_color(open ? t.muted : t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click(() => {
            if (!open) this.open();
          })
          .child(open ? "Island on" : "Open island"),
      );
  }

  render() {
    const p = props() ?? {};
    if (!p.window) return this.anchor();
    if (!this.winId) this.winId = p.window;
    if (!this.screenData && p.screen) this.screenData = p.screen;
    if (this.settingsOpen) return this.settingsView();
    return this.island(p.window);
  }
}
