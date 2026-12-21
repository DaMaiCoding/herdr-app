// The Windows 11 notch / dynamic-island bar in its own native window, built
// with herdr.openWindow and herdr.setWindowFrame.
//
// Herdr opens this window itself at start on Windows, unless settings.json has
// "notch": false (Windows 11 only; the notch is part of herdr-app). It stays
// open until closed or the app quits. Hover the island to expand it; leaving
// shrinks it back.
//
// A copy placed in a layout (a block with { "mod": "notch-island" }) shows a
// small "Island on" / "Open island" button and opens the window if nothing
// else has: handy after closing it, or on macOS and Linux where Herdr leaves
// the notch off at start.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { props, windows, openWindow, setWindowFrame, theme } from "herdr";

const SMALL = { width: 176, height: 30 };
const LARGE = { width: 420, height: 110 };
const TOP = 6;
const INK = "#0b0d12";
const EDGE = "#1f2937";
const TEXT = "#f4f6fb";
const MUTED = "#8b93a7";
const ACCENT = "#60a5fa";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n) => String(n).padStart(2, "0");

export default class NotchIsland extends View {
  init(p, cx) {
    this.expanded = false;
    this.now = new Date();
    if (p?.window) {
      // The island window's own copy: a clock, so tick once a second.
      cx.timer.every(1000, (cx) => {
        this.now = new Date();
        cx.notify();
      });
      return;
    }
    // A copy in the layout opens the island window once if nothing else has.
    if (!(windows() ?? []).some((w) => w.mod === "notch-island")) this.open();
  }

  open() {
    return openWindow({ mod: "notch-island", width: SMALL.width, height: SMALL.height, y: TOP, noActivate: true });
  }

  island(id) {
    const time = `${pad(this.now.getHours())}:${pad(this.now.getMinutes())}`;
    const date = `${DAYS[this.now.getDay()]} ${MONTHS[this.now.getMonth()]} ${this.now.getDate()}`;
    return v_flex()
      .id("notch-island")
      .size_full()
      .items_center()
      .justify_center()
      .gap(4)
      .bg(INK)
      .border(1)
      .border_color(EDGE)
      .rounded(15)
      .on_hover((hovered, cx) => {
        if (hovered === this.expanded) return;
        this.expanded = hovered;
        // "notch" placement keeps the window centered; only the size changes.
        setWindowFrame(id, hovered ? LARGE : SMALL);
        cx.notify();
      })
      .when(!this.expanded, (el) => el.child(div().text_size(13).font_semibold().text_color(TEXT).child(time)))
      .when(this.expanded, (el) => el
        .child(div().text_size(34).font_semibold().text_color(TEXT).child(time))
        .child(div().text_size(12).text_color(MUTED).child(date))
        .child(h_flex().gap(6).items_center()
          .child(div().size(6).rounded(3).bg(ACCENT))
          .child(div().text_size(11).text_color(MUTED).child("Herdr island · move the pointer away to collapse"))));
  }

  anchor() {
    const t = theme();
    const open = (windows() ?? []).some((w) => w.mod === "notch-island");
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
    return p.window ? this.island(p.window) : this.anchor();
  }
}
