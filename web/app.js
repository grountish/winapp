"use strict";

const deckA = document.getElementById("audio");
const deckB = deckA.cloneNode();      // second deck so automix can overlap tracks
deckB.removeAttribute("id");          // clone must not duplicate #audio
document.body.appendChild(deckB);
let audio = deckA;                    // active deck
const $ = (id) => document.getElementById(id);
const marquee = $("marquee");
const timeNow = $("time-now");
const seek = $("seek");
const playlistEl = $("playlist");
const statusEl = $("status");
const stateLed = $("state-led");
const viz = $("viz");

let tracks = [];        // full playlist from manifest
let base = "";          // absolute prefix when audio lives on another origin
let order = [];         // play order (indices into tracks), shuffled or not
let pos = -1;           // position within order
let shuffle = false;
let repeat = false;
let seeking = false;
let durations = {};     // path -> seconds, learned as tracks load
let userVol = 1;        // slider volume; deck volumes are scaled by fades
let mix = localStorage.getItem("mix") === "1";
let fading = null;      // {id, from} while a crossfade is running
const MIX_SECS = 6;
let wantPlay = false;   // the user wants music, even if the signal says otherwise
let blocked = false;    // the browser refused play() until the next tap
let loadSeq = 0;        // bumped on every track change; outdates async work
let opening = false;    // a stored copy is being opened, the old source still plays
let resumeAt = 0;       // position to jump to once the new source has metadata
let lastT = 0;          // last known position, to notice a looped track wrapping
let settled = false;    // playback has reached the position it was last sent to
const deckPath = new Map();   // deck -> path of the track loaded in it
let collapsed = new Set();   // album names folded shut in the playlist tree
try { collapsed = new Set(JSON.parse(localStorage.getItem("collapsed")) || []); } catch (_) {}
// iOS ignores programmatic volume changes — there it falls back to a hard cut
const canFade = (() => { const a = document.createElement("audio"); a.volume = 0.5; return a.volume === 0.5; })();

// ---------- audio session (background playback) ----------
// Nothing here may route a deck into an AudioContext. iOS suspends WebAudio the
// instant the screen blanks, and audioSession.type = "playback" does not reliably
// hold it open — the deck keeps advancing with no sound. Plain media elements
// keep playing while locked, so the elements own their own output and crossfades
// exist only where element volume is writable. Screen-off music beats a crossfade.
//
// The session claim still earns its keep on iOS 16.4+: it marks this as a playback
// app so the ringer switch stops muting it. Re-assert it after an interruption.

const hasAudioSession = "audioSession" in navigator;

function claimPlaybackSession() {
  if (!hasAudioSession) return;
  try { navigator.audioSession.type = "playback"; } catch (_) {}
}
claimPlaybackSession();

// ---------- decks ----------

// element volume is the only volume knob; a no-op where it is read-only
function setVol(el, v) { el.volume = v; }

// ~50ms of silent wav — used to bless the idle deck inside a tap
const SILENCE = "data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
let blessed = false;          // idle deck has had a user-gesture play()

// mobile browsers only allow play() on elements a user has touched. Only the
// crossfade ever needs the second deck, so where there is no crossfade the
// player stays on one element — which is also what lets it start the next track
// while the phone is locked.
function unlockAudio() {
  if (!canFade || blessed || fading) return;   // during a fade the idle deck is the outgoing one
  blessed = true;
  const idle = audio === deckA ? deckB : deckA;
  idle.muted = true;
  idle.src = SILENCE;
  idle.play().then(() => {
    idle.pause(); idle.removeAttribute("src"); idle.load(); idle.muted = false;
  }).catch(() => {
    blessed = false;          // gesture didn't count (e.g. synthetic) — retry on next tap
    idle.removeAttribute("src"); idle.load(); idle.muted = false;
  });
}
document.addEventListener("pointerdown", unlockAudio, { capture: true });
document.addEventListener("keydown", unlockAudio, { capture: true });

// ---------- playlist ----------

const QUOTA_BYTES = 10 * 1024 ** 3;   // R2 free tier: 10 GB storage

// bucket usage meter in the playlist footer; hidden when the worker
// doesn't report usedBytes (old worker or committed playlist fallback)
function setStorageUI(usedBytes) {
  const el = $("storage");
  if (typeof usedBytes !== "number") { el.hidden = true; return; }
  const pct = Math.min(100, (usedBytes / QUOTA_BYTES) * 100);
  const gb = usedBytes / 1024 ** 3;
  el.hidden = false;
  el.querySelector(".used").textContent =
    (gb >= 1 ? gb.toFixed(1) : (usedBytes / 1024 ** 2).toFixed(0) + "M") + "/10G";
  el.querySelector(".fill").style.width = pct.toFixed(1) + "%";
  el.classList.toggle("warn", pct >= 90);
  el.title = "bucket storage: " + gb.toFixed(2) + " GB of 10 GB (" + pct.toFixed(1) + "%)";
}

// dynamic endpoint first (lists the bucket live), committed manifest as fallback
async function fetchPlaylist() {
  const sources = [window.PLAYLIST_URL, "playlist.json"].filter(Boolean);
  for (const url of sources) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);   // a dying signal can hang forever
    try {
      const res = await fetch(url, { cache: "no-cache", signal: ctl.signal });
      if (!res.ok) throw new Error(res.status);
      return { data: await res.json(), live: url === sources[0] };
    } catch (_) {} finally { clearTimeout(timer); }
  }
  throw new Error("no playlist source reachable");
}

function applyPlaylist(data) {
  tracks = Array.isArray(data) ? data : data.tracks || [];
  base = Array.isArray(data) ? "" : data.base || "";
  if (base && !base.endsWith("/")) base += "/";
  setStorageUI(Array.isArray(data) ? null : data.usedBytes);
  pruneStaged();
}

// The last live list is kept on the phone and shown at once; the network only
// refreshes it. Without signal the app still opens and plays what it has stored.
async function loadPlaylist() {
  statusEl.textContent = "loading...";
  try { durations = JSON.parse(localStorage.getItem("durations")) || {}; } catch (_) { durations = {}; }
  await offline.ready;
  let kept = null;
  try { kept = localStorage.getItem("playlist"); } catch (_) {}
  if (!tracks.length && kept) {
    try { adoptPlaylist(JSON.parse(kept)); } catch (_) { kept = null; }
  }
  try {
    const { data, live } = await fetchPlaylist();
    if (live || !tracks.length) {
      const text = JSON.stringify(data);
      if (editing && tracks.length) { showCount(); return; }   // don't redraw under an edit
      if (text !== kept || !tracks.length) adoptPlaylist(data);
      if (live) keepPlaylist(text);
    }
    showCount();
  } catch (err) {
    if (tracks.length) { statusEl.textContent = "offline"; return; }
    statusEl.textContent = "load failed";
    playlistEl.innerHTML =
      '<div class="empty">no playlist.json found<br><br>' +
      "run scripts/playlist-from-bucket.sh<br>then commit + push</div>";
  }
}

function showCount() { statusEl.textContent = tracks.length + " tracks"; }

function keepPlaylist(text) {
  try { localStorage.setItem("playlist", text); } catch (_) {}
  offline.prune(new Set(tracks.map((t) => t.path)));
}

// swaps in a new list without cutting off what's playing; remap follows a
// renamed track to its new path
function adoptPlaylist(data, remap = (p) => p) {
  const curPath = currentIndex() >= 0 ? tracks[currentIndex()].path : null;
  applyPlaylist(data);
  rebuildOrder();
  pos = -1;
  if (curPath) {
    const newPath = remap(curPath);
    const i = newPath ? tracks.findIndex((t) => t.path === newPath) : -1;
    if (i === -1) {
      stop();                                   // the playing track was deleted
    } else {
      if (shuffle) { const p = order.indexOf(i); [order[0], order[p]] = [order[p], order[0]]; }
      pos = order.indexOf(i);
      if (newPath !== curPath) {                // renamed: old URL is gone
        const at = audio.currentTime;
        endFade();
        startTrack(tracks[i], at);
      }
      saveLast();
    }
  }
  render();
  if (!curPath) restoreLast();
}

function rebuildOrder() {
  order = tracks.map((_, i) => i);
  if (shuffle) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
}

function label(t) {
  return (t.artist ? t.artist + " - " : "") + t.title;
}

// rename (pencil) and delete (cross / undo arrow, drawn by CSS) buttons; CSS
// shows them only in edit mode. U+FE0E keeps iOS from drawing emoji glyphs.
const ACTS = '<span class="acts"><button class="act ren" title="rename">\u270E\uFE0E</button>' +
             '<button class="act del" title="delete"></button></span>';

function render() {
  const q = $("filter").value.trim().toLowerCase();
  playlistEl.innerHTML = "";
  playlistEl.classList.toggle("editing", editing);
  const frag = document.createDocumentFragment();
  let group = null;      // container for the current album run
  let groupKey = null;   // album of that run ("" = loose tracks)

  tracks.forEach((t, i) => {
    if (q && !(label(t) + " " + (t.album || "")).toLowerCase().includes(q)) return;

    const alb = t.album || "";
    if (alb !== groupKey || (!alb && group)) {
      groupKey = alb;
      group = null;
      if (alb) {
        group = document.createElement("div");
        // a filter search always shows its matches expanded
        group.className = "group" + (!q && collapsed.has(alb) ? " closed" : "");
        const hdr = document.createElement("div");
        const albDel = staged.delAlbums.has(alb);
        const albRen = staged.renAlbums.get(alb);
        hdr.className = "row hdr" + (albDel ? " st-del" : albRen ? " st-ren" : "");
        hdr.dataset.album = alb;
        hdr.innerHTML = '<span class="twist"></span><span class="name"></span><span class="cnt"></span>' + ACTS;
        hdr.querySelector(".name").textContent = albRen || alb;
        if (albRen) hdr.title = "was: " + alb;
        group.appendChild(hdr);
        frag.appendChild(group);
      }
    }

    const del = staged.delTracks.has(t.path) || (alb && staged.delAlbums.has(alb));
    const ren = staged.renTracks.get(t.path);
    const row = document.createElement("div");
    row.className = "row" + (i === currentIndex() ? " current" : "") +
      (offline.has(t.path) ? " saved" : "") +
      (del ? " st-del" : ren ? " st-ren" : "");
    row.dataset.index = i;
    row.innerHTML = '<span class="name"></span><span class="dur"></span>' + ACTS;
    row.querySelector(".name").textContent = (i + 1) + ". " + (ren || label(t));
    if (ren) row.title = "was: " + label(t);
    row.querySelector(".dur").textContent = durations[t.path] ? fmt(durations[t.path]) : "";
    (group || frag).appendChild(row);
  });

  for (const g of frag.querySelectorAll(".group")) {
    g.querySelector(".cnt").textContent = g.querySelectorAll(".row:not(.hdr)").length + " trk";
  }
  playlistEl.appendChild(frag);
  markCurrent();
  if (!playlistEl.children.length && tracks.length) {
    playlistEl.innerHTML = '<div class="empty">no match</div>';
  }
}

function setCollapsed(alb, closed) {
  if (closed) collapsed.add(alb); else collapsed.delete(alb);
  try { localStorage.setItem("collapsed", JSON.stringify([...collapsed])); } catch (_) {}
  // same album can appear as several runs — fold every one of them
  for (const hdr of playlistEl.querySelectorAll(".row.hdr")) {
    if (hdr.dataset.album === alb) hdr.parentElement.classList.toggle("closed", closed);
  }
}

function currentIndex() {
  return pos >= 0 ? order[pos] : -1;
}

// ---------- playback ----------

function trackURL(t) {
  return base + t.path.split("/").map(encodeURIComponent).join("/");
}

// Points the active deck at a track and plays it if the user wants music. A copy
// on the phone wins over streaming. When its URL is ready this all happens in one
// go, which is what lets a locked iPhone change tracks.
function startTrack(t, at = 0) {
  const seq = ++loadSeq;
  const el = audio;
  const go = (url) => {
    if (seq !== loadSeq) return;
    opening = false;
    deckPath.set(el, t.path);
    resumeAt = lastT = at;
    settled = false;
    resetWatch();
    if (!url.startsWith("blob:")) offline.yieldLink();
    // iOS closes the audio session when a track ends by itself with the screen
    // locked, and then nothing can start the next one. A looping track never
    // ends: it jumps back to 0:00, and trackWrapped() takes that as the end.
    el.loop = !canFade;
    el.src = url;
    updatePositionState();
    if (wantPlay) tryPlay();
  };
  setNowPlayingUI(t);
  const url = offline.urlFor(t.path);
  if (url || !offline.has(t.path)) return go(url || trackURL(t));
  opening = true;
  Promise.race([offline.open(t.path), new Promise((ok) => setTimeout(ok, 2500))])
    .then((stored) => go(stored || trackURL(t)));
}

function tryPlay() {
  audio.play().then(() => { blocked = false; }, (err) => {
    if (err.name === "NotAllowedError") { blocked = true; statusEl.textContent = "tap play"; }
  });
}

// every deliberate jump goes through here, so it can't be mistaken for a track end
function seekTo(t) {
  if (isFinite(audio.duration)) t = Math.max(0, Math.min(t, audio.duration - 0.5));
  lastT = t;
  settled = false;
  if (audio.readyState === 0) resumeAt = t; else audio.currentTime = t;
  resetWatch();
  updatePositionState();
}

function setNowPlayingUI(t) {
  marquee.textContent = label(t) + (t.album ? "  [" + t.album + "]  " : "  ");
  marqueeCheck();
  $("fmt-kbps").textContent = (t.path.split(".").pop() || "---").toUpperCase().slice(0, 4);
  $("fmt-khz").textContent = "44";
  seek.disabled = false;
  updateMediaSession(t);
  markCurrent();
}

function playAt(orderPos) {
  endFade();
  if (orderPos >= order.length && repeat && order.length) orderPos = 0;
  if (orderPos < 0 || orderPos >= order.length) return stop();
  pos = orderPos;
  wantPlay = true;
  startTrack(tracks[order[pos]]);
  saveLast();
}

function playTrack(index) {
  const p = order.indexOf(index);
  if (p !== -1) playAt(p);
}

function play() {
  if (pos === -1) {
    if (order.length) playAt(0);
    return;
  }
  wantPlay = true;
  if (audio.error) startTrack(tracks[order[pos]], lastT);   // a failed source can't resume
  else if (!opening) tryPlay();
}

function pause() {
  endFade();
  wantPlay = false;
  audio.pause();
  setPlaybackState("paused");   // no pause event if the signal had already stopped it
}

function stop() {
  endFade();
  wantPlay = false;
  loadSeq++;
  opening = false;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  deckPath.delete(audio);
  pos = -1;
  marquee.textContent = "*** winapp — drop the needle ***";
  marqueeCheck();
  timeNow.textContent = " 0:00";
  seek.value = 0;
  seek.disabled = true;
  markCurrent();
  setChannels(false);
}

function next() {
  let p = pos + 1;
  const t = tracks[order[p < order.length ? p : 0]];
  // without signal, go straight to something that can actually play
  if (t && !offline.has(t.path) && offline.linkDown()) {
    const stored = nextOnPhone();
    if (stored !== -1) p = stored;
  }
  playAt(p);
}

function prev() {
  if (audio.currentTime > 3 || pos <= 0) seekTo(0);
  else playAt(pos - 1);
}

// ---------- weak signal ----------

const AHEAD = 3;                 // tracks to have on the phone before they are needed
const STALL_MS = 8000;           // silence before we step in; iOS suspends quiet pages
const SLOW_MS = 25000;           // longest wait on a slow but working connection
const GIVE_UP_MS = 10 * 60000;   // don't burst into sound long after the drive
let watch = {};
let badInARow = 0;               // unplayable files in a row
let recovering = false;

function resetWatch() {
  // since: when music last moved or data last arrived; calm: when it last (re)started
  watch = { t: -1, buffered: 0, since: Date.now(), silent: Date.now(), calm: Date.now(), next: 0 };
}
resetWatch();

// playlist positions coming up, soonest first
function positionsAhead(n) {
  const out = [];
  for (let i = 1; i < order.length && out.length < n; i++) {
    if (pos + i >= order.length && !repeat) break;
    out.push((pos + i) % order.length);
  }
  return out;
}

function nextOnPhone() {
  const p = positionsAhead(order.length).find((q) => offline.has(tracks[order[q]].path));
  return p === undefined ? -1 : p;
}

const fromPhone = () => audio.src.startsWith("blob:");

// seconds loaded past the playhead; Infinity once the rest of the track is in
function secondsAhead() {
  const b = audio.buffered, now = audio.currentTime;
  for (let i = 0; i < b.length; i++) {
    if (b.start(i) <= now + 0.5 && b.end(i) >= now) {
      return b.end(i) >= audio.duration - 1 ? Infinity : b.end(i) - now;
    }
  }
  return 0;
}

offline.start({
  // nothing is downloaded until the user has played something
  upcoming: () => (started && pos !== -1
    ? positionsAhead(AHEAD).map((p) => tracks[order[p]]).map((t) => ({ path: t.path, url: trackURL(t) }))
    : []),
  // the playing track goes first: share the connection only when it has a cushion
  linkFree: () => !wantPlay || fromPhone() || secondsAhead() >= 30 ||
    (audio.readyState === 4 && Date.now() - watch.calm > 15000),
  onChange(path) {
    const i = tracks.findIndex((t) => t.path === path);
    const row = playlistEl.querySelector('.row[data-index="' + i + '"]');
    if (row) row.classList.toggle("saved", offline.has(path));
  },
});
let started = false;

// Runs every 2 s: keeps the upcoming tracks coming and checks that music which
// should be playing really moves. Browsers report a lost signal unreliably (or
// not at all when a connection just hangs), so this measures instead.
function tick() {
  const near = new Set(deckPath.values());
  if (pos !== -1) {
    near.add(tracks[order[pos]].path);
    if (pos > 0) near.add(tracks[order[pos - 1]].path);
    for (const p of positionsAhead(AHEAD)) near.add(tracks[order[p]].path);
  }
  offline.keepOnly(near);
  offline.pump();

  if (!wantPlay || blocked || opening || pos === -1) { resetWatch(); return; }
  const now = Date.now();
  const t = audio.currentTime;
  if (!audio.paused && !audio.error && audio.readyState > 2 && t !== watch.t) {
    watch.t = t;
    watch.since = watch.silent = now;
    watch.failedOnce = false;
    return;
  }
  updatePositionState();           // pin the car's clock, it counts on by itself otherwise
  const b = audio.buffered;
  const loaded = b.length ? b.end(b.length - 1) : 0;
  if (loaded > watch.buffered) { watch.buffered = loaded; watch.since = now; }
  if (now - watch.silent > GIVE_UP_MS) { pause(); statusEl.textContent = "no signal"; return; }
  if (now - watch.since > STALL_MS && now > watch.next) recover();
}
setInterval(tick, 2000);

// The music stopped although the user wants it. Find out why, then retry, skip,
// or carry on with a track that is already on the phone.
async function recover() {
  if (recovering || pos === -1) return;
  if (fromPhone() && !audio.error) return tryPlay();
  recovering = true;
  const seq = loadSeq;
  const failed = !!audio.error;
  const t = tracks[order[pos]];
  const state = offline.linkDown() && nextOnPhone() !== -1 ? "down" : await offline.probe(trackURL(t));
  recovering = false;
  if (seq !== loadSeq || !wantPlay) return;
  watch.next = Date.now() + 4000;

  if (state === "down") {
    const p = nextOnPhone();
    if (p !== -1) playAt(p);
    statusEl.textContent = p === -1 ? "no signal" : "no signal: saved";
  } else if (state === "gone" || (failed && watch.failedOnce)) {
    skipBad();
  } else if (failed || Date.now() - watch.since > SLOW_MS) {
    startTrack(t, lastT);          // a fresh connection, from where it stopped
    watch.failedOnce = failed;
  } else {
    statusEl.textContent = "buffering";
  }
}

function skipBad() {
  if (++badInARow >= 5) { stop(); statusEl.textContent = "can't play"; return; }
  next();
  statusEl.textContent = "unplayable, skipping";
}

window.addEventListener("online", () => { offline.retryNow(); watch.next = 0; tick(); });

// ---------- automix ----------

function nextOrderPos() {
  const p = pos + 1;
  if (p < order.length) return p;
  return repeat && order.length ? 0 : -1;
}

function maybeMix() {
  if (!mix || !canFade || fading || seeking || audio.paused) return;
  const dur = audio.duration;
  if (!isFinite(dur) || !dur) return;
  const fade = Math.min(MIX_SECS, dur / 3);
  const left = dur - audio.currentTime;
  if (left > fade || left <= 0) return;
  const p = nextOrderPos();
  // fading into a track that can't load would fade into silence
  if (p === -1 || (offline.linkDown() && !offline.has(tracks[order[p]].path))) return;
  beginFade(p, left);
}

function beginFade(orderPos, secs) {
  const from = audio;
  const to = from === deckA ? deckB : deckA;
  pos = orderPos;
  const t = tracks[order[pos]];
  to.src = offline.urlFor(t.path) || trackURL(t);
  deckPath.set(to, t.path);
  loadSeq++;
  resumeAt = lastT = 0;
  settled = false;
  setVol(to, 0);
  audio = to;
  resetWatch();
  setNowPlayingUI(t);
  tryPlay();
  const t0 = performance.now();
  const id = setInterval(() => {
    const x = Math.min(1, (performance.now() - t0) / (secs * 1000));
    from.volume = Math.cos((x * Math.PI) / 2) * userVol;        // equal-power
    to.volume = Math.cos(((1 - x) * Math.PI) / 2) * userVol;
    if (x === 1) endFade();
  }, 50);
  fading = { id, from };
  saveLast();
}

// finishes or cancels a crossfade: outgoing deck is silenced and unloaded
function endFade() {
  if (!fading) return;
  clearInterval(fading.id);
  const from = fading.from;
  fading = null;
  from.pause();
  from.removeAttribute("src");
  from.load();
  deckPath.delete(from);
  setVol(from, userVol);      // silent while unloaded; primed for its next turn
  setVol(audio, userVol);
}

function markCurrent() {
  const cur = currentIndex();
  for (const row of playlistEl.querySelectorAll(".row:not(.hdr)")) {
    row.classList.toggle("current", Number(row.dataset.index) === cur);
  }
  // a folded album still signals that the current track lives inside it
  for (const hdr of playlistEl.querySelectorAll(".row.hdr")) {
    hdr.classList.toggle("current-in", !!hdr.parentElement.querySelector(".row.current"));
  }
}

// ---------- persistence ----------

function saveLast() {
  const i = currentIndex();
  if (i < 0) return;
  localStorage.setItem("last", JSON.stringify({ path: tracks[i].path, t: (resumeAt || audio.currentTime) | 0 }));
}

function restoreLast() {
  try {
    const last = JSON.parse(localStorage.getItem("last"));
    if (!last) return;
    const i = tracks.findIndex((t) => t.path === last.path);
    if (i === -1) return;
    pos = order.indexOf(i);
    startTrack(tracks[i], last.t || 0);
  } catch (_) {}
}

// ---------- lcd time + duration learning ----------

function fmt(s) {
  if (!isFinite(s) || s < 0) return "0:00";
  s = Math.round(s);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function lcdTime(s) {
  const str = fmt(s);
  return str.length < 5 ? " " + str : str;
}

function wireDeck(el) {
  el.addEventListener("loadedmetadata", () => {
    if (el !== audio) return;
    if (resumeAt) {
      el.currentTime = isFinite(el.duration) ? Math.min(resumeAt, Math.max(0, el.duration - 1)) : resumeAt;
      resumeAt = 0;
    }
    const i = currentIndex();
    if (i < 0 || !isFinite(el.duration)) return;
    const path = tracks[i].path;
    updatePositionState();    // lock-screen scrubber needs a duration to draw
    if (!durations[path]) {
      durations[path] = el.duration;
      try { localStorage.setItem("durations", JSON.stringify(durations)); } catch (_) {}
      const row = playlistEl.querySelector('.row[data-index="' + i + '"] .dur');
      if (row) row.textContent = fmt(el.duration);
    }
  });

  el.addEventListener("seeking", () => { if (el === audio && trackWrapped()) next(); });

  el.addEventListener("timeupdate", () => {
    if (el !== audio) return;
    if (trackWrapped()) return next();
    if (!resumeAt && !opening) {
      if (!settled) settled = el.currentTime > lastT - 1;
      if (settled) lastT = el.currentTime;
    }
    timeNow.textContent = lcdTime(el.currentTime);
    if (!seeking && el.duration) seek.value = (el.currentTime / el.duration) * 1000;
    if ((el.currentTime | 0) % 5 === 0) { saveLast(); updatePositionState(); }
    maybeMix();
  });

  el.addEventListener("play", () => {
    if (el !== audio) return;
    wantPlay = true;          // also when iOS resumes by itself after a call
    claimPlaybackSession();   // an interruption (call, alarm) resets the session type
    stateLed.className = "state-led play";
    setChannels(true);
    setPlaybackState("playing");
    updatePositionState();
    vizRun();
  });

  el.addEventListener("playing", () => {
    if (el !== audio) return;
    started = true;
    badInARow = 0;
    watch.calm = Date.now();
    showCount();
    wireMediaActions();       // iOS can lose handlers registered before playback starts
    updatePositionState();
  });

  el.addEventListener("waiting", () => {
    if (el !== audio) return;
    watch.calm = Date.now();
    if (!fromPhone()) offline.yieldLink();
    updatePositionState();
  });

  el.addEventListener("pause", () => {
    if (el !== audio) return;
    // Browsers also pause a track whose connection broke or ran dry; only a pause
    // with data in hand is somebody (a call, the car, headphones) really pausing
    if (el.readyState > 2 && !el.ended && !el.error) wantPlay = false;
    stateLed.className = "state-led pause";
    setChannels(false);
    setPlaybackState("paused");
    updatePositionState();
  });

  el.addEventListener("ended", () => {
    if (fading && fading.from === el) return endFade();  // outgoing deck ran out
    if (el === audio) next();
  });

  el.addEventListener("error", () => {
    if (fading && fading.from === el) return endFade();
    if (el !== audio || pos === -1) return;
    // A lost signal lands here too, so an error alone doesn't mean a bad file
    if (fromPhone()) offline.forget(deckPath.get(el)).then(() => offline.pump());
    if (!wantPlay) return;                    // play() reloads it
    if (fromPhone()) startTrack(tracks[order[pos]], lastT);
    else recover();
  });
}

// did a looping track (iOS, see startTrack) just run past its end?
function trackWrapped() {
  if (!audio.loop || !settled || opening || resumeAt || pos === -1) return false;
  const now = audio.currentTime;
  return now < 1.5 && lastT - now > Math.min(2, (audio.duration || 0) / 2);
}

wireDeck(deckA);
wireDeck(deckB);

function setChannels(on) {
  $("chan-stereo").classList.toggle("lit", on);
  $("chan-mono").classList.remove("lit");
}

// ---------- marquee ----------

function marqueeCheck() {
  marquee.classList.remove("scroll");
  const box = marquee.parentElement;
  if (marquee.scrollWidth > box.clientWidth) {
    marquee.textContent = marquee.textContent + "   *** " + marquee.textContent + "   *** ";
    marquee.classList.add("scroll");
  }
}

// ---------- visualizer (decorative — no Web Audio, keeps background playback safe) ----------

const vctx = viz.getContext("2d");
const BARS = 19;
const levels = new Array(BARS).fill(0);
const peaks = new Array(BARS).fill(0);
let vizOn = false;

function vizRun() {
  if (vizOn) return;
  vizOn = true;
  requestAnimationFrame(vizFrame);
}

function vizFrame() {
  if (audio.paused || document.hidden) {
    vizOn = false;
    vctx.clearRect(0, 0, viz.width, viz.height);
    return;
  }
  const W = viz.width, H = viz.height, bw = W / BARS;
  vctx.clearRect(0, 0, W, H);
  for (let i = 0; i < BARS; i++) {
    const target = Math.random() * (1 - i / (BARS * 1.6));
    levels[i] += (target - levels[i]) * 0.3;
    const h = Math.max(1, levels[i] * H);
    if (h > peaks[i]) peaks[i] = h; else peaks[i] = Math.max(0, peaks[i] - 0.35);
    const grad = vctx.createLinearGradient(0, H, 0, 0);
    grad.addColorStop(0, "#00e800");
    grad.addColorStop(0.6, "#e8e800");
    grad.addColorStop(1, "#e80000");
    vctx.fillStyle = grad;
    vctx.fillRect(i * bw, H - h, bw - 1, h);
    vctx.fillStyle = "#9c9cb4";
    vctx.fillRect(i * bw, H - peaks[i] - 1, bw - 1, 1);
  }
  requestAnimationFrame(vizFrame);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  claimPlaybackSession();
  vizRun();
  if (blocked && wantPlay) tryPlay();
  tick();
});

// ---------- edit mode (rename / delete, staged until COMMIT) ----------
// Edits pile up locally; COMMIT sends them to the worker's POST /commit, which
// applies them to R2. They only delete or move objects — nothing new is stored,
// so the bucket never grows from here (uploads stay with SpotiFLAC).

const EDIT_URL = window.PLAYLIST_URL
  ? new URL("commit", new URL(window.PLAYLIST_URL, location.href)).href   // sibling of playlist.json
  : "";
let editing = false;
let committing = false;
const staged = {
  delTracks: new Set(),   // track path
  delAlbums: new Set(),   // album name (= folder name)
  renTracks: new Map(),   // track path -> new "Artist - Title"
  renAlbums: new Map(),   // album name -> new folder name
};

const dirOf = (path) => { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); };
const parentOf = (dir) => { const i = dir.lastIndexOf("/"); return i < 0 ? "" : dir.slice(0, i + 1); };
// a "/" in a name would silently create a sub-folder
const safeName = (s) => s.replace(/[\/\\]/g, "-").replace(/\s+/g, " ").trim();
const trackAt = (row) => tracks[Number(row.dataset.index)];

// every folder holding this album's tracks (normally one)
function albumDirs(alb) {
  return [...new Set(tracks.filter((t) => t.album === alb).map((t) => dirOf(t.path)))];
}

// display text is "Artist - Title"; files are stored as "Title - Artist.ext"
// (the worker splits on the last " - "), so split the text on the first one
function renamedKey(t, text) {
  const i = text.indexOf(" - ");
  const artist = i < 0 ? "" : safeName(text.slice(0, i));
  const title = safeName(i < 0 ? text : text.slice(i + 3));
  if (!title) return null;
  const file = title + (artist ? " - " + artist : "") + t.path.slice(t.path.lastIndexOf("."));
  const dir = dirOf(t.path);
  return dir ? dir + "/" + file : file;
}

// forget staged edits whose track/album vanished (bucket changed underneath)
function pruneStaged() {
  const paths = new Set(tracks.map((t) => t.path));
  const albums = new Set(tracks.map((t) => t.album).filter(Boolean));
  for (const p of staged.delTracks) if (!paths.has(p)) staged.delTracks.delete(p);
  for (const p of staged.renTracks.keys()) if (!paths.has(p)) staged.renTracks.delete(p);
  for (const a of staged.delAlbums) if (!albums.has(a)) staged.delAlbums.delete(a);
  for (const a of staged.renAlbums.keys()) if (!albums.has(a)) staged.renAlbums.delete(a);
  if (editing) updateEditBar();
}

// Ordered so a track renamed inside an album that is also renamed moves twice
// cleanly: track renames run in the old folder, then the folder moves.
function buildOps() {
  const out = [];   // { op, line, ref }
  const inDeletedAlbum = (t) => t.album && staged.delAlbums.has(t.album);
  const byPath = new Map(tracks.map((t) => [t.path, t]));

  for (const path of staged.delTracks) {
    const t = byPath.get(path);
    if (t && !inDeletedAlbum(t)) out.push({ op: { op: "delete", key: path }, line: "DELETE  " + label(t), ref: "dt:" + path });
  }
  for (const alb of staged.delAlbums) {
    for (const dir of albumDirs(alb)) {
      out.push({ op: { op: "deleteDir", dir }, line: "DELETE ALBUM  " + alb + "  (whole folder)", ref: "da:" + alb });
    }
  }
  for (const [path, text] of staged.renTracks) {
    const t = byPath.get(path);
    if (!t || inDeletedAlbum(t) || staged.delTracks.has(path)) continue;
    const to = renamedKey(t, text);
    if (to && to !== path) out.push({ op: { op: "rename", from: path, to }, line: "RENAME  " + label(t) + "  ->  " + text, ref: "rt:" + path });
  }
  for (const [alb, name] of staged.renAlbums) {
    if (staged.delAlbums.has(alb)) continue;
    for (const dir of albumDirs(alb)) {
      out.push({ op: { op: "renameDir", from: dir, to: parentOf(dir) + name }, line: "RENAME ALBUM  " + alb + "  ->  " + name, ref: "ra:" + alb });
    }
  }
  return out;
}

function unstage(ref) {
  const kind = ref.slice(0, 2), id = ref.slice(3);
  if (kind === "dt") staged.delTracks.delete(id);
  else if (kind === "da") staged.delAlbums.delete(id);
  else if (kind === "rt") staged.renTracks.delete(id);
  else if (kind === "ra") staged.renAlbums.delete(id);
}

function updateEditBar() {
  const n = buildOps().length;
  $("edit-count").textContent = n + (n === 1 ? " change" : " changes");
  $("btn-commit").disabled = !n || committing;
  $("btn-commit").classList.toggle("on", n > 0);
  $("btn-discard").disabled = !n || committing;
}

function toggleDelete(row) {
  if (row.classList.contains("hdr")) {
    const alb = row.dataset.album;
    if (staged.delAlbums.has(alb)) staged.delAlbums.delete(alb); else staged.delAlbums.add(alb);
  } else {
    const t = trackAt(row);
    if (t.album && staged.delAlbums.has(t.album)) return;   // undo the album instead
    if (staged.delTracks.has(t.path)) staged.delTracks.delete(t.path); else staged.delTracks.add(t.path);
  }
  render();
  updateEditBar();
}

// swaps the row's name for a text box: Enter or leaving the box keeps it, Esc cancels
function startRename(row) {
  const hdr = row.classList.contains("hdr");
  const t = hdr ? null : trackAt(row);
  const original = hdr ? row.dataset.album : label(t);
  const current = hdr ? staged.renAlbums.get(original) || original : staged.renTracks.get(t.path) || original;
  const nameEl = row.querySelector(".name");
  const input = document.createElement("input");
  input.className = "rename";
  input.value = current;
  input.spellcheck = false;
  input.autocapitalize = "off";
  nameEl.textContent = "";
  nameEl.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const text = safeName(input.value);
    if (keep && text) {
      const map = hdr ? staged.renAlbums : staged.renTracks;
      const id = hdr ? original : t.path;
      // typing the original name back (or one that maps to the same file) un-stages it
      const same = hdr ? text === original : renamedKey(t, text) === t.path;
      if (same) map.delete(id); else map.set(id, text);
    }
    // a render() elsewhere (e.g. typing in the filter) can remove the box and
    // fire this blur mid-render; that render already shows the new state
    if (input.isConnected) render();
    updateEditBar();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

async function postCommit(ops, token) {
  const res = await fetch(EDIT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ ops }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    localStorage.removeItem("editToken");
    throw Object.assign(new Error("wrong password"), { auth: true });
  }
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data.results || [];
}

// asks once per device, checks it against the worker, remembers it
async function ensureToken() {
  let token = localStorage.getItem("editToken");
  if (!token) {
    token = (prompt("Edit password (the worker's EDIT_TOKEN):") || "").trim();
    if (!token) return null;
  }
  try {
    await postCommit([], token);
  } catch (err) {
    alert(err.auth ? "Wrong password." : "Can't reach the editor: " + err.message);
    return null;
  }
  localStorage.setItem("editToken", token);
  return token;
}

async function setEditing(on) {
  if (on === editing) return;
  if (on && !(await ensureToken())) return;
  if (!on && buildOps().length && !confirm("Leave edit mode and discard the staged changes?")) return;
  if (!on) discardStaged();
  editing = on;
  $("btn-edit").classList.toggle("on", on);
  $("edit-bar").hidden = !on;
  render();
  updateEditBar();
}

function discardStaged() {
  staged.delTracks.clear(); staged.delAlbums.clear();
  staged.renTracks.clear(); staged.renAlbums.clear();
}

// where a key ends up after one applied op (null = deleted)
function mapPath(p, op) {
  if (p == null) return p;
  switch (op.op) {
    case "delete": return p === op.key ? null : p;
    case "deleteDir": return p.startsWith(op.dir + "/") ? null : p;
    case "rename": return p === op.from ? op.to : p;
    case "renameDir": return p.startsWith(op.from + "/") ? op.to + "/" + p.slice(op.from.length + 1) : p;
  }
  return p;
}

async function commitEdits() {
  const items = buildOps();
  if (!items.length || committing) return;
  const lines = items.map((x) => x.line);
  const shown = lines.slice(0, 20).join("\n") + (lines.length > 20 ? "\n... and " + (lines.length - 20) + " more" : "");
  if (!confirm("Apply these to R2? Deleting can't be undone.\n\n" + shown)) return;
  const token = await ensureToken();
  if (!token) return;

  committing = true;
  updateEditBar();
  const applied = [];        // ops that succeeded, in order
  const failedRefs = new Set();
  const errors = [];
  // one op per request: live progress, and a big album can't hit the
  // worker's per-request limits alongside everything else
  for (let i = 0; i < items.length; i++) {
    statusEl.textContent = "commit " + (i + 1) + "/" + items.length;
    try {
      const [r] = await postCommit([items[i].op], token);
      if (r && r.ok) applied.push(items[i].op);
      else { failedRefs.add(items[i].ref); errors.push(items[i].line + "\n   " + (r ? r.error : "no result")); }
    } catch (err) {
      failedRefs.add(items[i].ref);
      errors.push(items[i].line + "\n   " + err.message);
      if (err.auth) break;   // no point sending the rest
    }
  }
  for (const x of items) if (!failedRefs.has(x.ref) && applied.includes(x.op)) unstage(x.ref);
  committing = false;

  await refreshAfterCommit(applied);
  statusEl.textContent = errors.length ? errors.length + " failed" : tracks.length + " tracks";
  if (errors.length) alert("Some changes failed and are still staged:\n\n" + errors.join("\n"));
}

// reload the list without cutting off what's playing; follow it if it moved
async function refreshAfterCommit(applied) {
  const remap = (p) => applied.reduce(mapPath, p);

  const moved = {};
  for (const [p, s] of Object.entries(durations)) { const q = remap(p); if (q) moved[q] = s; }
  durations = moved;
  try { localStorage.setItem("durations", JSON.stringify(durations)); } catch (_) {}
  for (const op of applied) {
    const oldAlb = op.op === "renameDir" && op.from.split("/").pop();
    if (oldAlb && collapsed.has(oldAlb)) {     // keep a folded album folded under its new name
      setCollapsed(oldAlb, false);
      setCollapsed(op.to.split("/").pop(), true);
    }
  }

  try {
    const { data, live } = await fetchPlaylist();
    adoptPlaylist(data, remap);
    if (live) keepPlaylist(JSON.stringify(data));
  } catch (_) {
    statusEl.textContent = "reload failed";
    return;
  }
  updateEditBar();
}

// ---------- ui wiring ----------

playlistEl.addEventListener("click", (e) => {
  if (e.target.closest("input.rename")) return;       // typing a new name
  const act = e.target.closest(".act");
  if (act) {
    const row = act.closest(".row");
    if (act.classList.contains("del")) toggleDelete(row);
    else startRename(row);
    return;
  }
  const hdr = e.target.closest(".row.hdr");
  if (hdr) {
    setCollapsed(hdr.dataset.album, !hdr.parentElement.classList.contains("closed"));
    return;
  }
  if (editing) return;                                 // edit mode: rows don't play
  const row = e.target.closest(".row");
  if (row) playTrack(Number(row.dataset.index));
});

playlistEl.addEventListener("dblclick", (e) => {
  const row = editing && e.target.closest(".row");
  if (row && !e.target.closest(".act, input.rename")) startRename(row);
});

$("btn-playb").addEventListener("click", play);
$("btn-pause").addEventListener("click", pause);
$("btn-stop").addEventListener("click", stop);
$("btn-next").addEventListener("click", next);
$("btn-prev").addEventListener("click", prev);
$("btn-eject").addEventListener("click", loadPlaylist);
$("filter").addEventListener("input", render);
$("btn-edit").hidden = !EDIT_URL;     // no worker = nothing to commit to
$("btn-edit").addEventListener("click", () => setEditing(!editing));
$("btn-commit").addEventListener("click", commitEdits);
$("btn-discard").addEventListener("click", () => {
  if (!confirm("Discard all staged changes?")) return;
  discardStaged();
  render();
  updateEditBar();
});
$("vol").addEventListener("input", (e) => {
  userVol = e.target.value / 100;
  if (!fading) setVol(audio, userVol);   // during a fade the ramp rescales both decks
});

$("btn-pl").addEventListener("click", () => {
  const pl = $("pl-win");
  const on = pl.style.display !== "none";
  pl.style.display = on ? "none" : "";
  $("btn-pl").classList.toggle("on", !on);
});

$("btn-shuffle").addEventListener("click", () => {
  shuffle = !shuffle;
  $("btn-shuffle").classList.toggle("on", shuffle);
  const cur = currentIndex();
  rebuildOrder();
  if (cur !== -1) {
    if (shuffle) {
      const p = order.indexOf(cur);
      [order[0], order[p]] = [order[p], order[0]];
      pos = 0;
    } else {
      pos = order.indexOf(cur);
    }
  }
});

$("btn-rep").addEventListener("click", () => {
  repeat = !repeat;
  $("btn-rep").classList.toggle("on", repeat);
});

$("btn-mix").addEventListener("click", () => {
  mix = !mix;
  $("btn-mix").classList.toggle("on", mix);
  try { localStorage.setItem("mix", mix ? "1" : "0"); } catch (_) {}
});
$("btn-mix").classList.toggle("on", mix);

// crossfade needs a writable element volume; on iOS it would need an AudioContext,
// and an AudioContext costs playback with the screen off. Say so instead of
// leaving a button that does nothing.
if (!canFade) {
  mix = false;
  const b = $("btn-mix");
  b.classList.remove("on");
  b.disabled = true;
  b.title = "crossfade unavailable here — keeps playback alive when the screen locks";
}

seek.addEventListener("input", () => { seeking = true; });
seek.addEventListener("change", () => {
  if (audio.duration) seekTo((seek.value / 1000) * audio.duration);
  seeking = false;
});

// ---------- media session (lock screen) ----------

// artwork is what makes the lock screen treat this as a real player rather than
// a stray tab; without it iOS may drop the controls once the app is backgrounded
const ARTWORK = [
  { src: "icon-192.png", sizes: "192x192", type: "image/png" },
  { src: "icon-512.png", sizes: "512x512", type: "image/png" },
];

function updateMediaSession(t) {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title,
    artist: t.artist || "",
    album: t.album || "",
    artwork: ARTWORK,
  });
  updatePositionState();
}

function setPlaybackState(state) {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = state;
}

function updatePositionState() {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  const dur = audio.duration;
  if (!isFinite(dur) || dur <= 0) {
    // new track still loading: drop the old position, or the lock screen / car
    // keeps counting through the previous song
    try { navigator.mediaSession.setPositionState(); } catch (_) {}
    return;
  }
  try {
    navigator.mediaSession.setPositionState({
      duration: dur,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(Math.max(audio.currentTime, 0), dur),
    });
  } catch (_) {}
}

// iOS has room for one pair of skip controls. If seekbackward/seekforward are
// set, it reportedly shows ±10s in place of previous/next track, so a car's
// "next" button never reaches next(). Leave them null there; seekto still
// drives the scrubber. Read-only volume (!canFade) is how we recognise iOS.
function wireMediaActions() {
  if (!("mediaSession" in navigator)) return;
  const seekBy = (dir) => (e) => {
    const d = audio.duration;
    const to = audio.currentTime + dir * (e.seekOffset || 10);
    seekTo(Math.min(isFinite(d) ? d : Infinity, Math.max(0, to)));
  };
  for (const [action, fn] of [
    ["play", play],
    ["pause", pause],
    ["stop", pause],        // a car may send stop when it switches source: keep our place
    ["seekto", (e) => { if (e.seekTime != null) seekTo(e.seekTime); }],
    ["seekbackward", canFade ? seekBy(-1) : null],
    ["seekforward", canFade ? seekBy(1) : null],
    ["previoustrack", prev],
    ["nexttrack", next],
  ]) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch (_) {}   // unsupported actions throw
  }
}
wireMediaActions();

// ---------- service worker ----------

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

loadPlaylist();
