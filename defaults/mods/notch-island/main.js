// The built-in Windows 11 notch bar, in its own native window.
//
// Herdr opens this window at start on Windows unless settings.json has
// "notch": false. It is the same island the older companion helper drew: a
// dark, top-centre notch (163 x 30) with the running agents' icons; a working
// agent has a golden ring after its icon. Hovering it expands a panel listing
// every session (name - space, state); clicking a session brings Herdr
// forward and focuses it, clicking anywhere else only brings Herdr forward.
// A session that starts waiting for you or finishes raises a pill notice.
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
import { agents, props, windows, openWindow, setWindowFrame, exec, theme } from "herdr";

// ---- geometry (logical pixels; the old notch's scale 100) -------------------
const MOD = "notch-island";
const COLLAPSED_W = 163;
const COLLAPSED_H = 30;
const EXPANDED_W = 419;
const BAR_H = 30;
const MAX_AGENTS = 8;
const TOP_GAP = 6;
// Room left and right of the island for the flared shoulders (and a soft
// edge). The window is wider than the island; the island sits centred.
const MARGIN_X = 20;
// Room below the island for the soft drop shadow, as the companion's canvas
// had (a blurred, slightly lowered copy of the outline). Stacked layers of
// the outline inflated by `d` and drawn at alpha `a`, picked so the darkness
// under the bottom edge matches the companion's blur (about 0.3 at the edge,
// fading out over 19px).
const SHADOW_PAD = 20;
const SHADOW_DY = 1;
const SHADOW_LAYERS = [
  { d: 0, a: 0.0476 },
  { d: 2, a: 0.0766 },
  { d: 4, a: 0.0398 },
  { d: 6, a: 0.058 },
  { d: 8, a: 0.034 },
  { d: 10, a: 0.036 },
  { d: 12, a: 0.0166 },
  { d: 14, a: 0.0194 },
  { d: 16, a: 0.0141 },
  { d: 18, a: 0.006 },
];

// ---- palette (the old glass-dark theme) ------------------------------------
const P = {
  bg: "#161618E6",
  top: "#242426E6",
  fg: "#F4F4F6",
  dim: "#9A9AA2",
  rim: "#FFFFFF26",
  rowHover: "#FFFFFF12",
  buttonHover: "#FFFFFF1A",
  pin: "#E5C07B",
};
const STATUS = {
  blocked: { label: "等你", color: "#F23046" },
  working: { label: "工作中", color: "#E5C07B" },
  done: { label: "完成", color: "#30D158" },
  idle: { label: "空闲", color: "#8E8E99" },
};
const LEVEL = {
  error: { badge: "#FF4A55", glyph: "!" },
  attention: { badge: "#F5A524", glyph: "!" },
  warning: { badge: "#F5A524", glyph: "!" },
  success: { badge: "#30D158", glyph: "✓" },
  info: { badge: "#4AA8FF", glyph: "i" },
};
const NOTICE_W = 334 * (30 / 44) * 0.8 + 36; // 218.2: icon area + pill

const PI = Math.PI;
const TAU = PI * 2;

// ---- helpers ---------------------------------------------------------------
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const mix8 = (a, b, t) => Math.round(a + (b - a) * t);
function rgba(r, g, b, a) {
  const h = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}${h(a)}`;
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

function expandedHeight(count) {
  const rows = Math.max(1, Math.min(count, MAX_AGENTS));
  const extra = count > MAX_AGENTS ? 18 : 0;
  return BAR_H + 2 + rows * 27 + extra + 26;
}

// The island outline: a rectangle with flared shoulders at the top and a
// rounded bottom. At t = 1 it is the docked notch; t = 0 is a plain pill of
// `roundRadius`.
function morphPolygon(x, y, w, h, flare, flareH, notchRadius, roundRadius, t) {
  t = clamp(t, 0, 1);
  const pillR = clamp(roundRadius, 0, Math.min(h * 0.5, w * 0.5));
  const botR = pillR + (notchRadius - pillR) * t;
  const topR = pillR * (1 - t);
  const wingMax = flare * t;
  const fh = Math.min(flareH * t, h * 0.5);
  const rows = [];
  const topZone = clamp(Math.max(fh, topR, 0.5), 0.5, h);
  const n = 20;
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
  const nc = 20;
  for (let i = 1; i <= nc; i++) {
    const a = (i / nc) * (PI / 2);
    rows.push([y + h - botR + botR * Math.sin(a), x + botR - botR * Math.cos(a), x + w - botR + botR * Math.cos(a)]);
  }
  const pts = [];
  for (const r of rows) pts.push([r[2], r[0]]);
  for (let i = rows.length - 1; i >= 0; i--) pts.push([rows[i][1], rows[i][0]]);
  return pts;
}

// The shape parameters at an expansion progress `pc` (0 = collapsed notch,
// 1 = expanded panel). `t` blends to a floating pill when `t` < 1.
function shapeParams(w, h, pc, t) {
  const pillR = Math.min(h * 0.5, w * 0.5);
  const flare = 5 + (17.6 - 5) * pc;
  const flareH = 8 + (16 - 8) * pc;
  const limit = 33 * Math.min(w / EXPANDED_W, 1);
  const notchR = 12.5 + (limit - 12.5) * pc;
  const radius = pillR + (notchR - pillR) * t;
  const want = Math.min(16, pillR);
  const roundR = pillR + (want - pillR) * Math.max(0, pc);
  return { flare, flareH, radius, roundR };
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

// "N" roughly, for the +N count: the real width only decides whether an icon
// still fits, so a close estimate is enough.
const plusWidth = (text) => text.length * 5.6;

export default class NotchIsland extends View {
  init(p, cx) {
    // A mod window's copy gets its props through props(), not init().
    this.winId = p?.window ?? props()?.window ?? null;
    this.expanded = false;
    this.hovered = false;
    this.hoverEpoch = 0;
    this.pinned = true;
    this.hoverBtn = null;
    this.bodyW = COLLAPSED_W;
    this.bodyH = COLLAPSED_H;
    this.targetW = COLLAPSED_W;
    this.targetH = COLLAPSED_H;
    this.velW = 0;
    this.velH = 0;
    this.animating = false;
    this.shadowAlpha = 1;
    this.k = 330;
    this.zeta = 0.7;
    this.spin = 0;
    this.notice = null;
    this.noticeDeadline = 0;
    this.queue = [];
    this.statusMap = null;
    this.sorted = [];
    this.shapeCache = new Map();

    if (!this.winId) {
      // A copy in a layout opens the island window once if nothing else has.
      if (!(windows() ?? []).some((w) => w.mod === MOD)) this.open();
      return;
    }
    // The window Herdr opened is sized for the old spec: settle it on the
    // notch's own canvas (margins for the shoulders, top at the screen edge).
    this.syncFrame();
    this.loop(cx);
  }

  open() {
    return openWindow({ mod: MOD, width: COLLAPSED_W + MARGIN_X * 2, height: COLLAPSED_H, y: 0, noActivate: true });
  }

  // ---- window frame --------------------------------------------------------
  syncFrame() {
    if (!this.winId) return;
    setWindowFrame(this.winId, {
      y: this.notice ? TOP_GAP : 0,
      width: this.bodyW + MARGIN_X * 2,
      height: this.bodyH + SHADOW_PAD,
    });
  }

  applyTarget(k, zeta) {
    let w = COLLAPSED_W;
    let h = COLLAPSED_H;
    if (this.notice) {
      w = NOTICE_W;
    } else if (this.expanded) {
      w = EXPANDED_W;
      h = expandedHeight((agents() ?? []).length);
    }
    this.targetW = w;
    this.targetH = h;
    this.k = k;
    this.zeta = zeta;
    this.shadowAlpha = 0;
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
    this.syncFrame();
  }

  stepAnim(dt) {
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
    if (settled) this.animating = false;
    this.syncFrame();
  }

  // ---- hover ---------------------------------------------------------------
  onHover(hovered, cx) {
    if (hovered === this.hovered) return;
    this.hovered = hovered;
    const epoch = ++this.hoverEpoch;
    if (hovered) {
      if (this.notice || this.expanded) return;
      const id = this.winId;
      cx.spawn(async (c) => {
        await c.sleep(200);
        if (epoch !== this.hoverEpoch || !this.hovered || this.expanded || this.notice || id !== this.winId) return;
        this.expanded = true;
        this.applyTarget(330, 0.7);
        c.notify();
      });
    } else {
      if (!this.expanded) return;
      const id = this.winId;
      cx.spawn(async (c) => {
        await c.sleep(120);
        if (epoch !== this.hoverEpoch || this.hovered || !this.expanded || id !== this.winId) return;
        this.expanded = false;
        this.applyTarget(620, 1.0);
        c.notify();
      });
    }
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
    this.expanded = false;
    this.applyTarget(620, 1.0);
    this.openHerdr(cx, a.address);
    cx.notify();
  }

  clickNotice(n, cx) {
    cx.stop_propagation();
    this.dismissNotice();
    this.openHerdr(cx, n.terminal || "");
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
      icon,
      terminal: a.address || "",
    };
  }

  enqueueNotice(a, status) {
    this.queue.push(this.buildNotice(a, status));
  }

  showNotice() {
    const n = this.queue.shift();
    if (!n || this.notice) return;
    this.notice = n;
    this.expanded = false;
    this.hoverEpoch++;
    this.noticeDeadline = Date.now() + 5000;
    this.applyTarget(300, 0.78);
  }

  dismissNotice() {
    if (!this.notice) return;
    this.notice = null;
    this.applyTarget(340, 0.88);
  }

  // ---- live data -----------------------------------------------------------
  pollAgents() {
    const list = agents() ?? [];
    if (!this.statusMap) {
      // First look seeds the map: agents already waiting at start do not
      // raise a notice.
      this.statusMap = new Map(list.filter((a) => a.address).map((a) => [a.address, a.status]));
      return false;
    }
    const next = new Map();
    let dirty = false;
    for (const a of list) {
      if (!a.address) continue;
      next.set(a.address, a.status);
      const prev = this.statusMap.get(a.address);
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
    this.statusMap = next;
    return dirty;
  }

  spinning() {
    return !this.notice && (agents() ?? []).some((a) => a.status === "working");
  }

  loop(cx) {
    cx.spawn(async (cx) => {
      let last = Date.now();
      let first = true;
      for (;;) {
        const frameMs = this.animating || this.shadowAlpha < 1 ? 16 : this.spinning() || this.notice ? 33 : 100;
        try {
          await cx.sleep(frameMs);
        } catch {
          break;
        }
        if (first) {
          first = false;
          // The frame may have landed before the window was registered.
          this.syncFrame();
        }
        const now = Date.now();
        const dt = clamp((now - last) / 1000, 0.001, 0.04);
        last = now;
        let dirty = false;
        try {
          if (this.animating) {
            this.stepAnim(dt);
            dirty = true;
          } else if (this.shadowAlpha < 1) {
            // The shadow fades in over the settle, like the companion did.
            this.shadowAlpha = Math.min(1, this.shadowAlpha + dt / 0.11);
            dirty = true;
          }
          if (this.spinning()) {
            this.spin = (this.spin + 4.5833 * dt) % TAU;
            dirty = true;
          }
          if (this.pollAgents()) dirty = true;
          // The expanded panel's height follows the session count.
          const wantH = this.expanded && !this.notice ? expandedHeight((agents() ?? []).length) : null;
          if (wantH !== null && Math.abs(wantH - this.targetH) > 0.1) {
            this.applyTarget(this.k, this.zeta);
            dirty = true;
          }
          if (this.notice) {
            if (this.hovered) this.noticeDeadline = now + 300;
            else if (now >= this.noticeDeadline) {
              this.dismissNotice();
              dirty = true;
            }
          } else if (this.queue.length && !this.expanded && !this.animating && !this.hovered) {
            this.showNotice();
            dirty = true;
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
      }
    });
  }

  // ---- drawing -------------------------------------------------------------
  paths(w, h, pc, t) {
    const key = `${Math.round(w * 20)}|${Math.round(h * 20)}|${Math.round(pc * 200)}|${Math.round(t * 100)}`;
    const hit = this.shapeCache.get(key);
    if (hit) return hit;
    const sp = shapeParams(w, h, pc, t);
    const pts = morphPolygon(MARGIN_X, 0, w, h, sp.flare, sp.flareH, sp.radius, sp.roundR, t);
    let fill = null;
    let rim = null;
    try {
      fill = PathBuilder.fill().add_polygon(pts, true).build();
      rim = PathBuilder.stroke(1).add_polygon(pts, true).build();
    } catch {}
    // The companion drew a blurred, slightly lowered copy of the outline.
    // Stack inflated copies at the fitted alphas above.
    const shadows = [];
    for (const layer of SHADOW_LAYERS) {
      const d = layer.d;
      const spts = morphPolygon(
        MARGIN_X - d,
        SHADOW_DY - d,
        w + 2 * d,
        h + 2 * d,
        sp.flare + d,
        sp.flareH,
        sp.radius + d,
        sp.roundR + d,
        t,
      );
      let path = null;
      try {
        path = PathBuilder.fill().add_polygon(spts, true).build();
      } catch {}
      if (path) shadows.push({ path, a: layer.a });
    }
    const out = { fill, rim, shadows };
    if (this.shapeCache.size > 200) this.shapeCache.clear();
    this.shapeCache.set(key, out);
    return out;
  }

  bgLayer(w, h, pc, t) {
    const ps = this.paths(w, h, pc, t);
    const layer = div().absolute().top(0).left(0).w(MARGIN_X * 2 + w).h(h + SHADOW_PAD);
    if (this.shadowAlpha > 0.01 && ps.shadows.length) {
      for (const s of ps.shadows) {
        const a = Math.round(s.a * 255 * this.shadowAlpha);
        if (a <= 0) continue;
        layer.child(
          window.paint_path(s.path, rgba(0, 0, 0, a)).absolute().top(0).left(0).size_full(),
        );
      }
    }
    if (ps.fill) {
      layer.child(
        window
          .paint_path(ps.fill, Background.linear_gradient(180, P.top, P.bg))
          .absolute()
          .top(0)
          .left(0)
          .size_full(),
      );
    }
    if (ps.rim) {
      layer.child(window.paint_path(ps.rim, P.rim).absolute().top(0).left(0).size_full());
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
    const r = 5.5;
    const lw = 2;
    const rr = r - lw / 2;
    const span = TAU * 0.9;
    const steps = 36;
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
      box.child(
        window
          .paint_path(basePath, rgba(196, 166, 104, tailAlpha))
          .absolute()
          .top(0)
          .left(0)
          .size_full(),
      );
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

  header(w, expandedLook) {
    const list = this.sorted;
    const iconSize = 15;
    const ringW = 11;
    const iconGap = 7;
    const groupGap = 10;
    const rightPad = expandedLook ? 34 : 23;
    const avail = Math.max(0, w - rightPad);
    const dotW = (a) => (a.status === "working" ? iconGap + ringW : 0);
    let shown = list.length;
    let plusText = "";
    for (;;) {
      const series =
        list.slice(0, shown).reduce((s, a) => s + iconSize + dotW(a), 0) + Math.max(0, shown - 1) * groupGap;
      plusText = shown < list.length ? `+${list.length - shown}` : "";
      const plus = plusText ? plusWidth(plusText) + groupGap : 0;
      if (shown === 0 || series + plus <= avail) break;
      shown--;
    }
    const centerW = expandedLook ? Math.max(0, w - 34) : w;
    const row = h_flex().gap(groupGap).items_center();
    for (const a of list.slice(0, shown)) {
      const g = h_flex().items_center().gap(iconGap).flex_none().child(this.iconEl(a, iconSize));
      if (a.status === "working") g.child(this.ringEl());
      row.child(g);
    }
    if (plusText) {
      row.child(div().text_size(10).text_color(P.dim).child(plusText));
    }
    return h_flex()
      .absolute()
      .top(0)
      .left(0)
      .h(BAR_H)
      .w(centerW)
      .items_center()
      .justify_center()
      .child(row);
  }

  listEl(w, reveal) {
    const top = BAR_H + 2;
    const x = 12;
    const rw = w - 24;
    const rowH = 25;
    const rowGap = 2;
    const list = this.sorted;
    const wrap = v_flex().absolute().left(x).top(top).w(rw).opacity(reveal).gap(rowGap);
    if (list.length === 0) {
      return wrap
        .pt(8)
        .pl(6)
        .child(div().text_size(11.5).text_color(P.dim).child("没有运行中的会话"));
    }
    const max = MAX_AGENTS;
    list.slice(0, max).forEach((a, i) => {
      const st = STATUS[a.status] ?? STATUS.idle;
      const name = programName(a);
      const sub = a.space_name || a.pane_name || a.title || "";
      const label = sub ? `${name} · ${sub}` : name;
      const row = h_flex()
        .id(`notch-row-${a.address}`)
        .w(rw)
        .h(rowH)
        .flex_none()
        .rounded(8)
        .items_center()
        .pl(7)
        .pr(7)
        .cursor_pointer()
        .hover((s) => s.bg(P.rowHover))
        .on_click((_e, cx) => this.clickRow(a, cx))
        .child(this.iconEl(a, 17))
        .child(
          div()
            .ml(8)
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(P.fg)
            .child(label),
        )
        .child(div().ml(8).flex_none().text_size(10).text_color(st.color).child(st.label));
      wrap.child(row);
    });
    if (list.length > max) {
      wrap.child(
        div()
          .mt(1)
          .ml(7)
          .text_size(10)
          .text_color(P.dim)
          .child(`还有 ${list.length - max} 个会话`),
      );
    }
    return wrap;
  }

  footerEl(w, h, reveal) {
    return div()
      .absolute()
      .left(0)
      .bottom(9)
      .w(w)
      .flex()
      .justify_center()
      .opacity(reveal)
      .child(div().text_size(10.5).text_color(P.dim).child("点击打开 Herdr"));
  }

  buttons(w, alpha) {
    const btn = (id, icon, color, hoverColor, right, tip) =>
      div()
        .id(id)
        .absolute()
        .top(6)
        .left(right ? w - 12 - 18 : 12)
        .size(18)
        .rounded(5)
        .opacity(alpha)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .tooltip(tip)
        .hover((s) => s.bg(P.buttonHover))
        .on_hover((hovered, cx) => {
          if (hovered) this.hoverBtn = id;
          else if (this.hoverBtn === id) this.hoverBtn = null;
          cx.notify();
        })
        // The panel's own click opens Herdr; these buttons must not fall
        // through to it.
        .on_click((_e, cx) => cx.stop_propagation())
        .child(svg(icon).size(14).flex_none().text_color(this.hoverBtn === id ? hoverColor : color));
    return [
      btn("notch-settings-btn", "mods/notch-island/settings.svg", P.dim, P.fg, false, "设置"),
      btn("notch-pin-btn", "mods/notch-island/pin.svg", P.pin, P.pin, true, "固定顶部"),
    ];
  }

  noticeEl(w, n) {
    const compact = true;
    const st = LEVEL[n.level] ?? LEVEL.info;
    const badgeCol = st.badge;
    const badgeR = 10;
    const badgeCx = 8 + badgeR;
    const badgeCy = 15;
    const dotR = 3.6;
    const haloR = dotR * 1.9;
    const dotRight = 9;
    const dotCx = w - dotRight - haloR;
    const tx = badgeCx + badgeR + 5;
    const gap = 6;
    const textW = Math.max(20, dotCx - haloR - gap - tx);
    const line = n.title || n.body || "";
    const left = n.icon
      ? div().absolute().left(9).top(6).child(image(n.icon).size(18).flex_none())
      : div()
          .absolute()
          .left(badgeCx - badgeR)
          .top(badgeCy - badgeR)
          .size(badgeR * 2)
          .rounded(badgeR)
          .bg(badgeCol)
          .flex()
          .items_center()
          .justify_center()
          .text_color("#FFFFFF")
          .text_size(compact ? 10 : 13)
          .font_bold()
          .child(st.glyph);
    const halo = div()
      .absolute()
      .left(dotCx - haloR)
      .top(15 - haloR)
      .size(haloR * 2)
      .rounded(haloR)
      .bg(badgeCol + "47");
    const dot = div()
      .absolute()
      .left(dotCx - dotR)
      .top(15 - dotR)
      .size(dotR * 2)
      .rounded(dotR)
      .bg(badgeCol);
    return [
      left,
      div()
        .absolute()
        .left(tx)
        .top(0)
        .h(BAR_H)
        .w(textW)
        .flex()
        .items_center()
        .justify_center()
        .overflow_hidden()
        .child(div().text_size(10.5).font_bold().text_color(P.fg).whitespace_nowrap().child(line)),
      halo,
      dot,
    ];
  }

  island(id) {
    const sorted = sortAgents(agents() ?? []);
    this.sorted = sorted;
    const w = this.bodyW;
    const h = this.bodyH;
    const notice = this.notice;
    const pc = notice ? 0 : clamp((w - COLLAPSED_W) / (EXPANDED_W - COLLAPSED_W), 0, 1);
    const t = notice ? 0 : 1;
    const expandedLook = !notice && (this.expanded || pc > 0.35);
    const reveal = !notice && (this.expanded || pc > 0) ? smoothstep(0.55, 0.92, pc) : 0;

    const body = div()
      .id("notch-island")
      .absolute()
      .top(0)
      .left(MARGIN_X)
      .w(w)
      .h(h)
      .on_hover((hovered, cx) => this.onHover(hovered, cx))
      .on_click((_e, cx) => {
        if (notice) this.clickNotice(notice, cx);
        else this.openHerdr(cx, "");
      });

    if (!notice) body.child(this.header(w, expandedLook));
    if (!notice && expandedLook && reveal > 0.02) {
      body.child(this.listEl(w, reveal));
      body.child(this.footerEl(w, h, reveal));
    }
    if (expandedLook) {
      const buttonAlpha = this.expanded ? 1 : smoothstep(0.35, 0.8, pc);
      for (const b of this.buttons(w, buttonAlpha)) body.child(b);
    }
    if (notice) {
      for (const el of this.noticeEl(w, notice)) body.child(el);
    }

    const canvasW = w + MARGIN_X * 2;
    return div()
      .id("notch-canvas")
      .w(canvasW)
      .h(h + SHADOW_PAD)
      .relative()
      .child(this.bgLayer(w, h, pc, t))
      .child(body);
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
    return this.island(p.window);
  }
}
