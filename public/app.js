// spymyphone frontend. Talks to the server over WebSocket (screen + control)
// and REST (files). The access token lives only in sessionStorage.

const $ = (sel) => document.querySelector(sel);

const state = {
  token: sessionStorage.getItem("spymyphone_token") || "",
  ws: null,
  lastFrameUrl: null,
  frames: 0,
  fpsTimer: null,
};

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

// Allow ?token= in the URL for one-click bookmarks behind a VPN.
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
  // Quick token check via REST before opening the socket.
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
    ws.send(JSON.stringify({ type: "start" }));
    startFps();
  };
  ws.onclose = () => {
    setStatus("disconnected", "err");
    stopFps();
  };
  ws.onerror = () => setStatus("error", "err");

  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      try {
        const m = JSON.parse(ev.data);
        if (m.type === "error") setStatus("error: " + m.msg, "err");
      } catch {}
      return;
    }
    // Binary = a PNG frame.
    const blob = new Blob([ev.data], { type: "image/png" });
    const url = URL.createObjectURL(blob);
    const img = $("#screen");
    img.onload = () => {
      if (state.lastFrameUrl) URL.revokeObjectURL(state.lastFrameUrl);
      state.lastFrameUrl = url;
      $("#screen-overlay").hidden = true;
      state.frames++;
      // Ack: ask for the next frame now that this one is decoded.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "next" }));
    };
    img.src = url;
  };
}

function startFps() {
  stopFps();
  state.fpsTimer = setInterval(() => {
    $("#fps").textContent = state.frames + " fps";
    state.frames = 0;
  }, 1000);
}
function stopFps() {
  clearInterval(state.fpsTimer);
  $("#fps").textContent = "0 fps";
}

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

// ---- screen pointer → tap / swipe ----------------------------------------
// Coordinates are normalized to 0..1 over the *rendered image* so the server
// can scale them to the real device resolution.
const screen = $("#screen");
let down = null;

function norm(ev) {
  const r = screen.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)),
    t: performance.now(),
  };
}

screen.addEventListener("pointerdown", (ev) => {
  screen.setPointerCapture(ev.pointerId);
  down = norm(ev);
});
screen.addEventListener("pointerup", (ev) => {
  if (!down) return;
  const up = norm(ev);
  const dist = Math.hypot(up.x - down.x, up.y - down.y);
  const dt = up.t - down.t;
  if (dist < 0.02 && dt < 400) {
    send({ type: "tap", x: up.x, y: up.y });
  } else {
    send({ type: "swipe", x1: down.x, y1: down.y, x2: up.x, y2: up.y, ms: Math.max(60, Math.min(600, dt)) });
  }
  down = null;
});

// ---- hardware buttons ----------------------------------------------------
document.querySelectorAll("header button[data-key]").forEach((b) => {
  b.addEventListener("click", () => send({ type: "key", code: Number(b.dataset.key) }));
});

// ---- typing --------------------------------------------------------------
// Send the text box on Enter, or map special keys live when focused on screen.
$("#typebox").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const v = ev.target.value;
    if (v) send({ type: "text", s: v });
    send({ type: "key", code: 66 }); // Enter on device
    ev.target.value = "";
    ev.preventDefault();
  } else if (ev.key === "Backspace" && ev.target.value === "") {
    send({ type: "key", code: 67 }); // DEL
  }
});

// ---- files ---------------------------------------------------------------
async function api(path) {
  const r = await fetch(path, { headers: { "x-token": state.token } });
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
$("#toggle-files").addEventListener("click", () => {
  const f = $("#files");
  f.hidden = !f.hidden;
});

// ---- disconnect ----------------------------------------------------------
$("#disconnect").addEventListener("click", () => {
  if (state.ws) state.ws.close();
  sessionStorage.removeItem("spymyphone_token");
  location.reload();
});
