// Thin wrapper around the `adb` CLI.
// Every function targets a single device (set ADB_SERIAL to pick one when
// several are connected). This module runs shell commands on the HOST machine
// where the phone is plugged in / paired — never inside a sandbox.

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const ADB = process.env.ADB_PATH || "adb";
const SERIAL = process.env.ADB_SERIAL || "";

// Build the base argument list, injecting `-s <serial>` when pinned.
function baseArgs(extra) {
  const a = [];
  if (SERIAL) a.push("-s", SERIAL);
  return a.concat(extra);
}

// Run an adb command and return { stdout, stderr } as strings.
export async function adb(args, { maxBuffer = 32 * 1024 * 1024 } = {}) {
  return execFileP(ADB, baseArgs(args), { maxBuffer, encoding: "utf8" });
}

// Run an adb command and return raw stdout Buffer (for binary: screencap, cat).
export function adbBuffer(args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      ADB,
      baseArgs(args),
      { maxBuffer, encoding: "buffer" },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr?.toString();
          return reject(err);
        }
        resolve(stdout);
      }
    );
  });
}

// Spawn an adb command and return the child process (for streaming stdout).
export function adbSpawn(args) {
  return spawn(ADB, baseArgs(args), { stdio: ["ignore", "pipe", "pipe"] });
}

// List connected devices as [{ serial, state }].
export async function listDevices() {
  const { stdout } = await execFileP(ADB, ["devices"], { encoding: "utf8" });
  return stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [serial, state] = l.split(/\s+/);
      return { serial, state };
    });
}

// Physical screen size, e.g. { width: 1080, height: 2340 }.
export async function screenSize() {
  const { stdout } = await adb(["shell", "wm", "size"]);
  // Prefer "Override size" if present, else "Physical size".
  const over = stdout.match(/Override size:\s*(\d+)x(\d+)/);
  const phys = stdout.match(/Physical size:\s*(\d+)x(\d+)/);
  const m = over || phys;
  if (!m) throw new Error("could not read screen size: " + stdout);
  return { width: Number(m[1]), height: Number(m[2]) };
}

// One screenshot as a PNG Buffer.
export function screencap() {
  // exec-out avoids the CRLF mangling that plain `screencap` stdout had on
  // older adb; -p gives PNG directly.
  return adbBuffer(["exec-out", "screencap", "-p"]);
}

// --- Input injection -------------------------------------------------------

export function tap(x, y) {
  return adb(["shell", "input", "tap", String(Math.round(x)), String(Math.round(y))]);
}

export function swipe(x1, y1, x2, y2, ms = 150) {
  return adb([
    "shell", "input", "swipe",
    String(Math.round(x1)), String(Math.round(y1)),
    String(Math.round(x2)), String(Math.round(y2)),
    String(Math.round(ms)),
  ]);
}

export function keyevent(code) {
  return adb(["shell", "input", "keyevent", String(code)]);
}

export function text(s) {
  // `input text` wants spaces as %s and chokes on some punctuation; escape it.
  const safe = s.replace(/ /g, "%s").replace(/(["$`\\&'<>|;()])/g, "\\$1");
  return adb(["shell", "input", "text", safe]);
}

// --- File system -----------------------------------------------------------

// List a directory. Returns [{ name, path, isDir, size, mtime }].
export async function ls(dir) {
  const path = normalizeDir(dir);
  // -A = almost all (skip . and ..), -l = long, --full-time for parseable mtime.
  // toybox ls on Android supports these.
  const { stdout } = await adb(["shell", "ls", "-Al", "--full-time", shq(path)]);
  const out = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("total ")) continue;
    // perms links owner group size date time tz name...
    const m = t.match(
      /^([dlbcps-])\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\S+)\s+(\S+)\s+\S+\s+(.*)$/
    );
    if (!m) continue;
    let name = m[5];
    const isLink = m[1] === "l";
    if (isLink && name.includes(" -> ")) name = name.split(" -> ")[0];
    if (name === "." || name === "..") continue;
    const isDir = m[1] === "d";
    out.push({
      name,
      path: joinPath(path, name),
      isDir,
      isLink,
      size: Number(m[2]),
      mtime: `${m[3]} ${m[4]}`,
    });
  }
  // Dirs first, then alphabetical.
  out.sort((a, b) =>
    a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1
  );
  return { path, entries: out };
}

// Stream a file's bytes from the device to an HTTP response.
export function catToStream(path) {
  const child = adbSpawn(["exec-out", "cat", shq(path)]);
  return child;
}

// Push a local file to the device.
export function push(localPath, remotePath) {
  return adb(["push", localPath, remotePath]);
}

// --- helpers ---------------------------------------------------------------

function normalizeDir(dir) {
  if (!dir || dir === "") return "/sdcard";
  return dir;
}

function joinPath(dir, name) {
  return dir.endsWith("/") ? dir + name : dir + "/" + name;
}

// Single-quote a path for the Android shell.
function shq(p) {
  return "'" + String(p).replace(/'/g, "'\\''") + "'";
}
