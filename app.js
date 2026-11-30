'use strict';

/* ------------------------------------------------------------------
 * FileBeam: peer-to-peer file sharing in the browser.
 *
 * How it works:
 *  - The sender registers with the free PeerJS signaling server under
 *    an ID built from a short random code (e.g. "filebeam-v1-K7M2QX").
 *  - The receiver connects to that ID. The signaling server only helps
 *    the two browsers find each other; the file data then flows
 *    directly between them over an encrypted WebRTC data channel.
 *  - Protocol: JSON text messages for control, raw ArrayBuffers for
 *    file bytes:  manifest -> (file-start, chunks..., file-end)* -> done
 *    and the receiver answers with "received".
 * ------------------------------------------------------------------ */

const PREFIX = 'filebeam-v1-';
// Fallback when a direct connection is blocked: a public Piping Server
// (https://github.com/nwtgck/piping-server). It streams data from sender to
// receiver over HTTPS and stores nothing. No account needed.
const RELAY = 'https://ppng.io';
const RELAY_HANDSHAKE_TIMEOUT = 20000;
const CODE_LEN = 6;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L confusion
const CHUNK = 16 * 1024;              // bytes per data-channel message
const READ_SLICE = 1024 * 1024;       // bytes read from disk at a time
const MAX_BUFFERED = 4 * 1024 * 1024; // backpressure limit on the channel
const CONNECT_TIMEOUT = 12000; // then fall back to the relay
const PREVIEW_MAX = 50 * 1024 * 1024; // show image thumbnails up to this size
const RING_CIRC = 2 * Math.PI * 34;

const $ = (sel) => document.querySelector(sel);

const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_STANDALONE = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/* ============================ helpers ============================ */

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const ICON_PATHS = {
  x: 'M6 18 18 6M6 6l12 12',
  download: 'M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3',
  check: 'm4.5 12.75 6 6 9-13.5',
  alert: 'M12 9v3.75m0 3.75h.008v.008H12v-.008ZM21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  device: 'M10.5 1.5H8.25A2.25 2.25 0 0 0 6 3.75v16.5a2.25 2.25 0 0 0 2.25 2.25h7.5A2.25 2.25 0 0 0 18 20.25V3.75a2.25 2.25 0 0 0-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3',
};

function icon(name, cls = 'size-5', stroke = 2) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(stroke));
  svg.setAttribute('class', cls);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

function makeCode() {
  const a = new Uint32Array(CODE_LEN);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => ALPHABET[x % ALPHABET.length]).join('');
}

function normalizeCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + units[i];
}

function formatDuration(sec) {
  sec = Math.max(1, Math.ceil(sec));
  if (sec < 60) return sec + 's';
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** "8.1 MB/s · 12s left" or "" if too early to tell. */
function rateText(done, total, t0) {
  const s = (performance.now() - t0) / 1000;
  if (s < 0.5 || done <= 0) return '';
  const rate = done / s;
  const left = (total - done) / rate;
  return `${formatBytes(rate)}/s` + (left > 0.5 ? ` · ${formatDuration(left)} left` : '');
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

/* ---------- network paths (ICE servers) ----------
 * STUN lets two devices find a direct path. When routers or the ISP block that
 * (Wi-Fi client isolation, carrier-grade NAT), a TURN relay carries the
 * still-encrypted data instead. TURN credentials come from Metered's free
 * Open Relay (20 GB/month). Paste your credentials URL below:
 *   https://<your-app>.metered.live/api/v1/turn/credentials?apiKey=<key>
 */
const TURN_CREDENTIALS_URL = '';

const STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];
let iceServers = STUN_SERVERS;

const iceReady = (async () => {
  if (!TURN_CREDENTIALS_URL) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(TURN_CREDENTIALS_URL, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(t);
    const list = await res.json();
    if (Array.isArray(list) && list.length) iceServers = [...STUN_SERVERS, ...list];
  } catch { /* relay unavailable: direct connections still work */ }
})();

function peerOptions() {
  return { debug: 1, config: { iceServers } };
}

/** 'direct' or 'relay' for an open connection ('' if unknown). */
async function connectionType(conn) {
  try {
    const pc = conn.peerConnection;
    if (!pc) return '';
    const stats = await pc.getStats();
    let pairId = '';
    stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId; });
    let pair = null;
    stats.forEach((s) => {
      if (s.type !== 'candidate-pair') return;
      if (pairId ? s.id === pairId : (s.selected || (s.nominated && s.state === 'succeeded'))) pair = s;
    });
    if (!pair) return '';
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    return local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct';
  } catch {
    return '';
  }
}

function describeError(err) {
  switch (err && err.type) {
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return 'Could not reach the connection server. Check your internet connection.';
    case 'browser-incompatible':
      return 'This browser does not support peer-to-peer transfers.';
    case 'webrtc':
      return 'The direct connection failed. Try putting both devices on the same Wi-Fi.';
    default:
      return (err && err.message) || 'Something went wrong.';
  }
}

/* File-type badge: coloured tile with the extension. */
const FILE_CATS = [
  [/^(jpe?g|png|gif|webp|heic|heif|svg|bmp|avif|tiff?)$/, 'bg-pink-400/10 text-pink-300'],
  [/^(mp4|mov|mkv|avi|webm|m4v|wmv)$/, 'bg-violet-400/10 text-violet-300'],
  [/^(mp3|wav|flac|m4a|aac|ogg|opus)$/, 'bg-amber-400/10 text-amber-300'],
  [/^(zip|rar|7z|tar|gz|tgz|bz2|xz)$/, 'bg-orange-400/10 text-orange-300'],
  [/^pdf$/, 'bg-red-400/10 text-red-300'],
  [/^(docx?|txt|md|rtf|odt|pages)$/, 'bg-sky-400/10 text-sky-300'],
  [/^(xlsx?|csv|ods|numbers)$/, 'bg-emerald-400/10 text-emerald-300'],
  [/^(pptx?|odp|key)$/, 'bg-orange-400/10 text-orange-300'],
  [/^(js|ts|jsx|tsx|py|java|c|cpp|h|cs|go|rs|rb|php|html|css|json|xml|yml|yaml|sh)$/, 'bg-gold-400/10 text-gold-300'],
  [/^(apk|exe|msi|dmg|iso|ipa)$/, 'bg-white/[0.06] text-zinc-200'],
];

function fileBadge(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const match = FILE_CATS.find(([re]) => re.test(ext));
  const color = match ? match[1] : 'bg-white/[0.05] text-zinc-300';
  return el('div',
    `grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl text-[10px] font-bold uppercase tracking-wide ${color}`,
    (ext || 'file').slice(0, 4));
}

function makeProgress(cls = 'mt-2') {
  const wrap = el('div', `${cls} h-1.5 overflow-hidden rounded-full bg-white/[0.07]`);
  const bar = el('div', 'h-full w-0 rounded-full bg-linear-to-r from-gold-500 to-gold-200 transition-[width] duration-200 ease-out');
  wrap.append(bar);
  return {
    node: wrap,
    set(frac) { bar.style.width = (Math.max(0, Math.min(1, frac)) * 100).toFixed(1) + '%'; },
    state(kind) {
      bar.classList.remove('from-gold-500', 'to-gold-200', 'from-gold-400', 'to-gold-100', 'from-rose-500', 'to-rose-400');
      if (kind === 'ok') bar.classList.add('from-gold-400', 'to-gold-100');
      else if (kind === 'error') bar.classList.add('from-rose-500', 'to-rose-400');
      else bar.classList.add('from-gold-500', 'to-gold-200');
    },
  };
}

const PILL_COLORS = {
  amber: 'bg-amber-400/10 text-amber-200 ring-amber-300/20',
  gold: 'bg-gold-300/10 text-gold-200 ring-gold-300/25',
  emerald: 'bg-emerald-400/10 text-emerald-300 ring-emerald-400/20',
  rose: 'bg-rose-400/10 text-rose-300 ring-rose-400/20',
};
function setPill(node, text, color) {
  node.className = `inline-flex shrink-0 items-center rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset ${PILL_COLORS[color]}`;
  node.textContent = text;
}

function toast(message) {
  const t = el('div',
    'pointer-events-auto flex items-center gap-2 rounded-xl border border-white/10 bg-zinc-900/90 px-4 py-2.5 text-sm font-medium text-zinc-100 shadow-2xl backdrop-blur translate-y-2 opacity-0 transition duration-300');
  t.append(icon('check', 'size-4 text-gold-300', 2.5), el('span', null, message));
  $('#toasts').append(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.remove('translate-y-2', 'opacity-0')));
  setTimeout(() => {
    t.classList.add('translate-y-2', 'opacity-0');
    setTimeout(() => t.remove(), 300);
  }, 2000);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copied`);
  } catch {
    prompt('Copy this:', text);
  }
}

/* ============ keep device awake, warn before leaving mid-transfer ============ */

let busy = 0;
let wakeLock = null;

async function syncWakeLock() {
  try {
    if (busy > 0 && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (busy === 0 && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not supported or denied: fine */ }
}

function setBusy(delta) {
  busy = Math.max(0, busy + delta);
  syncWakeLock();
}

document.addEventListener('visibilitychange', syncWakeLock);
window.addEventListener('beforeunload', (e) => {
  if (busy > 0) { e.preventDefault(); e.returnValue = ''; }
});
// Don't let the browser open a file dropped outside the drop zone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

/* ============================ online pill ============================ */

function updateNetPill() {
  const pill = $('#net-pill');
  const on = navigator.onLine;
  pill.replaceChildren(
    el('span', `size-2 rounded-full ${on ? 'bg-emerald-400' : 'bg-rose-400'}`),
    el('span', null, on ? 'Online' : 'Offline'),
  );
}
window.addEventListener('online', updateNetPill);
window.addEventListener('offline', updateNetPill);
updateNetPill();

/* ============================== tabs ============================== */

function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', String(on));
    b.classList.toggle('text-white', on);
    b.classList.toggle('text-zinc-500', !on);
  });
  $('#tab-indicator').style.transform = name === 'receive' ? 'translateX(100%)' : '';
  $('#tab-send').hidden = name !== 'send';
  $('#tab-receive').hidden = name !== 'receive';
  if (name === 'receive' && !$('#recv-form').hidden) focusFirstEmpty();
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

/* =================================================================
 * SEND
 * ================================================================= */

const selected = [];
let sendPeer = null;
let sharing = false;
let deviceCount = 0;

const fileInput = $('#file-input');
const drop = $('#drop');

fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => {
  e.preventDefault(); drop.dataset.over = 'true';
}));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => {
  e.preventDefault(); delete drop.dataset.over;
}));
drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));

$('#clear-btn').addEventListener('click', () => { selected.length = 0; renderSelected(); });

function addFiles(list) {
  for (const f of list) selected.push(f);
  renderSelected();
}

function renderSelected() {
  const ul = $('#selected');
  ul.replaceChildren();
  selected.forEach((f, i) => {
    const li = el('li', 'row-card animate-pop');
    const info = el('div', 'min-w-0 flex-1');
    info.append(
      el('p', 'truncate text-sm font-medium', f.name),
      el('p', 'text-xs text-zinc-400', formatBytes(f.size)),
    );
    const rm = el('button', 'btn-ghost');
    rm.type = 'button';
    rm.title = 'Remove';
    rm.setAttribute('aria-label', 'Remove ' + f.name);
    rm.append(icon('x', 'size-4'));
    rm.addEventListener('click', () => { selected.splice(i, 1); renderSelected(); });
    li.append(fileBadge(f.name), info, rm);
    ul.append(li);
  });

  const total = selected.reduce((a, f) => a + f.size, 0);
  $('#selected-head').hidden = selected.length === 0;
  $('#selected-count').textContent = `${plural(selected.length, 'file')} · ${formatBytes(total)}`;
  $('#share-btn').disabled = selected.length === 0;
  $('#share-label').textContent = selected.length
    ? `Share ${plural(selected.length, 'file')}`
    : 'Choose files to share';
}

$('#share-btn').addEventListener('click', () => {
  if (!window.Peer) { toast('Could not load the connection library. Reload the page.'); return; }
  const total = selected.reduce((a, f) => a + f.size, 0);
  $('#send-pick').hidden = true;
  $('#send-share').hidden = false;
  $('#transfers').replaceChildren();
  $('#share-summary').textContent = `Sharing ${plural(selected.length, 'file')} · ${formatBytes(total)}`;
  renderCode(null);
  sharing = true;
  setBusy(1);
  startSharing();
});

$('#stop-btn').addEventListener('click', stopSharing);

function stopSharing() {
  if (sendPeer) { const p = sendPeer; sendPeer = null; p.destroy(); }
  if (relayCtrl) { relayCtrl.abort(); relayCtrl = null; }
  if (sharing) { sharing = false; setBusy(-1); }
  $('#qr').replaceChildren();
  $('#link-box').hidden = true;
  $('#copy-link').hidden = true;
  $('#native-share').hidden = true;
  $('#send-share').hidden = true;
  $('#send-pick').hidden = false;
  setSendStatus('');
}

/** Show the code as character tiles (or loading skeletons when code is null). */
function renderCode(code) {
  const box = $('#code');
  box.replaceChildren();
  for (let i = 0; i < CODE_LEN; i++) {
    if (code) {
      const tile = el('span', 'code-box animate-pop', code[i]);
      tile.style.animationDelay = `${i * 40}ms`;
      tile.style.animationFillMode = 'backwards';
      box.append(tile);
    } else {
      box.append(el('span', 'code-box animate-pulse opacity-50'));
    }
  }
  box.setAttribute('aria-label', code ? `Code ${code.split('').join(' ')}` : 'Getting a code');
  $('#copy-code').onclick = code ? () => copyText(code, 'Code') : null;
}

function setSendStatus(text, kind = 'wait') {
  const s = $('#send-status');
  s.replaceChildren();
  s.hidden = !text;
  if (!text) return;
  s.className = 'mt-6 flex items-center justify-center gap-2.5 text-center text-sm ' +
    (kind === 'error' ? 'text-rose-400' : 'text-zinc-400');
  const dot = el('span', 'relative flex size-2.5 shrink-0');
  if (kind === 'wait') {
    dot.append(
      el('span', 'absolute inline-flex size-full animate-ping rounded-full bg-gold-400 opacity-75'),
      el('span', 'relative inline-flex size-2.5 rounded-full bg-gold-500'),
    );
  } else {
    dot.append(el('span', `relative inline-flex size-2.5 rounded-full ${kind === 'error' ? 'bg-rose-400' : 'bg-emerald-400'}`));
  }
  s.append(dot, el('span', null, text));
}

async function startSharing(attempt = 0) {
  setSendStatus('Getting a code…');
  await iceReady;
  if (!sharing) return; // stopped while waiting
  const code = makeCode();
  const peer = new Peer(PREFIX + code, peerOptions());
  sendPeer = peer;

  // Also listen on the relay, for receivers whose direct connection gets blocked.
  if (relayCtrl) relayCtrl.abort();
  relayCtrl = new AbortController();
  relayListen(code, relayCtrl);

  peer.on('open', () => {
    if (peer !== sendPeer) return;
    renderCode(code);
    showLink(code);
    setSendStatus('Waiting for the other device to connect…');
  });

  peer.on('connection', (conn) => { if (peer === sendPeer) sendTo(conn); });

  // Lost the signaling server (not the transfers). Reconnect so new receivers can still find us.
  peer.on('disconnected', () => {
    setTimeout(() => {
      if (peer === sendPeer && !peer.destroyed && peer.disconnected) peer.reconnect();
    }, 2000);
  });

  peer.on('error', (err) => {
    if (peer !== sendPeer) return;
    if (err.type === 'unavailable-id' && attempt < 5) { // code collision: pick another
      peer.destroy();
      startSharing(attempt + 1);
      return;
    }
    if (!peer.open && ['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
      // Can't reach the direct-connection server, but the relay still works.
      renderCode(code);
      showLink(code);
      setSendStatus('Waiting for the other device (relay mode)…');
      return;
    }
    setSendStatus(describeError(err), 'error');
  });
}

/* ---------- relay fallback: sender side ----------
 * Paths on the relay (all under RELAY/PREFIX+code):
 *   /req            receiver -> sender   {"rid": "..."}   (receiver asks for the files)
 *   /<rid>/manifest sender -> receiver   file list
 *   /<rid>/f<i>     sender -> receiver   file bytes
 *   /<rid>/ack      receiver -> sender   "ok"
 * Each POST waits on the relay until the matching GET arrives.
 */
let relayCtrl = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function relayListen(code, ctrl) {
  const base = `${RELAY}/${PREFIX}${code}`;
  while (!ctrl.signal.aborted) {
    try {
      const res = await fetch(`${base}/req`, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`relay ${res.status}`);
      const req = JSON.parse(await res.text());
      if (req && /^[a-z0-9]{8,32}$/.test(req.rid)) relaySendTo(`${base}/${req.rid}`, ctrl);
    } catch {
      if (ctrl.signal.aborted) return;
      await sleep(3000);
    }
  }
}

/** POST via XHR so we get upload progress. Resolves when the receiver has taken everything. */
function relayPost(url, body, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Relay error ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('Lost connection to the relay.'));
    xhr.onabort = () => reject(new Error('Cancelled.'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

async function relaySendTo(base, ctrl) {
  const n = ++deviceCount;
  const files = selected.slice();
  const total = files.reduce((a, f) => a + f.size, 0);
  const c = transferCard(n, total);
  c.title.textContent = `Device ${n} · via relay`;
  setPill(c.pill, 'Sending', 'gold');
  try {
    await relayPost(`${base}/manifest`, JSON.stringify({
      files: files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
    }), ctrl.signal);

    const t0 = performance.now();
    let before = 0;
    let lastUi = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      c.current.textContent = files.length > 1 ? `${f.name} (${i + 1} of ${files.length})` : f.name;
      await relayPost(`${base}/f${i}`, f, ctrl.signal, (loaded) => {
        const now = performance.now();
        if (now - lastUi < 150) return;
        lastUi = now;
        const sent = before + loaded;
        c.prog.set(total ? sent / total : 1);
        c.metaLeft.textContent = `${formatBytes(sent)} of ${formatBytes(total)}`;
        c.metaRight.textContent = rateText(sent, total, t0);
      });
      before += f.size;
    }
    c.prog.set(1);
    c.metaRight.textContent = 'Waiting for confirmation…';
    const ack = await fetch(`${base}/ack`, { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(60000)]) });
    await ack.text();
    c.delivered(files.length, total);
  } catch (e) {
    c.fail(ctrl.signal.aborted ? 'Stopped.' : (e.message || 'Transfer failed.'));
  }
}

function showLink(code) {
  const qr = $('#qr');
  qr.replaceChildren();
  const hosted = location.protocol === 'http:' || location.protocol === 'https:';
  $('#link-box').hidden = !hosted;
  $('#copy-link').hidden = !hosted;
  $('#native-share').hidden = !(hosted && navigator.share);
  if (!hosted) return;

  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('code', code);
  const link = url.toString();

  if (window.QRCode) {
    new QRCode(qr, { text: link, width: 224, height: 224, correctLevel: QRCode.CorrectLevel.M });
  }
  $('#copy-link').onclick = () => copyText(link, 'Link');
  $('#native-share').onclick = () => {
    navigator.share({ title: 'FileBeam', text: `Get my files with code ${code}`, url: link }).catch(() => {});
  };
}

/** Wait until the data channel has room, so we never pile up gigabytes in memory. */
function waitForBuffer(conn) {
  const dc = conn.dataChannel;
  const full = () => dc && (dc.bufferedAmount > MAX_BUFFERED || (conn.bufferSize || 0) > 0);
  if (!conn.open || !full()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      dc.removeEventListener('bufferedamountlow', done);
      clearTimeout(t);
      resolve();
    };
    dc.bufferedAmountLowThreshold = MAX_BUFFERED / 4;
    dc.addEventListener('bufferedamountlow', done);
    const t = setTimeout(done, 100);
  }).then(() => waitForBuffer(conn));
}

/** A card in the sender's list showing one receiving device. */
function transferCard(n, total) {
  const li = el('li', 'rounded-2xl border border-white/[0.07] bg-white/[0.025] p-4 animate-pop');
  const head = el('div', 'flex items-center gap-3');
  const avatar = el('div', 'grid size-10 shrink-0 place-items-center rounded-xl bg-gold-500/10 text-gold-300');
  avatar.append(icon('device', 'size-5', 1.6));
  const who = el('div', 'min-w-0 flex-1');
  const current = el('p', 'truncate text-xs text-zinc-400', 'Connecting…');
  const title = el('p', 'text-sm font-semibold', `Device ${n}`);
  who.append(title, current);
  const pill = el('span');
  setPill(pill, 'Connecting', 'amber');
  head.append(avatar, who, pill);
  const prog = makeProgress('mt-3');
  const meta = el('div', 'mt-2 flex justify-between gap-3 text-xs tabular-nums text-zinc-400');
  const metaLeft = el('span', null, `0 B of ${formatBytes(total)}`);
  const metaRight = el('span', 'text-right');
  meta.append(metaLeft, metaRight);
  li.append(head, prog.node, meta);
  $('#transfers').append(li);

  let finished = false;
  return {
    li, title, current, pill, prog, metaLeft, metaRight,
    get finished() { return finished; },
    fail(msg) {
      if (finished) return;
      finished = true;
      setPill(pill, 'Failed', 'rose');
      prog.state('error');
      current.textContent = msg;
      metaRight.textContent = '';
    },
    delivered(count, bytes) {
      if (finished) return;
      finished = true;
      prog.set(1);
      prog.state('ok');
      setPill(pill, 'Delivered', 'gold');
      setSendStatus('Delivered. Keep this page open to send to more devices.', 'ok');
      current.textContent = `${plural(count, 'file')} delivered`;
      metaLeft.textContent = formatBytes(bytes);
      metaRight.textContent = '';
    },
  };
}

function sendTo(conn) {
  const files = selected.slice();
  const total = files.reduce((a, f) => a + f.size, 0);

  // The card is created only once the direct connection opens. If it never
  // opens, the receiver retries through the relay, which makes its own card.
  let card = null;
  const fail = (msg) => { if (card) card.fail(msg); };

  conn.on('data', (data) => {
    if (typeof data !== 'string' || !card) return;
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'received') card.delivered(files.length, total);
    } catch { /* ignore */ }
  });
  conn.on('close', () => fail('Disconnected before the transfer finished.'));
  conn.on('error', (err) => fail(describeError(err)));

  conn.on('open', async () => {
    const n = ++deviceCount;
    card = transferCard(n, total);
    const { title, current, pill, prog, metaLeft, metaRight } = card;
    setPill(pill, 'Sending', 'gold');
    connectionType(conn).then((t) => {
      if (t) title.textContent = `Device ${n} · ${t === 'relay' ? 'via relay' : 'direct'}`;
    });
    try {
      conn.send(JSON.stringify({
        type: 'manifest',
        files: files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
      }));

      const t0 = performance.now();
      let sent = 0;
      let lastUi = 0;

      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        current.textContent = files.length > 1 ? `${f.name} (${i + 1} of ${files.length})` : f.name;
        conn.send(JSON.stringify({ type: 'file-start', index: i }));

        for (let off = 0; off < f.size; off += READ_SLICE) {
          const buf = await f.slice(off, off + READ_SLICE).arrayBuffer();
          for (let p = 0; p < buf.byteLength; p += CHUNK) {
            await waitForBuffer(conn);
            if (!conn.open) throw new Error('Disconnected before the transfer finished.');
            const piece = buf.slice(p, p + CHUNK);
            conn.send(piece);
            sent += piece.byteLength;

            const now = performance.now();
            if (now - lastUi > 150) {
              lastUi = now;
              prog.set(total ? sent / total : 1);
              metaLeft.textContent = `${formatBytes(sent)} of ${formatBytes(total)}`;
              metaRight.textContent = rateText(sent, total, t0);
            }
          }
        }
        conn.send(JSON.stringify({ type: 'file-end', index: i }));
      }

      conn.send(JSON.stringify({ type: 'done' }));
      if (!card.finished) {
        prog.set(1);
        metaLeft.textContent = `${formatBytes(total)} of ${formatBytes(total)}`;
        metaRight.textContent = 'Waiting for confirmation…';
      }
    } catch (e) {
      fail(e.message || 'Transfer failed.');
    }
  });
}

/* =================================================================
 * RECEIVE
 * ================================================================= */

let recvPeer = null;

/* ---------- OTP-style code input ---------- */

const otpBoxes = Array.from({ length: CODE_LEN }, (_, i) => {
  const inp = document.createElement('input');
  inp.className = 'otp-box';
  inp.type = 'text';
  inp.autocomplete = 'off';
  inp.spellcheck = false;
  inp.setAttribute('autocapitalize', 'characters');
  inp.setAttribute('inputmode', 'text');
  inp.setAttribute('aria-label', `Code character ${i + 1}`);
  $('#otp').append(inp);
  return inp;
});

function getOtp() { return otpBoxes.map((b) => b.value).join(''); }

function fillOtpFrom(start, chars) {
  let i = start;
  for (const ch of chars) {
    if (i >= CODE_LEN) break;
    otpBoxes[i++].value = ch;
  }
  otpBoxes[Math.min(i, CODE_LEN - 1)].focus();
}

function focusFirstEmpty() {
  const b = otpBoxes.find((x) => !x.value) || otpBoxes[CODE_LEN - 1];
  b.focus();
}

function maybeAutoConnect() {
  const code = getOtp();
  if (code.length === CODE_LEN && $('#recv-session').hidden) connect(code);
}

otpBoxes.forEach((inp, i) => {
  inp.addEventListener('focus', () => inp.select());
  inp.addEventListener('input', () => {
    const v = normalizeCode(inp.value);
    if (v.length <= 1) {
      inp.value = v;
      if (v && i < CODE_LEN - 1) otpBoxes[i + 1].focus();
    } else {
      inp.value = '';
      fillOtpFrom(i, v); // autofill / fast typing put several characters in one box
    }
    maybeAutoConnect();
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !inp.value && i > 0) {
      e.preventDefault();
      otpBoxes[i - 1].value = '';
      otpBoxes[i - 1].focus();
    } else if (e.key === 'ArrowLeft' && i > 0) {
      e.preventDefault(); otpBoxes[i - 1].focus();
    } else if (e.key === 'ArrowRight' && i < CODE_LEN - 1) {
      e.preventDefault(); otpBoxes[i + 1].focus();
    }
  });
  inp.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = normalizeCode((e.clipboardData || window.clipboardData).getData('text'));
    // A pasted link like ...?code=ABC123 also works.
    const m = /CODE([A-Z0-9]{6})/.exec(text);
    fillOtpFrom(m ? 0 : i, m ? m[1] : text);
    maybeAutoConnect();
  });
});

function shakeOtp() {
  const otp = $('#otp');
  otp.classList.remove('animate-shake');
  void otp.offsetWidth;
  otp.classList.add('animate-shake');
}

$('#recv-form').addEventListener('submit', (e) => {
  e.preventDefault();
  connect(getOtp());
});

/* ---------- session view ---------- */

function setRing(state, frac = 0) {
  const ring = $('#ring');
  $('#ring-spin').classList.toggle('animate-spin', state === 'connecting');
  ring.classList.remove('stroke-emerald-400', 'stroke-rose-400');
  if (state === 'error') ring.classList.add('stroke-rose-400');
  const f = state === 'connecting' ? 0.25 : state === 'progress' ? frac : 1;
  ring.style.strokeDashoffset = String(RING_CIRC * (1 - Math.max(0, Math.min(1, f))));

  const label = $('#ring-label');
  label.replaceChildren();
  if (state === 'progress') label.textContent = Math.floor(frac * 100) + '%';
  else if (state === 'done') label.append(icon('check', 'size-8 text-gold-200 animate-pop', 2.5));
  else if (state === 'error') label.append(icon('alert', 'size-8 text-rose-400 animate-pop', 2));
}

function setRecv(title, sub, kind) {
  const t = $('#recv-title');
  t.textContent = title;
  t.className = 'font-semibold ' + (kind === 'error' ? 'text-rose-400' : kind === 'ok' ? 'gold-text' : 'text-white');
  $('#recv-sub').textContent = sub || '';
}

function recvError(title, msg) {
  setRing('error');
  setRecv(title, msg, 'error');
  $('#recv-reset').textContent = 'Try again';
}

function showRecvForm() {
  connectSeq++; // invalidates any connection attempt still in progress
  if (recvPeer) { const p = recvPeer; recvPeer = null; p.destroy(); }
  if (recvRelayCtrl) { recvRelayCtrl.abort(); recvRelayCtrl = null; }
  $('#recv-session').hidden = true;
  $('#recv-form').hidden = false;
  focusFirstEmpty();
}

$('#recv-reset').addEventListener('click', () => {
  // After a successful transfer, start fresh with an empty code.
  if ($('#recv-reset').dataset.mode === 'more') otpBoxes.forEach((b) => { b.value = ''; });
  showRecvForm();
});

$('#save-all').addEventListener('click', async () => {
  for (const a of document.querySelectorAll('#incoming a[download]')) {
    a.click();
    await new Promise((r) => setTimeout(r, 400)); // browsers block rapid multi-downloads
  }
});

let connectSeq = 0;

async function connect(raw) {
  const code = normalizeCode(raw).slice(0, CODE_LEN);
  if (code.length !== CODE_LEN) {
    shakeOtp();
    focusFirstEmpty();
    return;
  }
  if (recvPeer) { const p = recvPeer; recvPeer = null; p.destroy(); }
  if (recvRelayCtrl) { recvRelayCtrl.abort(); recvRelayCtrl = null; }

  $('#recv-form').hidden = true;
  $('#recv-session').hidden = false;
  $('#incoming').replaceChildren();
  $('#save-all').hidden = true;
  $('#recv-reset').textContent = 'Cancel';
  delete $('#recv-reset').dataset.mode;
  setRing('connecting');
  setRecv('Connecting…', `Looking for code ${code}`);

  const seq = ++connectSeq;
  await iceReady;
  if (seq !== connectSeq || $('#recv-session').hidden) return; // cancelled or superseded

  // No direct-connection library (offline CDN etc.): go straight to the relay.
  if (!window.Peer) { relayReceive(code, seq); return; }

  const peer = new Peer(peerOptions());
  recvPeer = peer;
  let timer = null;
  let settled = false; // true once we've either fallen back or shown a final error

  const fallBack = () => {
    if (settled || seq !== connectSeq) return;
    settled = true;
    clearTimeout(timer);
    if (recvPeer === peer) recvPeer = null;
    peer.destroy();
    relayReceive(code, seq);
  };

  peer.on('open', () => {
    if (peer !== recvPeer) return;
    const conn = peer.connect(PREFIX + code, { serialization: 'raw', reliable: true });
    timer = setTimeout(() => { if (!conn.open) fallBack(); }, CONNECT_TIMEOUT);
    receiveFrom(conn, peer, code, () => { settled = true; clearTimeout(timer); }, fallBack);
  });

  peer.on('error', (err) => {
    if (peer !== recvPeer || settled) return;
    if (err.type === 'peer-unavailable') {
      settled = true;
      clearTimeout(timer);
      recvError('Code not found', `Nobody is sharing with ${code}. Check the code and make sure the sending page is still open.`);
    } else {
      fallBack(); // signaling server unreachable or WebRTC failed: try the relay
    }
  });
}

/* ---------- relay fallback: receiver side ---------- */

let recvRelayCtrl = null;

function showReceiveDone(count, total) {
  setRing('done');
  setRecv('All files received', `${plural(count, 'file')} · ${formatBytes(total)}. Tap Save to keep them.`, 'ok');
  $('#save-all').hidden = count === 0;
  $('#recv-reset').textContent = 'Receive more';
  $('#recv-reset').dataset.mode = 'more';
}

async function relayReceive(code, seq) {
  const base = `${RELAY}/${PREFIX}${code}`;
  const rid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');
  const ctrl = new AbortController();
  recvRelayCtrl = ctrl;
  const stale = () => seq !== connectSeq || ctrl.signal.aborted;

  setRing('connecting');
  setRecv('Switching to relay…', 'A direct connection was blocked by the network, so FileBeam is using a relay server instead.');

  let busyCounted = false;
  try {
    // Handshake: ask the sender for the files and wait for the file list.
    const handshake = AbortSignal.any([ctrl.signal, AbortSignal.timeout(RELAY_HANDSHAKE_TIMEOUT)]);
    const ask = fetch(`${base}/req`, { method: 'POST', body: JSON.stringify({ rid }), signal: handshake })
      .then((r) => r.text());
    const res = await fetch(`${base}/${rid}/manifest`, { signal: handshake, cache: 'no-store' });
    const info = JSON.parse(await res.text());
    await ask.catch(() => {});
    if (stale()) return;

    const manifest = (Array.isArray(info.files) ? info.files : []).map((f) => ({
      name: String(f.name || 'file'),
      size: Number(f.size) || 0,
      type: String(f.type || ''),
    }));
    const total = manifest.reduce((a, f) => a + f.size, 0);
    const rows = manifest.map(fileRow);
    busyCounted = true;
    setBusy(1);
    setRing('progress', 0);
    setRecv(`Receiving ${plural(manifest.length, 'file')} via relay`, `0 B of ${formatBytes(total)}`);

    const t0 = performance.now();
    let got = 0;
    let lastUi = 0;
    for (let i = 0; i < manifest.length; i++) {
      // Give up if the sender never starts this file (page closed); no limit once data flows.
      const fileCtrl = new AbortController();
      ctrl.signal.addEventListener('abort', () => fileCtrl.abort(), { once: true });
      const startTimer = setTimeout(() => fileCtrl.abort(new DOMException('No data from sender', 'TimeoutError')), 60000);
      const fileRes = await fetch(`${base}/${rid}/f${i}`, { signal: fileCtrl.signal, cache: 'no-store' })
        .finally(() => clearTimeout(startTimer));
      if (!fileRes.ok || !fileRes.body) throw new Error(`Relay error ${fileRes.status}`);
      const reader = fileRes.body.getReader();
      const chunks = [];
      let fileGot = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        fileGot += value.byteLength;
        got += value.byteLength;
        const now = performance.now();
        if (now - lastUi > 150) {
          lastUi = now;
          rows[i].progress(fileGot);
          setRing('progress', total ? got / total : 1);
          const rate = rateText(got, total, t0);
          setRecv(`Receiving ${plural(manifest.length, 'file')} via relay`,
            `${formatBytes(got)} of ${formatBytes(total)}${rate ? ' · ' + rate : ''}`);
        }
      }
      if (fileGot !== manifest[i].size) throw new Error('The file arrived incomplete.');
      rows[i].ready(new Blob(chunks, { type: manifest[i].type || 'application/octet-stream' }));
    }

    fetch(`${base}/${rid}/ack`, { method: 'POST', body: 'ok' }).catch(() => {});
    if (!stale()) showReceiveDone(manifest.length, total);
  } catch (e) {
    if (stale()) return;
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    recvError(timedOut ? 'Could not connect' : 'Transfer interrupted', timedOut
      ? 'Neither a direct connection nor the relay reached the sender. Make sure the sending page is still open and both devices are online.'
      : (e.message || 'The transfer stopped before it finished.'));
  } finally {
    if (busyCounted) setBusy(-1);
    if (recvRelayCtrl === ctrl) recvRelayCtrl = null;
  }
}

function fileRow(f) {
  const li = el('li', 'row-card animate-pop');
  const badge = fileBadge(f.name);
  const info = el('div', 'min-w-0 flex-1');
  const top = el('div', 'flex items-baseline justify-between gap-3');
  top.append(
    el('p', 'truncate text-sm font-medium', f.name),
    el('span', 'shrink-0 text-xs tabular-nums text-zinc-400', formatBytes(f.size)),
  );
  const prog = makeProgress();
  info.append(top, prog.node);

  const save = el('a', 'btn-secondary shrink-0 px-3 py-1.5');
  save.append(icon('download', 'size-4'), el('span', null, 'Save'));
  save.hidden = true;

  li.append(badge, info, save);
  $('#incoming').append(li);

  return {
    progress(bytes) { prog.set(f.size ? bytes / f.size : 1); },
    ready(blob) {
      prog.set(1);
      prog.state('ok');
      const url = URL.createObjectURL(blob);
      save.href = url;
      save.download = f.name;
      save.hidden = false;
      // Installed on iPhone/iPad, downloads are clumsy; the share sheet offers
      // "Save to Photos" / "Save to Files" instead.
      if (IS_IOS && IS_STANDALONE) {
        const file = new File([blob], f.name, { type: blob.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          save.addEventListener('click', (e) => {
            e.preventDefault();
            navigator.share({ files: [file] }).catch(() => {});
          });
        }
      }
      if (/^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/.test(f.type) && blob.size <= PREVIEW_MAX) {
        const img = el('img', 'size-full object-cover');
        img.src = url;
        img.alt = '';
        badge.replaceChildren(img);
      }
    },
  };
}

function receiveFrom(conn, peer, code, onOpen, onFailBeforeOpen) {
  let opened = false;
  let manifest = [];
  let rows = [];
  let cur = null;
  let total = 0;
  let got = 0;
  let t0 = 0;
  let lastUi = 0;
  let complete = false;
  let counted = false;

  const endBusy = () => { if (counted) { counted = false; setBusy(-1); } };

  conn.on('open', () => {
    opened = true;
    onOpen();
    counted = true;
    setBusy(1);
    setRecv('Connected', 'Waiting for the files…');
    connectionType(conn).then((t) => {
      if (t && !manifest.length) setRecv(t === 'relay' ? 'Connected via relay' : 'Connected directly', 'Waiting for the files…');
    });
  });

  conn.on('data', (data) => {
    if (typeof data === 'string') {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }

      if (msg.type === 'manifest' && Array.isArray(msg.files)) {
        manifest = msg.files.map((f) => ({
          name: String(f.name || 'file'),
          size: Number(f.size) || 0,
          type: String(f.type || ''),
        }));
        total = manifest.reduce((a, f) => a + f.size, 0);
        rows = manifest.map(fileRow);
        t0 = performance.now();
        setRing('progress', 0);
        setRecv(`Receiving ${plural(manifest.length, 'file')}`, `0 B of ${formatBytes(total)}`);
      } else if (msg.type === 'file-start' && manifest[msg.index]) {
        cur = { index: msg.index, chunks: [], got: 0 };
      } else if (msg.type === 'file-end' && cur) {
        const f = manifest[cur.index];
        rows[cur.index].ready(new Blob(cur.chunks, { type: f.type || 'application/octet-stream' }));
        cur = null;
      } else if (msg.type === 'done') {
        complete = true;
        conn.send(JSON.stringify({ type: 'received' }));
        showReceiveDone(manifest.length, total);
        endBusy();
      }
      return;
    }

    // Binary chunk of the current file.
    if (!cur) return;
    const size = data.byteLength ?? data.size ?? 0;
    cur.chunks.push(data);
    cur.got += size;
    got += size;

    const now = performance.now();
    if (now - lastUi > 150) {
      lastUi = now;
      rows[cur.index].progress(cur.got);
      setRing('progress', total ? got / total : 1);
      const rate = rateText(got, total, t0);
      setRecv(`Receiving ${plural(manifest.length, 'file')}`,
        `${formatBytes(got)} of ${formatBytes(total)}${rate ? ' · ' + rate : ''}`);
    }
  });

  conn.on('close', () => {
    endBusy();
    if (!opened) { onFailBeforeOpen(); return; }
    if (!complete && peer === recvPeer) {
      recvError('Transfer interrupted', 'The sender disconnected before the transfer finished.');
    }
  });

  conn.on('error', (err) => {
    endBusy();
    if (!opened) { onFailBeforeOpen(); return; }
    if (peer === recvPeer) recvError('Something went wrong', describeError(err));
  });
}

/* =================================================================
 * PWA: service worker, install button, files shared from other apps
 * ================================================================= */

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

let installPrompt = null;
const installBtn = $('#install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  installBtn.hidden = false;
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  installBtn.hidden = true;
  toast('FileBeam installed');
});

if (IS_IOS && !IS_STANDALONE) installBtn.hidden = false; // iOS has no install prompt; show steps instead

installBtn.addEventListener('click', async () => {
  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    installBtn.hidden = true;
  } else {
    $('#ios-install').showModal();
  }
});
$('#ios-install-close').addEventListener('click', () => $('#ios-install').close());
$('#ios-install').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

/** Pick up files that another app shared to FileBeam (parked by the service worker). */
async function loadSharedFiles() {
  try {
    if (!('caches' in window) || !(await caches.has('filebeam-share'))) return;
    const cache = await caches.open('filebeam-share');
    const keys = await cache.keys();
    keys.sort((a, b) => Number(a.url.split('/').pop()) - Number(b.url.split('/').pop()));
    const files = [];
    for (const key of keys) {
      const res = await cache.match(key);
      if (!res) continue;
      const blob = await res.blob();
      const name = decodeURIComponent(res.headers.get('x-filename') || 'shared-file');
      files.push(new File([blob], name, { type: blob.type }));
    }
    await caches.delete('filebeam-share');
    if (files.length) {
      showTab('send');
      addFiles(files);
      toast(`${plural(files.length, 'file')} ready to share`);
    }
  } catch { /* nothing shared */ }
}

/* ---------- startup: ?code=, ?tab=, ?shared= ---------- */

(function init() {
  renderSelected();
  const params = new URLSearchParams(location.search);
  const code = normalizeCode(params.get('code')).slice(0, CODE_LEN);
  const tab = params.get('tab');
  if (location.search) history.replaceState(null, '', location.pathname);

  if (code) {
    showTab('receive');
    fillOtpFrom(0, code);
    connect(code);
  } else if (tab === 'receive' || tab === 'send') {
    showTab(tab);
  }
  if (params.has('shared')) loadSharedFiles();
})();
