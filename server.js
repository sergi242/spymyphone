// spymyphone — self-hosted remote control for YOUR OWN Android phone.
//
// Serves a web UI that mirrors the device screen (screencap stream), injects
// taps / swipes / keystrokes, and browses + downloads files, all over ADB.
//
// Security: set an access token via the TOKEN env var. Every HTTP request and
// the WebSocket handshake must present it. Do NOT expose this port raw on the
// internet — tunnel it (Tailscale / WireGuard / SSH). See README.

import express from "express";
import { WebSocketServer } from "ws";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  listDevices,
  screenSize,
  screencap,
  tap,
  swipe,
  keyevent,
  text,
  ls,
  catToStream,
  push,
} from "./lib/adb.js";
import { ScrcpySession } from "./lib/scrcpy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const TOKEN = process.env.TOKEN || "";

if (!TOKEN) {
  console.error(
    "\n[spymyphone] Refusing to start without an access token.\n" +
      "Set one, e.g.:  TOKEN=$(openssl rand -hex 16) npm start\n"
  );
  process.exit(1);
}

// Constant-time token comparison to avoid timing leaks.
function tokenOk(given) {
  if (typeof given !== "string" || given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}

const app = express();
app.use(express.json({ limit: "1mb" }));

// --- auth middleware for /api ---------------------------------------------
app.use("/api", (req, res, next) => {
  const given = req.get("x-token") || req.query.token;
  if (!tokenOk(given)) return res.status(401).json({ error: "bad token" });
  next();
});

// Static UI (index.html itself is public; it asks for the token at runtime).
app.use(express.static(path.join(__dirname, "public")));

// --- REST API --------------------------------------------------------------

app.get("/api/devices", async (_req, res) => {
  try {
    res.json({ devices: await listDevices() });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get("/api/screensize", async (_req, res) => {
  try {
    res.json(await screenSize());
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get("/api/files", async (req, res) => {
  try {
    res.json(await ls(req.query.path || "/sdcard"));
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Upload: raw request body streamed to a temp file, then `adb push` to the
// device. Destination dir in ?path, file name in the X-Filename header.
app.post("/api/upload", (req, res) => {
  const dir = req.query.path;
  const name = req.get("x-filename");
  if (!dir || !name) return res.status(400).json({ error: "missing path or X-Filename" });
  const safeName = path.basename(name); // no traversal in the name
  const tmp = path.join(os.tmpdir(), `spymyphone-${crypto.randomBytes(8).toString("hex")}`);
  const out = fs.createWriteStream(tmp);
  req.pipe(out);
  out.on("error", (e) => res.status(500).json({ error: String(e.message) }));
  out.on("finish", async () => {
    const remote = (dir.endsWith("/") ? dir : dir + "/") + safeName;
    try {
      await push(tmp, remote);
      res.json({ ok: true, path: remote });
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    } finally {
      fs.unlink(tmp, () => {});
    }
  });
});

app.get("/api/download", (req, res) => {
  const p = req.query.path;
  if (!p) return res.status(400).json({ error: "missing path" });
  const child = catToStream(p);
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${path.basename(p).replace(/"/g, "")}"`
  );
  child.stdout.pipe(res);
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  child.on("close", (code) => {
    if (code !== 0 && !res.headersSent) res.status(500).end(err);
  });
  req.on("close", () => child.kill());
});

// --- HTTP + WebSocket server ----------------------------------------------

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

// Authenticate the WS upgrade using ?token=.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (!tokenOk(url.searchParams.get("token"))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", (ws) => {
  let size = { width: 1080, height: 1920 };
  screenSize().then((s) => (size = s)).catch(() => {});

  // --- screen streaming -----------------------------------------------------
  // Two modes:
  //   "screencap" (default): ack-paced PNG screenshot loop. Simple, reliable.
  //   "scrcpy": low-latency H.264 video relayed from scrcpy-server to WebCodecs.
  let streaming = false;
  let closed = false;
  let scrcpy = null;

  // screencap: send one frame, then wait for the client's "next" ack.
  async function sendFrame() {
    if (closed || !streaming) return;
    try {
      const png = await screencap();
      if (closed) return;
      ws.send(png, { binary: true });
    } catch (e) {
      if (!closed) ws.send(JSON.stringify({ type: "error", msg: String(e.message || e) }));
    }
  }

  async function startScrcpy(opts = {}) {
    scrcpy = new ScrcpySession(opts);
    scrcpy.on("meta", (m) => ws.send(JSON.stringify({ type: "video-meta", ...m })));
    scrcpy.on("log", (l) => process.stdout.write("[scrcpy] " + l));
    scrcpy.on("error", (e) => {
      if (!closed) ws.send(JSON.stringify({ type: "error", msg: "scrcpy: " + String(e.message || e) }));
    });
    scrcpy.on("packet", (p) => {
      if (closed || ws.readyState !== ws.OPEN) return;
      // 1-byte flag header: bit0 config, bit1 keyframe. Then Annex-B payload.
      const flags = (p.config ? 1 : 0) | (p.key ? 2 : 0);
      ws.send(Buffer.concat([Buffer.from([flags]), p.data]), { binary: true });
    });
    try {
      await scrcpy.start();
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", msg: "scrcpy start failed: " + String(e.message || e) }));
      scrcpy = null;
    }
  }

  async function stopScrcpy() {
    const s = scrcpy;
    scrcpy = null;
    if (s) await s.stop();
  }

  ws.on("message", async (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    try {
      switch (msg.type) {
        case "start":
          if (msg.mode === "scrcpy") {
            await stopScrcpy();
            await startScrcpy({
              bitRate: msg.bitRate,
              maxFps: msg.maxFps,
              maxSize: msg.maxSize,
            });
          } else {
            streaming = true;
            sendFrame();
          }
          break;
        case "stop":
          streaming = false;
          await stopScrcpy();
          break;
        case "next": // screencap ack: ready for the next frame
          if (streaming) sendFrame();
          break;
        case "tap":
          await tap(msg.x * size.width, msg.y * size.height);
          break;
        case "swipe":
          await swipe(
            msg.x1 * size.width, msg.y1 * size.height,
            msg.x2 * size.width, msg.y2 * size.height,
            msg.ms || 150
          );
          break;
        case "key":
          await keyevent(msg.code);
          break;
        case "text":
          await text(String(msg.s || ""));
          break;
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", msg: String(e.message || e) }));
    }
  });

  ws.on("close", () => {
    closed = true;
    streaming = false;
    stopScrcpy();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\n[spymyphone] listening on http://${HOST}:${PORT}`);
  console.log(`[spymyphone] open it with  ?token=<your TOKEN>  appended, or paste the token in the UI.`);
  if (HOST === "0.0.0.0") {
    console.log(
      "[spymyphone] WARNING: bound to 0.0.0.0 — only do this behind a VPN/tunnel, never on an open network."
    );
  }
});
