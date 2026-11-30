# FileBeam

Send files straight from one device to another in the browser. Files travel peer-to-peer over an encrypted WebRTC connection when the network allows it, fall back to a streaming relay when it doesn't, and are never stored on a server.

## How it works

1. **Send:** pick files and tap **Share**. You get a 6-character code, a link and a QR code.
2. **Receive:** on the other device, open the site, tap **Receive** and enter the code, or scan the QR code.
3. The files go directly between the two browsers. The free [PeerJS](https://peerjs.com) server only helps the devices find each other.

### When a direct connection is blocked

Some networks block device-to-device connections, even when both devices are on the same Wi-Fi (Wi-Fi client isolation, carrier-grade NAT). If the direct connection hasn't opened after 12 seconds, FileBeam switches to the public [Piping Server](https://github.com/nwtgck/piping-server) relay at `ppng.io` automatically:

- No account and no setup.
- Data is streamed through the relay over HTTPS and is not stored. It is encrypted in transit, but not end-to-end, so the relay operator could in principle see it.
- It is slower: roughly 150–300 KB/s in browsers. That's fine for photos and documents, but slow for big videos.
- The app shows **direct** or **via relay** for every transfer.

For faster relayed transfers you can add a free TURN server instead: set `TURN_CREDENTIALS_URL` in `app.js` to a [Metered Open Relay](https://www.metered.ca/tools/openrelay/) credentials URL (free account, 20 GB/month).

## Install as an app (PWA)

- **Android / desktop Chrome or Edge:** tap **Install app** in the header, or use the browser's install option.
- **iPhone / iPad:** in Safari, tap Share, then **Add to Home Screen**.

Once installed, FileBeam:
- opens instantly and works offline (transfers still need an internet connection to find the other device)
- appears in the Android share sheet: share photos or files from any app to FileBeam to send them
- has Send and Receive shortcuts when you long-press the app icon

When you change `index.html` or `app.js`, bump `VERSION` in `sw.js` so installed apps pick up the update.

## Stack

- Plain HTML and JavaScript, no build step
- [Tailwind CSS](https://tailwindcss.com) (browser build, loaded from a CDN)
- [PeerJS](https://peerjs.com) for WebRTC signaling
- [qrcodejs](https://github.com/davidshimjs/qrcodejs) for the QR code
- [Piping Server](https://github.com/nwtgck/piping-server) (`ppng.io`) as the no-signup relay fallback

## Run locally

```sh
python -m http.server 8000
```

Open http://localhost:8000 in two browser tabs: send from one, receive in the other.

## Limits

- Both devices must keep the page open until the transfer finishes.
- On networks that block direct connections, transfers go through the slower relay (see above).
- The receiving browser holds files in memory before saving, so very large files (several GB) may not work on phones.
