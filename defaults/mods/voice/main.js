// Voice typing for Herdr terminals: hold Space, talk, let go.
//
// Space in terminals comes to this mod (keys.json: "space": "voice.space"). A 2 px window
// listens for it and passes taps on. A hold opens the pill, which lives for one take: it has
// the keyboard, so it sees you let go, and other keys wait their turn. It records and shows
// the words so far. When you let go, the whole take is transcribed once and pasted where you
// started.
//
// Whisper never gets a short piece to finish with: from a second or so of speech it makes
// things up ("Thank you."), and the end of what you said is lost.
//
// Every phase also publishes data/voice-state.json, which the notch-island mod reads to
// draw the listening / recognizing / done effect in the notch.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { Buffer } from "buffer";
import net from "net";
import * as fs from "fs/promises";
import { appHome, checking, closeOverlay, exec, focused, hc, home, layout, nextCommand, notify, openOverlay, props, readTextFile, run, setShared, settings, theme, window as app, writeTextFile } from "herdr";

const LOST = 700;     // ms without a key repeat: you let go, but another window got the key-up
const TAIL = 350;     // ms recorded after you let go: the end of the last word
const SECOND = 32000; // bytes of audio: 16 kHz, 16 bit, mono
const MOST = 8e6;     // bytes Herdr sends or saves in one go (8 MiB, really): 4 minutes
const SOUND_PEAK = 400; // int16 amplitude that counts as speech, not silence or a steady device hum (peak ~330)
const SILENT_STOP = 8000; // ms of a click-started take with no sound before it gives up
const NO_MIC_SOUND = "没有检测到麦克风声音：请检查系统麦克风权限或输入设备";
const PREVIEW_MIN = SECOND * 0.9; // bytes of new audio before the first live preview
const PREVIEW_STEP = SECOND * 0.35; // bytes of new audio between two live previews
const PREVIEW_MAX = SECOND * 6; // bytes of uncommitted audio before the window is cut at a pause
const VOICE_COLOR = {
  starting: "#8A8F98",
  listening: "#2E9BF0",
  finishing: "#7E6DF2",
  done: "#2FB35F",
  error: "#F0645A",
};

let listener = null;  // the copy that listens for Space
let heard = 0;        // when the Space held for a take last repeated; 0 when none is held
let active = null;    // the take open now, from click or Space
let sharedPhase = ""; // last phase published to the status bar mic button
let firstMic;         // Windows: its name

const complain = (e) => notify({ title: "Voice typing", body: String(e?.message ?? e), level: "error" });
const join = (parts) => {
  const all = new Uint8Array(parts.reduce((size, p) => size + p.length, 0));
  parts.reduce((at, p) => { all.set(p, at); return at + p.length; }, 0);
  return all;
};

// State for the notch-island voice effect. The file lives under the app home's data
// folder (the mod's writable area); notch-island polls it and clears a stale file.
// Writes are coalesced so the 50 ms timer never races itself on the same path.
let voiceText = null;
let voiceWriting = 0; // when the write in flight began; 0 when none
let voiceGen = 0;
async function flushVoice() {
  if (voiceText == null) return;
  // A write started in a view that has since been torn down may never settle;
  // don't let its latch swallow later states (retry after a moment).
  if (voiceWriting && Date.now() - voiceWriting < 400) return;
  const gen = ++voiceGen;
  voiceWriting = Date.now();
  const text = voiceText;
  voiceText = null;
  try {
    await fs.writeFile(`${appHome()}/data/voice-state.json`, text);
  } catch {}
  if (gen === voiceGen) voiceWriting = 0;
  if (voiceText != null) flushVoice();
}
function publishVoice(state) {
  voiceText = JSON.stringify({ v: 1, ts: Date.now(), ...state });
  flushVoice();
}

// The mic button in my-status reads this, so it can highlight while a take is on.
function setVoicePhase(phase) {
  if (phase === sharedPhase) return;
  sharedPhase = phase;
  try { setShared("voice.phase", phase); } catch {}
}

// How much fixed chrome the layout keeps along the bottom (a status row, say).
// The layout tree is what the window draws (sizes in logical px); the voice pill
// sits above this so on a narrow screen it never covers the bottom bar's buttons.
function bottomInset() {
  const px = (n) => (n && !n.hidden && n.size && typeof n.size.px === "number" ? n.size.px : 0);
  const flex = (n) => n && !n.hidden && (!n.size || n.size.weight != null);
  const walk = (n) => {
    if (!n || n.hidden || typeof n !== "object") return 0;
    const kids = (Array.isArray(n.children) ? n.children : []).filter((c) => c && !c.hidden);
    if (n.type === "column") {
      let last = -1;
      for (let i = 0; i < kids.length; i++) if (flex(kids[i])) last = i;
      if (last < 0) return 0;
      let sum = 0;
      for (let i = last + 1; i < kids.length; i++) sum += px(kids[i]);
      return sum;
    }
    if (n.type === "row") {
      const main = kids.find(flex);
      return main ? walk(main) : 0;
    }
    if (n.type === "stack") {
      const active = kids.find((c) => c.id === n.active) ?? kids[0];
      return active ? walk(active) : 0;
    }
    return 0;
  };
  try { return Math.max(0, Math.round(walk(layout()) || 0)); } catch { return 0; }
}

// Open the take window: bottom center, above the layout's bottom bar, same spot for Space and the mic button.
function showTake(terminal, manual) {
  const { zoom } = settings(), size = window.viewport_size(), width = Math.min(640, size.width / zoom - 16), height = 210;
  const y = size.height - (height + 8 + bottomInset()) * zoom;
  openOverlay({ mod: "voice", kind: "window", frame: "none", width, height, at: { x: (size.width - width * zoom) / 2, y }, props: { terminal, take: true, manual } });
}

// ~/.herdr-voice/config.json: the installer writes the paths; README.md explains the rest.
async function config() {
  const base = `${home()}/.herdr-voice`;
  return {
    ffmpeg: "ffmpeg", server: "whisper-server", model: `${base}/models/ggml-large-v3-turbo-q5_0.bin`, port: 8178, language: "auto", threads: 8,
    prompt: "以下是普通话的句子，使用简体中文。",
    ...JSON.parse((await readTextFile(`${base}/config.json`)) ?? "{}"),
  };
}

// Have Herdr send Space in terminals here.
async function bindSpace() {
  const file = `${appHome()}/keys.json`, text = await readTextFile(file), keys = JSON.parse(text ?? "{}"), action = keys.terminal?.space;
  if (action === "voice.space") return;
  if (action) throw new Error(`Space already does "${action}" in keys.json: make it "voice.space" to talk`);
  keys.terminal = { ...keys.terminal, space: "voice.space" };
  await writeTextFile(file, JSON.stringify(keys, null, 2) + "\n", text);
}

// ffmpeg's arguments for the microphone.
async function source({ ffmpeg, input }) {
  const os = app().platform;
  if (Array.isArray(input)) return input;
  if (os === "macos") return ["-f", "avfoundation", "-i", input ?? ":0"];
  if (os === "linux") return ["-f", "pulse", "-i", input ?? "default"];
  const name = input ?? (firstMic ??= /"([^"]+)"\s+\(audio\)/.exec((await exec(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"])).stderr)?.[1]);
  if (!name) throw new Error("no microphone found");
  return ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${name}`];
}

// The mic as a WAV stream: a local socket from ffmpeg, and the header it began with. ffmpeg ends when we hang up.
async function openMic(cx, c) {
  const port = 46000 + (Date.now() % 3000); // never the last take's: it may still be closing
  let mic, ended;
  exec(c.ffmpeg, ["-loglevel", "error", ...(await source(c)), "-ac", "1", "-ar", "16000", "-bitexact", "-f", "wav", "-flush_packets", "1", `tcp://127.0.0.1:${port}?listen=1&listen_timeout=2000`], { timeout: 600000 })
    .then((r) => { ended = r.stderr.trim().split("\n").pop() || "ffmpeg stopped"; }, (e) => { ended = e.message; });
  for (let i = 0; i < 270 && !ended; i++) {
    // Don't wait for each try (Windows takes 2 s to refuse), and only trust one that ffmpeg answers.
    net.connect("127.0.0.1", port).then(async (socket) => { const header = await socket.read(44); if (header) mic ??= { socket, header }; }).catch(() => {});
    await cx.sleep(30);
    if (mic) return mic;
  }
  throw new Error(ended || "麦克风没有响应：请检查系统麦克风权限和火绒麦克风保护");
}

// whisper-server keeps the model loaded. Herdr's core runs it; the name is unique there, so there's never a second one.
async function startServer(cx, { server, model, port, threads }) {
  for (let i = 0; i < 100; i++) {
    if (await Promise.race([fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false), cx.sleep(500)])) return;
    if (!i) await hc(["run", "--bg", "--no-parent", "--rm", "--name", "voice-whisper", "--", server, "-m", model, "--host", "127.0.0.1", "--port", `${port}`, "-t", `${threads ?? 8}`]);
    await cx.sleep(300);
  }
  throw new Error(`whisper-server didn't start: check "server" and "model" in ~/.herdr-voice/config.json`);
}

// After a pause in mid-sentence, Whisper starts a new line with a capital ("but" / "It's not").
// These words lose it there; anything else may be a name.
const EVERYDAY = "A|An|The|And|But|Or|So|Because|Then|Than|That|This|These|Those|There|Here|It|He|She|We|You|They|Which|Who|What|When|Where|Why|How|If|While|Until|To|Of|In|On|At|For|From|" +
  "With|Without|By|As|About|Into|Is|Are|Was|Were|Be|Been|Do|Does|Did|Have|Has|Had|Can|Could|Should|Would|Won|Not|No|My|Your|Our|Their|His|Her|Its|Like|Just|Also|Maybe|Even|Only|After|Before|Once|Let|More|Some|Any|All";
const RESUMED = new RegExp(String.raw`(?<=[^.!?。！？"”’)\s]|\.\.\.)\n+ (${EVERYDAY})(?=n't|\b)`, "g");

async function transcribe(c, wav, audioCtx) {
  if (wav.length > MOST) { // in halves, then
    const half = (wav.length >> 2) * 2;
    return `${await transcribe(c, wav.subarray(0, half))} ${await transcribe(c, join([wav.subarray(0, 44), wav.subarray(half)]))}`;
  }
  const field = (name, value) => `--voice\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`;
  const ctx = audioCtx ? `${field("audio_ctx", String(audioCtx))}\r\n` : "";
  const r = await fetch(`http://127.0.0.1:${c.port}/inference`, {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data; boundary=voice" },
    body: join([Buffer.from(`${field("language", c.language)}\r\n${field("prompt", c.prompt)}\r\n${ctx}${field('file"; filename="take.wav', "")}`), wav, Buffer.from("\r\n--voice--\r\n")]),
  });
  const { text, error } = await r.json();
  if (error) throw new Error(`whisper-server: ${error}`);
  return text
    .replace(/^\s*([[(（【].*[\])）】]|[^\p{L}\p{N}]*)\s*$/gmu, "") // sounds, not words: "[BLANK_AUDIO]", "(music)", "."
    .replace(RESUMED, (_, word) => ` ${word.toLowerCase()}`)
    .replace(/\n/g, "").trim(); // (each line has its own space in front, if its language uses them)
}

// How loud a piece of audio is, 0 to 1.
function loudness(chunk) {
  const v = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
  let sum = 1;
  for (let i = 0; i + 1 < chunk.length; i += 8) sum += v.getInt16(i, true) ** 2;
  return Math.min(1, Math.max(0, Math.log10((sum * 8) / chunk.length) / 4 - 0.75));
}

// The largest absolute sample in 16-bit PCM. A blocked/missing mic sends
// digital silence (peak 0-1), which Whisper would otherwise turn into words.
function peakOf(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let peak = 0;
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const a = Math.abs(v.getInt16(i, true));
    if (a > peak) peak = a;
  }
  return peak;
}

// Where to end a long preview window: the quietest 30 ms frame near its end,
// so a stretch of speech is cut at a pause instead of in the middle of a word.
function pauseSplit(wav, from, to) {
  const frame = 960; // 30 ms at 16 kHz, 16-bit mono
  const lo = Math.max(from + SECOND, to - SECOND * 1.6);
  const hi = to - frame - 160;
  if (hi <= lo) return to;
  let best = to, bestPeak = Infinity, maxPeak = 1;
  for (let p = lo; p <= hi; p += frame) {
    const pk = peakOf(wav.subarray(p, p + frame));
    if (pk > maxPeak) maxPeak = pk;
    if (pk < bestPeak) { bestPeak = pk; best = p + frame; }
  }
  return bestPeak <= Math.max(180, maxPeak * 0.18) ? best : to;
}

export default class Voice extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (checking()) return;
    if (p.take) this.take(cx, p);
    else if (p.listen) this.listen(cx);
    else { // opened by name: (re)open the window that listens. Herdr reopens it on every start.
      openOverlay({ mod: "voice", key: "voice", keep: true, kind: "window", frame: "none", width: 2, height: 2, at: { x: 0, y: 0 }, props: { listen: true } });
      if (p.overlay) closeOverlay(p.overlay);
    }
  }

  listen(cx) {
    listener = this;
    active = null;
    sharedPhase = "";
    setVoicePhase("idle");
    cx.spawn(async (cx) => { // find the mic and load the model now, so the first take is quick
      try {
        await bindSpace();
        const c = await config();
        source(c).catch(() => {});
        await startServer(cx, c);
      } catch (e) { complain(e); }
    });
    this.times = [0, 0, 0]; // of the last three Spaces
    cx.spawn(async (cx) => { // drain a state write left pending by a closing take
      for (;;) {
        await cx.sleep(250);
        flushVoice();
      }
    });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        try {
          if (cmd === "toggle") this.toggle();
          else if (cmd === "start") this.startTake();
          else if (cmd === "stop") { if (active && !active.released) active.release(); }
          else this.space();
        } catch (e) { complain(e); } // whatever happens, keep listening
      }
    });
  }

  // Space was pressed, or repeats because it's held.
  space() {
    const now = Date.now(), [first, second] = this.times;
    if (heard || (active && !active.released)) { heard = now; return; } // a take is on, and the pill doesn't have the keyboard (yet)
    this.times = [...this.times.slice(1), now];
    // Held: the press, a pause of 225 ms to a second, then repeats every 30 to 90 ms.
    if (now - first > 1300 || now - second > 220) return run("terminal.send_key", { keys: "space" });
    // Open the pill at the bottom center, and take back the three spaces typed so far.
    const { terminal } = focused();
    showTake(terminal, false);
    heard = now;
    for (let i = 0; i < 3; i++) run("terminal.send_key", { keys: "backspace", terminal });
  }

  // The status bar mic button: start a take, or finish the one that is listening.
  toggle() {
    if (active) {
      if (!active.released) active.release();
      return;
    }
    this.startTake();
  }

  startTake() {
    if (active || heard) return;
    const { terminal } = focused();
    if (!terminal) { complain(new Error("No terminal focused")); return; }
    heard = Date.now();
    showTake(terminal, true);
  }

  // One take, from the hold until the text is in.
  take(cx, { terminal, overlay, manual }) {
    active = this;
    this.manual = !!manual;
    this.keyboard = cx.focus_handle();
    this.keyboard.focus();
    this.terminal = terminal;
    this.audio = [];
    this.levels = Array(12).fill(0);
    this.preview = "";
    this.text = "";
    this.keys = []; // pressed before the text is in
    this.error = "";
    this.takeStart = Date.now();
    this.soundAt = 0; // last chunk with real sound, not digital silence
    this.started = true;
    this.closed = false;
    this.publishState();
    cx.timer.every(50, (cx) => {
      if (this.closed) return;
      if (!this.manual && Date.now() - heard > LOST) this.release();
      if (this.manual && !this.released && this.audio.length && !this.soundAt && Date.now() - this.takeStart > SILENT_STOP) {
        this.fail(new Error(NO_MIC_SOUND));
      }
      if (Date.now() - this.released > TAIL) this.mic?.close();
      this.publishState();
      cx.notify();
    });
    cx.spawn(async (cx) => {
      const start = Date.now();
      try {
        const c = await config();
        const { socket, header } = await openMic(cx, c);
        this.mic = socket;
        this.audio.push(header);
        this.audioBytes = header.length;
        cx.spawn((cx) => this.follow(cx, c));
        for (let chunk; (chunk = await socket.read(65536).catch(() => null)); ) {
          this.audio.push(chunk);
          this.audioBytes += chunk.length;
          if (peakOf(chunk) > SOUND_PEAK) this.soundAt = Date.now();
          this.levels = [...this.levels.slice(1), loudness(chunk)];
        }
        const wav = join(this.audio);
        if (!this.error && wav.length > SECOND / 2) {
          if (peakOf(wav.subarray(44)) <= SOUND_PEAK) throw new Error(NO_MIC_SOUND);
          fs.writeFile(`${appHome()}/data/voice-last.wav`, wav.subarray(0, MOST));
          await startServer(cx, c);
          // Short takes fit in a smaller encoder window: about 3x faster, same words.
          const text = await transcribe(c, wav, wav.length <= SECOND * 9.5 ? 512 : undefined);
          fs.writeFile(`${appHome()}/data/voice-last.json`, JSON.stringify({ seconds: wav.length / SECOND, finish: Date.now() - this.released, preview: this.preview, text }, null, 1));
          if (text) await this.type(cx, terminal, text);
          this.text = text;
          this.done = !!text;
          this.publishState();
        } else if (!this.error && !(this.released - start < 1000)) throw new Error(NO_MIC_SOUND);
        for (const keys of this.keys) run("terminal.send_key", { keys, terminal });
        if (this.done) {
          run("pane.focus", { terminal }); // the keyboard goes back
          cx.notify();
          await cx.sleep(900);
        }
      } catch (e) {
        this.fail(e);
      }
      while (!this.released) await cx.sleep(50); // it failed while you hold Space: don't start over
      if (this.error) await cx.sleep(1200); // leave the error up long enough to read it once
      closeOverlay(overlay);
    });
  }

  fail(e) {
    if (this.error) return;
    this.error = String(e?.message ?? e);
    this.publishState();
    complain(e);
    firstMic = null; // it may have been unplugged: look again next time
    if (this.manual) this.release(); // a click-started take has no key-up to wait for
  }

  // The notch's view of this take: phase, loudness meter, live preview, target, error.
  publishState() {
    if (!this.started || this.closed) return;
    const phase = this.error ? "error" : this.done ? "done" : this.released ? "finishing" : this.audio && this.audio.length ? "listening" : "starting";
    setVoicePhase(phase);
    publishVoice({
      phase,
      levels: (this.levels ?? []).map((l) => Math.max(0, Math.min(1, Number(l) || 0))),
      preview: String(this.preview ?? ""),
      text: this.done ? String(this.text ?? "") : "",
      terminal: this.terminal ?? null,
      error: this.error ? String(this.error) : "",
    });
  }

  // You let go: the listener may have Space back.
  release() {
    if (this.released) return;
    this.released = Date.now();
    heard = 0;
    this.publishState();
  }

  // The words so far, while you speak. Only the uncommitted tail is sent (at
  // most PREVIEW_MAX, cut at a pause), so the preview keeps moving instead of
  // falling further behind with every request. An empty answer clears the tail
  // rather than leaving an old guess on screen.
  async follow(cx, c) {
    await startServer(cx, c);
    let from = 44, before = "", asked = 0;
    while (!this.released) {
      await cx.sleep(120);
      if (this.released || !this.soundAt) continue; // silence: no invented preview words
      const len = this.audioBytes ?? 0;
      if (len - from < PREVIEW_MIN || len - asked < PREVIEW_STEP) continue;
      const wav = join(this.audio);
      let to = wav.length, split = from;
      if (to - from >= PREVIEW_MAX) {
        split = pauseSplit(wav, from, to);
        to = split;
      }
      asked = wav.length;
      let words = null;
      try {
        // Preview windows are short; a 512-frame encoder window (~10 s) is plenty
        // and takes ~1 s per request on CPU instead of the full 30 s padding.
        words = await transcribe(c, join([wav.subarray(0, 44), wav.subarray(from, to)]), 512);
      } catch {}
      if (this.released) break;
      if (words == null) continue; // the request failed: keep the last words
      this.preview = [before, words].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      if (split > from) { before = this.preview; from = split; asked = 0; }
    }
  }

  // Paste the text and a space (none after Chinese or Japanese), then put your clipboard back. In pieces:
  // Claude Code folds a paste of over 800 characters into "[Pasted text #1]", and you couldn't read it before sending.
  async type(cx, terminal, text) {
    const mine = cx.read_from_clipboard(), elsewhere = () => focused()?.terminal !== terminal;
    for (const piece of text.replace(/[^⺀-鿿＀-￯]$/u, "$& ").match(/[^]{1,700}(?=\s|$)|[^]{1,700}/gu)) {
      if (elsewhere()) run("pane.focus", { terminal });
      for (let i = 0; i < 20 && elsewhere(); i++) await cx.sleep(50);
      if (elsewhere()) {
        cx.write_to_clipboard(text);
        throw new Error("The terminal you started in is gone. Your words are on the clipboard.");
      }
      cx.write_to_clipboard(piece);
      run("terminal.paste");
      await cx.sleep(300); // until it's read
    }
    if (mine !== undefined) cx.write_to_clipboard(mine);
  }

  // The pill closes after its take or on Escape, and whatever it was doing stops. A layout switch closes every window.
  async close(cx) {
    this.closed = true;
    this.mic?.close();
    if (this.keyboard) this.release();
    if (active === this) active = null;
    publishVoice({ phase: "idle", levels: [], preview: "", text: "", terminal: null, error: "" });
    setVoicePhase("idle");
    if (this !== listener) return;
    listener = null;
    await cx.sleep(100);
    if (!listener) run("mod.open", { name: "voice" }); // listen in the new layout too
  }

  render() {
    if (!this.keyboard) return div(); // listening for Space: nothing to see
    const t = theme();
    const bars = () => h_flex().h(18).gap(2).items_center().children(this.levels.map((l, i) =>
      div().id(`bar-${i}`).w(3).rounded(1).bg(color).h(3 + Math.round(l * 15)).transition("height", { duration: 90 })));
    const [color, period, sign, words] = this.error ? [VOICE_COLOR.error, 900, () => div().child("!"), this.error]
      : this.done ? [VOICE_COLOR.done, 900, () => div().child("✓"), "已输入"]
      : this.released ? [VOICE_COLOR.finishing, 700, () => div().frames([..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"], 80), this.keys.includes("enter") ? "识别中… 随后回车" : "识别中…"]
      : this.audio.length ? [VOICE_COLOR.listening, 1100, bars, this.preview || (this.manual ? "聆听中 · 点击麦克风结束" : "聆听中 · 松开结束")]
      : [VOICE_COLOR.starting, 500, bars, this.manual ? "正在启动麦克风…" : "正在启动麦克风… 请按住"];
    const maxWords = Math.max(80, Math.min(520, window.viewport_size().width / settings().zoom - 120));
    return v_flex().id("voice").size_full().justify_end().items_center().track_focus(this.keyboard)
      .on_key_down((e, cx) => {
        cx.stop_propagation();
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "space" && !this.released) heard = Date.now();
        else if (!e.is_held && (e.key !== "space" || this.keys.length)) this.keys.push(e.keystroke); // (the text ends with a space already)
      })
      .on_key_up((e) => { if (e.key === "space" && !this.manual) this.release(); })
      .child(h_flex().relative().px(12).py(6).gap(8).items_center().rounded(15).bg(t.popover).border(1).border_color(t.border).text_size(12).text_color(t.foreground)
        .child(div().absolute().inset_0().rounded(15).bg(color).loop("opacity", { from: 0.06, to: 0.16, period }))
        .child(div().flex_none().text_color(color).child(sign()))
        .child(div().max_w(maxWords).max_h(195).overflow_hidden().child(words)));
  }
}
