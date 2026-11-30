# FileBeam

Send files straight from one device to another in the browser. Files travel peer-to-peer over an encrypted WebRTC connection and are never uploaded to a server.

## How it works

1. **Send:** pick files and tap **Share**. You get a 6-character code, a link and a QR code.
2. **Receive:** on the other device, open the site, tap **Receive** and enter the code, or scan the QR code.
3. The files go directly between the two browsers. The free [PeerJS](https://peerjs.com) server only helps the devices find each other.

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

## Run locally

```sh
python -m http.server 8000
```

Open http://localhost:8000 in two browser tabs: send from one, receive in the other.

## Limits

- Both devices must keep the page open until the transfer finishes.
- Some networks (some mobile data, office or college Wi-Fi) block direct peer-to-peer connections. Putting both devices on the same Wi-Fi usually helps.
- The receiving browser holds files in memory before saving, so very large files (several GB) may not work on phones.
