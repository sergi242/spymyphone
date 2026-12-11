// Downloads the pinned scrcpy-server binary into ./vendor/scrcpy-server.jar.
// Run once: `npm run setup`. The jar is pushed to the device at runtime to
// enable the low-latency H.264 video stream. Version MUST match SCRCPY_VERSION
// in lib/scrcpy.js.

import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "2.4";
const URL = `https://github.com/Genymobile/scrcpy/releases/download/v${VERSION}/scrcpy-server-v${VERSION}`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "..", "vendor");
const out = path.join(outDir, "scrcpy-server.jar");

async function main() {
  await mkdir(outDir, { recursive: true });
  try {
    const s = await stat(out);
    if (s.size > 10000) {
      console.log(`[setup] scrcpy-server already present (${s.size} bytes): ${out}`);
      return;
    }
  } catch {}

  console.log(`[setup] downloading scrcpy-server v${VERSION} …`);
  const res = await fetch(URL, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(res.body, createWriteStream(out));
  const s = await stat(out);
  if (s.size < 10000) throw new Error(`downloaded file too small (${s.size} bytes)`);
  console.log(`[setup] saved ${s.size} bytes to ${out}`);
}

main().catch((e) => {
  console.error("[setup] " + e.message);
  process.exit(1);
});
