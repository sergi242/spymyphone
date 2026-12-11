# spymyphone

A small self-hosted web app to **view, control and browse your own Android
phone** from a computer, over ADB. Live screen mirror (screenshot stream),
tap / swipe / type injection, hardware buttons, and a file browser with
downloads — all in the browser.

> **Use it only on a device you own or are explicitly authorised to manage.**
> It requires physical setup on the phone (enabling USB debugging and
> approving the connection), and the phone shows the debugging state. This is
> a remote-control tool, **not** covert monitoring software. Do not install or
> use it to surveil another person — that is illegal in most places.

---

## How it works

```
browser  ──HTTP/WebSocket──►  Node server (your PC)  ──adb──►  Android phone
          screen + control                                     USB or Wi‑Fi
```

- **Screen — two modes:**
  - *screencap* (default): `adb exec-out screencap -p` in an ack-paced loop,
    PNG frames to the browser. Simple, reliable, ~**5–15 fps**.
  - *HD video* (toggle "HD" in the header): a real **scrcpy** H.264 stream.
    The server pushes `scrcpy-server.jar`, starts it over a forward tunnel, and
    relays the H.264 packets; the browser decodes them with **WebCodecs**
    (`VideoDecoder`) onto a canvas. Smooth, low-latency, full frame rate.
    Needs `npm run setup` once (downloads the jar) and a WebCodecs browser
    (recent Chrome/Edge).
- **Control**: browser pointer/keys map to `adb shell input tap|swipe|text|keyevent`.
- **Files**: `adb shell ls` to browse, `adb exec-out cat` to download, and
  `adb push` to upload (⬆ button in the file panel).

---

## 1. Install ADB on your computer

- **Linux**: `sudo apt install android-tools-adb` (or your distro's package)
- **macOS**: `brew install android-platform-tools`
- **Windows**: install *Android SDK Platform Tools*, add it to PATH

Check: `adb version`.

## 2. Enable USB debugging on the phone

1. Settings → About phone → tap **Build number** 7 times (unlocks Developer options).
2. Settings → System → **Developer options** → turn on **USB debugging**.
3. Plug the phone into the computer with a USB cable.
4. On the phone, tap **Allow** on the "Allow USB debugging?" prompt (tick
   "Always allow from this computer").

Verify the PC sees it:

```bash
adb devices
```

You should see your device with state `device` (not `unauthorized`).

## 3. (Optional) Switch to Wi‑Fi so the cable can come out

With the phone still plugged in once:

```bash
adb tcpip 5555
adb shell ip route   # find the phone's IP, e.g. 192.168.1.42
adb connect 192.168.1.42:5555
```

Now you can unplug the cable. (Android 11+ also has wireless debugging with a
pairing code under Developer options.)

## 4. Run the app

```bash
npm install
npm run setup            # one-time: downloads scrcpy-server.jar for HD video
TOKEN=$(openssl rand -hex 16) npm start
```

`npm run setup` is optional — skip it and the app still works in the default
screencap mode; the HD toggle just won't have a server jar to push.

It prints the token and listens on `http://127.0.0.1:8787`. Open that in your
browser and paste the token (or append `?token=...`).

Environment variables:

| var          | default       | meaning                                        |
|--------------|---------------|------------------------------------------------|
| `TOKEN`      | *(required)*  | access token; the app refuses to start without it |
| `PORT`       | `8787`        | listen port                                    |
| `HOST`       | `127.0.0.1`   | bind address (see security note before changing) |
| `ADB_PATH`   | `adb`         | path to the adb binary                         |
| `ADB_SERIAL` | *(unset)*     | pin a device when several are connected        |
| `SCRCPY_SERVER` | `vendor/scrcpy-server.jar` | path to the scrcpy server jar (HD video) |

---

## 5. Remote access over the internet (off Wi‑Fi)

**Do not** bind to `0.0.0.0` and forward the port on your router. ADB-level
control exposed to the open internet is dangerous. Put it behind a private
tunnel instead:

### Recommended: Tailscale (free, easy)

1. Install Tailscale on **your PC** and sign in — `tailscale up`.
2. Keep spymyphone bound to localhost (default), OR bind it to the Tailscale
   interface. The simplest setup: install Tailscale on the PC that has the
   phone, run spymyphone there with `HOST=0.0.0.0`, and reach it from your
   other devices at `http://<pc-tailscale-ip>:8787`. Tailscale encrypts the
   link and only your own devices can connect.
3. Even then, the `TOKEN` is still required — keep it secret.

### Alternatives

- **SSH tunnel**: `ssh -L 8787:127.0.0.1:8787 you@your-pc` from the remote
  machine, then browse `http://127.0.0.1:8787` locally. The server stays on
  localhost; nothing is exposed.
- **WireGuard**: same idea as Tailscale if you run your own VPN.

For real HTTPS (so the browser uses `wss://`), terminate TLS with a reverse
proxy (Caddy/nginx) on the tunnel, or rely on Tailscale's encrypted transport.

---

## Security notes

- The token is checked in constant time on every HTTP request and the
  WebSocket handshake. Use a long random one.
- There is no rate limiting or user accounts — this is a personal tool, meant
  to live behind a VPN/tunnel, not on a public host.
- Anyone with the token can fully drive the phone. Treat it like a password.

## Roadmap / upgrade ideas

- ✅ Low-latency H.264 video via `scrcpy-server` + WebCodecs (HD toggle).
- ✅ File upload (`adb push`, ⬆ button).
- In-browser preview of images/text before download.
- Clipboard sync, app launcher, multi-device switcher in the UI.
- Audio forwarding (scrcpy audio socket).
- Lower-latency input via the scrcpy control socket instead of `adb input`.

## License

Personal use. No warranty.
