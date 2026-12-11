// Low-latency H.264 video via scrcpy-server (forward tunnel).
//
// Flow (scrcpy 2.x protocol, send_* metadata on):
//   1. push scrcpy-server.jar to the device
//   2. `adb forward tcp:0 localabstract:scrcpy_<scid>`  -> local port
//   3. start the server with app_process; it listens on that abstract socket
//   4. connect to the forwarded TCP port and read the stream:
//        [1]  dummy byte (0x00)
//        [64] device name, NUL-padded          (send_device_meta)
//        [12] codec meta: codecId u32, w u32, h u32   (send_codec_meta)
//        then repeating frames                  (send_frame_meta):
//          [8]  pts u64 (top 2 bits = flags), [4] len u32, [len] Annex-B H.264
//
// We relay each packet to the browser, which decodes it with WebCodecs.

import net from "node:net";
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adb, adbSpawn } from "./adb.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SCRCPY_VERSION = "2.4"; // MUST match the jar from scripts/get-scrcpy.mjs
const DEVICE_JAR = "/data/local/tmp/scrcpy-server.jar";

const FLAG_CONFIG = 1n << 63n;
const FLAG_KEY = 1n << 62n;
const PTS_MASK = (1n << 62n) - 1n;

export class ScrcpySession extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.jarPath = opts.jarPath || process.env.SCRCPY_SERVER || path.join(__dirname, "..", "vendor", "scrcpy-server.jar");
    this.bitRate = opts.bitRate || 8_000_000;
    this.maxFps = opts.maxFps || 60;
    this.maxSize = opts.maxSize || 0; // 0 = native resolution
    this.scid = randScid();
    this.socketName = `scrcpy_${this.scid}`;
    this.port = null;
    this.proc = null;
    this.sock = null;
    this._stopped = false;

    // parser state
    this._buf = Buffer.alloc(0);
    this._phase = "dummy"; // dummy -> device -> codec -> frameHeader -> framePayload
    this._need = 1;
    this._frameMeta = null;
  }

  async start() {
    // 1. push the server jar (idempotent)
    await adb(["push", this.jarPath, DEVICE_JAR]);

    // 2. forward a free local TCP port to the device's abstract socket
    const { stdout } = await adb(["forward", "tcp:0", `localabstract:${this.socketName}`]);
    this.port = Number(stdout.trim());
    if (!this.port) throw new Error("adb forward returned no port: " + stdout);

    // 3. start the server process
    this.proc = adbSpawn([
      "shell",
      `CLASSPATH=${DEVICE_JAR}`,
      "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
      `scid=${this.scid}`,
      "log_level=info",
      "video=true", "audio=false", "control=false",
      "tunnel_forward=true", "cleanup=true",
      "send_dummy_byte=true", "send_device_meta=true",
      "send_codec_meta=true", "send_frame_meta=true",
      "video_codec=h264",
      `max_size=${this.maxSize}`,
      `video_bit_rate=${this.bitRate}`,
      `max_fps=${this.maxFps}`,
    ]);
    this.proc.stdout.on("data", (d) => this.emit("log", d.toString()));
    this.proc.stderr.on("data", (d) => this.emit("log", d.toString()));
    this.proc.on("close", (code) => {
      if (!this._stopped) this.emit("error", new Error("scrcpy server exited (" + code + ")"));
    });

    // 4. connect (retry: the server needs a moment to bind the socket)
    await this._connectWithRetry();
    return this;
  }

  async _connectWithRetry(attempts = 40, delayMs = 50) {
    for (let i = 0; i < attempts; i++) {
      if (this._stopped) return;
      try {
        this.sock = await connect(this.port);
        this.sock.on("data", (c) => this._onData(c));
        this.sock.on("error", (e) => !this._stopped && this.emit("error", e));
        this.sock.on("close", () => !this._stopped && this.emit("error", new Error("video socket closed")));
        return;
      } catch (e) {
        await sleep(delayMs);
      }
    }
    throw new Error("could not connect to scrcpy socket on port " + this.port);
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    // Consume as many complete units as the current phase allows.
    for (;;) {
      if (this._buf.length < this._need) return;
      const take = this._buf.subarray(0, this._need);
      this._buf = this._buf.subarray(this._need);

      switch (this._phase) {
        case "dummy":
          this._phase = "device";
          this._need = 64;
          break;
        case "device":
          this._phase = "codec";
          this._need = 12;
          break;
        case "codec": {
          const codecId = take.readUInt32BE(0);
          const width = take.readUInt32BE(4);
          const height = take.readUInt32BE(8);
          this.emit("meta", { codecId, width, height });
          this._phase = "frameHeader";
          this._need = 12;
          break;
        }
        case "frameHeader": {
          const pts = take.readBigUInt64BE(0);
          const len = take.readUInt32BE(8);
          this._frameMeta = {
            config: (pts & FLAG_CONFIG) !== 0n,
            key: (pts & FLAG_KEY) !== 0n,
            ptsMicros: Number(pts & PTS_MASK),
          };
          this._phase = "framePayload";
          this._need = len;
          break;
        }
        case "framePayload":
          this.emit("packet", { ...this._frameMeta, data: take });
          this._phase = "frameHeader";
          this._need = 12;
          break;
      }
    }
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    try { this.sock?.destroy(); } catch {}
    try { this.proc?.kill("SIGKILL"); } catch {}
    if (this.port) {
      try { await adb(["forward", "--remove", `tcp:${this.port}`]); } catch {}
    }
  }
}

function randScid() {
  // 31-bit value, 8 hex chars (scrcpy parses scid as hex; keep top bit clear).
  const n = Math.floor(Math.random() * 0x7fffffff);
  return n.toString(16).padStart(8, "0");
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
