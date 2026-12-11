// spymyphone frontend. WebSocket for screen + control, REST for files.
// Two screen modes: "screencap" (PNG loop) and "scrcpy" (H.264 via WebCodecs).
// The access token lives only in sessionStorage.

const $ = (sel) => document.querySelector(sel);

const state = {
  token: sessionStorage.getItem("spymyphone_token") || "",
  ws: null,
  mode: "screencap",
  lastFrameUrl: null,
  frames: 0,
  fpsTimer: null,
  // scrcpy decode
  decoder: null,
  configBytes: null,
  tsCounter: 0,
};

const hasWebCodecs = "VideoDecoder" in window;

// ---- token gate ----------------------------------------------------------
const gate = $("#gate");
const app = $("#app");

$("#gate-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("#token").value.trim();
  if (!t) return;
  state.token = t;
  sessionStorage.setItem("spymyphone_token", t);
  start();
});

const urlToken = new URLSearchParams(location.search).get("token");
if (urlToken) {
  state.token = urlToken;
  sessionStorage.setItem("spymyphone_token", urlToken);
  history.replaceState(null, "", location.pathname);
}
if (state.token) start();

// ---- connect -------------------------------------------------------------
function setStatus(text, cls = "") {
  const el = $("#status");
  el.textContent = text;
  el.className = "status " + cls;
}

async function start() {
  try {
    const r = await api("/api/devices");
    if (r.devices && r.devices.length === 0) {
      $("#gate-hint").textContent = "Connected, but no device. Plug in / pair your phone, enable USB debugging.";
    }
  } catch (e) {
    $("#gate-hint").textContent = "Bad token or server unreachable.";
    return;
  }

  gate.hidden = true;
  app.hidden = false;
  if (!hasWebCodecs) {
    const b = $("#toggle-hd");
    b.disabled = true;
    b.title = "HD video needs WebCodecs (use a recent Chrome/Edge)";
  }
  openSocket();
  loadFiles($("#files-path").value);
}

function openSocket() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/?token=${encodeURIComponent(state.token)}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  ws.onopen = () => {
    setStatus("connected", "on");
    startStream();
    startFps();
  };
  ws.onclose = () => { setStatus("disconnected", "err"); stopFps(); };
  ws.onerror = () => setStatus("error", "err");
  ws.onmessage = onMessage;
}

function startStream() {
  if (state.mode === "scrcpy") {
    resetDecoder();
    send({ type: "start", mode: "scrcpy", maxFps: 60, bitRate: 8000000 });
  } else {
    send({ type: "start", mode: "screencap" });
  }
}

function onMessage(ev) {
  if (typeof ev.data === "string") {
    try {
      const m = JSON.parse(ev.data);
      if (m.type === "error") setStatus("error: " + m.msg, "err");
      else if (m.type === "video-meta") onVideoMeta(m);
    } catch {}
    return;
  }
  if (state.mode === "scrcpy") onVideoPacket(ev.data);
  else onPngFrame(ev.data);
}

// ---- screencap mode ------------------------------------------------------
function onPngFrame(buf) {
  const blob = new Blob([buf], { type: "image/png" });
  const url = URL.createObjectURL(blob);
  const img = $("#screen");
  img.onload = () => {
    if (state.lastFrameUrl) URL.revokeObjectURL(state.lastFrameUrl);
    state.lastFrameUrl = url;
    $("#screen-overlay").hidden = true;
    state.frames++;
    send({ type: "next" }); // ack -> request next frame
  };
  img.src = url;
}

// ---- scrcpy / WebCodecs mode ---------------------------------------------
function resetDecoder() {
  if (state.decoder) { try { state.decoder.close(); } catch {} }
  state.decoder = null;
  state.configBytes = null;
  state.tsCounter = 0;
}

function onVideoMeta(m) {
  const c = $("#screen-canvas");
  c.width = m.width;
  c.height = m.height;
}

function ensureDecoder(codecString) {
  const canvas = $("#screen-canvas");
  const ctx = canvas.getContext("2d");
  const decoder = new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
      if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
      ctx.drawImage(frame, 0, 0);
      frame.close();
      $("#screen-overlay").hidden = true;
      state.frames++;
    },
    error: (e) => setStatus("decode error: " + e.message, "err"),
  });
  decoder.configure({ codec: codecString, optimizeForLatency: true });
  state.decoder = decoder;
}

function onVideoPacket(buf) {
  const u8 = new Uint8Array(buf);
  const flags = u8[0];
  const isConfig = (flags & 1) !== 0;
  const isKey = (flags & 2) !== 0;
  const payload = u8.subarray(1);

  if (isConfig) {
    // SPS/PPS — remember them and (re)configure the decoder from the SPS.
    state.configBytes = payload.slice();
    const codec = codecStringFromSps(payload) || "avc1.42E01E";
    try { ensureDecoder(codec); } catch (e) { setStatus("config error: " + e.message, "err"); }
    return;
  }
  if (!state.decoder) return; // wait for first config

  // Annex-B: prepend the stored SPS/PPS to each keyframe so the decoder
  // always has parameter sets before an IDR.
  let data = payload;
  if (isKey && state.configBytes) {
    data = concat(state.configBytes, payload);
  }
  try {
    state.decoder.decode(
      new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: state.tsCounter++ * 16666, // ~60fps spacing, monotonic
        data,
      })
    );
  } catch (e) {
    setStatus("decode error: " + e.message, "err");
  }
}

// Build an avc1.PPCCLL codec string from an Annex-B SPS NAL.
function codecStringFromSps(bytes) {
  // Find a NAL with type 7 (SPS). Scan for start codes.
  for (let i = 0; i + 4 < bytes.length; i++) {
    const sc3 = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1;
    const sc4 = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1;
    if (!sc3 && !sc4) continue;
    const nalStart = i + (sc4 ? 4 : 3);
    const nalType = bytes[nalStart] & 0x1f;
    if (nalType === 7 && nalStart + 3 < bytes.length) {
      const profile = bytes[nalStart + 1];
      const constraints = bytes[nalStart + 2];
      const level = bytes[nalStart + 3];
      const hex = (n) => n.toString(16).padStart(2, "0");
      return `avc1.${hex(profile)}${hex(constraints)}${hex(level)}`;
    }
    i = nalStart; // skip past this start code
  }
  return null;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// ---- HD toggle -----------------------------------------------------------
$("#toggle-hd").addEventListener("click", () => {
  if (!hasWebCodecs) return;
  const toScrcpy = state.mode !== "scrcpy";
  send({ type: "stop" });
  state.mode = toScrcpy ? "scrcpy" : "screencap";
  $("#toggle-hd").textContent = "HD: " + (toScrcpy ? "on" : "off");
  $("#screen").hidden = toScrcpy;
  $("#screen-canvas").hidden = !toScrcpy;
  $("#screen-overlay").hidden = false;
  $("#screen-overlay").textContent = "switching…";
  if (!toScrcpy) resetDecoder();
  // give the server a moment to tear down the previous session
  setTimeout(startStream, 300);
});

// ---- fps -----------------------------------------------------------------
function startFps() {
  stopFps();
  state.fpsTimer = setInterval(() => {
    $("#fps").textContent = state.frames + " fps";
    state.frames = 0;
  }, 1000);
}
function stopFps() { clearInterval(state.fpsTimer); $("#fps").textContent = "0 fps"; }

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

// ---- pointer -> tap / swipe ----------------------------------------------
// Coordinates normalized 0..1 over the currently visible screen element.
let down = null;

function activeScreenEl() {
  return state.mode === "scrcpy" ? $("#screen-canvas") : $("#screen");
}

function norm(ev, el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)),
    t: performance.now(),
  };
}

for (const el of [$("#screen"), $("#screen-canvas")]) {
  el.addEventListener("pointerdown", (ev) => {
    el.setPointerCapture(ev.pointerId);
    down = norm(ev, el);
  });
  el.addEventListener("pointerup", (ev) => {
    if (!down) return;
    const up = norm(ev, el);
    const dist = Math.hypot(up.x - down.x, up.y - down.y);
    const dt = up.t - down.t;
    if (dist < 0.02 && dt < 400) {
      send({ type: "tap", x: up.x, y: up.y });
    } else {
      send({ type: "swipe", x1: down.x, y1: down.y, x2: up.x, y2: up.y, ms: Math.max(60, Math.min(600, dt)) });
    }
    down = null;
  });
}

// ---- hardware buttons ----------------------------------------------------
document.querySelectorAll("header button[data-key]").forEach((b) => {
  b.addEventListener("click", () => send({ type: "key", code: Number(b.dataset.key) }));
});

// ---- typing --------------------------------------------------------------
$("#typebox").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const v = ev.target.value;
    if (v) send({ type: "text", s: v });
    send({ type: "key", code: 66 });
    ev.target.value = "";
    ev.preventDefault();
  } else if (ev.key === "Backspace" && ev.target.value === "") {
    send({ type: "key", code: 67 });
  }
});

// ---- files ---------------------------------------------------------------
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "x-token": state.token, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
  return r.json();
}

async function loadFiles(dir) {
  const list = $("#files-list");
  list.innerHTML = "<li>loading…</li>";
  try {
    const { path, entries } = await api("/api/files?path=" + encodeURIComponent(dir));
    $("#files-path").value = path;
    list.innerHTML = "";
    for (const e of entries) {
      const li = document.createElement("li");
      if (e.isDir) li.className = "dir";
      const icon = e.isDir ? "📁" : e.isLink ? "🔗" : "📄";
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = icon + " " + e.name;
      if (e.isDir) name.addEventListener("click", () => loadFiles(e.path));
      li.appendChild(name);
      if (!e.isDir) {
        const size = document.createElement("span");
        size.className = "size";
        size.textContent = fmtSize(e.size);
        li.appendChild(size);
        const dl = document.createElement("a");
        dl.textContent = "⬇";
        dl.title = "download";
        dl.href = "/api/download?token=" + encodeURIComponent(state.token) + "&path=" + encodeURIComponent(e.path);
        li.appendChild(dl);
      }
      list.appendChild(li);
    }
  } catch (e) {
    list.innerHTML = "<li>error: " + e.message + "</li>";
  }
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " K";
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " M";
  return (n / 1073741824).toFixed(1) + " G";
}

$("#files-go").addEventListener("click", () => loadFiles($("#files-path").value));
$("#files-path").addEventListener("keydown", (e) => { if (e.key === "Enter") loadFiles(e.target.value); });
$("#files-up").addEventListener("click", () => {
  const p = $("#files-path").value.replace(/\/+$/, "");
  const up = p.substring(0, p.lastIndexOf("/")) || "/";
  loadFiles(up);
});
$("#toggle-files").addEventListener("click", () => { const f = $("#files"); f.hidden = !f.hidden; });

// ---- upload --------------------------------------------------------------
$("#files-upload").addEventListener("click", () => $("#upload-input").click());
$("#upload-input").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const dir = $("#files-path").value;
  const list = $("#files-list");
  const note = document.createElement("li");
  note.textContent = `uploading ${file.name} …`;
  list.prepend(note);
  try {
    const r = await fetch(
      "/api/upload?path=" + encodeURIComponent(dir),
      {
        method: "POST",
        headers: { "x-token": state.token, "x-filename": file.name, "content-type": "application/octet-stream" },
        body: file,
      }
    );
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    await loadFiles(dir);
  } catch (e) {
    note.textContent = "upload failed: " + e.message;
  } finally {
    ev.target.value = "";
  }
});

// ---- disconnect ----------------------------------------------------------
$("#disconnect").addEventListener("click", () => {
  if (state.ws) state.ws.close();
  sessionStorage.removeItem("spymyphone_token");
  location.reload();
});
