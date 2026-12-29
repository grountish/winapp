"use strict";

// Tracks kept on the phone, so playback survives a weak or missing signal.
//
// app.js says which tracks come up next; this file downloads them in small
// pieces (a dropped connection only costs the piece in flight), stores them in
// IndexedDB and hands back object URLs. The URLs of nearby tracks are created
// ahead of time because iOS may suspend a locked page the moment it goes quiet:
// switching tracks must not have to wait for storage or network.

const offline = (() => {
  const LIMIT = 1024 ** 3;              // keep up to 1 GB, least recently played goes first
  const CHUNK_MIN = 256 * 1024;
  const CHUNK_MAX = 4 * 1024 * 1024;
  const CHUNK_TIMEOUT = 45000;
  const PROBE_TIMEOUT = 5000;
  const DOWN_FOR = 30000;               // a network failure counts as "no signal" this long
  const MIME = {
    mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4", aac: "audio/aac", wav: "audio/wav",
    aif: "audio/aiff", aiff: "audio/aiff", flac: "audio/flac", caf: "audio/x-caf",
    ogg: "audio/ogg", opus: "audio/ogg",
  };

  const meta = new Map();      // path -> {path, size, used} for every stored track
  const urls = new Map();      // path -> object URL, only for tracks near the current one
  const opening = new Map();   // path -> promise of its URL
  const partial = new Map();   // path -> {parts, have, total, etag} of unfinished downloads
  const cooling = new Map();   // path -> time before which it is not downloaded again
  let host = null;             // callbacks from app.js, see start()
  let chunk = 512 * 1024;
  let failures = 0;            // network failures in a row
  let downAt = 0;              // time of the last network failure, 0 once something succeeds
  let pumping = false;
  let inFlight = null;         // AbortController of the piece being downloaded
  let wake = null;             // ends the current nap early

  // ---------- storage ----------

  let db = null;
  const ready = new Promise((resolve) => {
    const giveUp = setTimeout(resolve, 4000);          // WebKit has been seen to hang here
    const done = () => { clearTimeout(giveUp); resolve(); };
    try {
      const req = indexedDB.open("winapp", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("audio");                      // path -> Blob
        req.result.createObjectStore("meta", { keyPath: "path" });  // listed without touching blobs
      };
      req.onerror = done;
      req.onsuccess = () => {
        db = req.result;
        db.onclose = () => { db = null; };
        const all = db.transaction("meta").objectStore("meta").getAll();
        all.onsuccess = () => { for (const m of all.result) meta.set(m.path, m); done(); };
        all.onerror = done;
      };
    } catch (_) { done(); }
  });

  // runs fn(audioStore, metaStore) in one transaction; resolves with the result
  // of the request fn returns, once everything is really on disk
  function write(fn) {
    return new Promise((resolve, reject) => {
      if (!db) return reject(new Error("no storage"));
      const tx = db.transaction(["audio", "meta"], "readwrite");
      const req = fn(tx.objectStore("audio"), tx.objectStore("meta"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onabort = tx.onerror = () => reject(tx.error || new Error("storage failed"));
    });
  }

  function erase(paths) {
    for (const p of paths) meta.delete(p);
    return write((audio, info) => { for (const p of paths) { audio.delete(p); info.delete(p); } }).catch(() => {});
  }

  async function makeRoom(bytes) {
    let total = bytes;
    for (const m of meta.values()) total += m.size;
    const victims = [];
    for (const m of [...meta.values()].sort((a, b) => a.used - b.used)) {
      if (total <= LIMIT) break;
      if (urls.has(m.path)) continue;                  // about to play
      victims.push(m.path);
      total -= m.size;
    }
    if (!victims.length) return;
    await erase(victims);
    victims.forEach(host.onChange);
  }

  async function store(path, blob) {
    await makeRoom(blob.size);
    const m = { path, size: blob.size, used: Date.now() };
    await write((audio, info) => { audio.put(blob, path); info.put(m); });
    meta.set(path, m);
    // ask the system not to clear these when it wants space back
    if (meta.size === 1 && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  // object URL of a stored track, or null when there is no usable copy
  function open(path) {
    if (urls.has(path)) return Promise.resolve(urls.get(path));
    if (!opening.has(path)) {
      const m = { ...meta.get(path), path, used: Date.now() };
      const job = write((audio, info) => { info.put(m); return audio.get(path); })
        .then((blob) => {
          if (!blob) throw new Error("copy is gone");
          meta.set(path, m);
          urls.set(path, URL.createObjectURL(blob));
          return urls.get(path);
        })
        .catch(() => erase([path]).then(() => null))
        .finally(() => opening.delete(path));
      opening.set(path, job);
    }
    return opening.get(path);
  }

  function release(path) {
    if (urls.has(path)) URL.revokeObjectURL(urls.get(path));
    urls.delete(path);
  }

  // ---------- network ----------

  const nap = (ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    wake = () => { clearTimeout(t); resolve(); };
  });

  function linkOk() { downAt = 0; failures = 0; }
  function linkFailed() { downAt = Date.now(); failures++; }

  // is the server reachable, and does it still have this file?
  async function probe(url) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT);
    try {
      const res = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: ctl.signal, cache: "no-store" });
      ctl.abort();                                     // a server ignoring Range would send it all
      if (res.status >= 500 || res.status === 429 || res.status === 408) return "down";
      linkOk();
      return res.ok ? "ok" : "gone";
    } catch (_) {
      linkFailed();
      return "down";
    } finally {
      clearTimeout(timer);
    }
  }

  // downloads the next piece of a track; stores the track once it is complete
  async function fetchPiece(path, url) {
    const p = partial.get(path) || { parts: [], have: 0, total: 0, etag: null };
    const ctl = inFlight = new AbortController();
    const timer = setTimeout(() => ctl.abort(), CHUNK_TIMEOUT);
    const t0 = performance.now();
    let blob;
    try {
      const res = await fetch(url, {
        headers: { Range: "bytes=" + p.have + "-" + (p.have + chunk - 1) },
        signal: ctl.signal,
        cache: "no-store",
      });
      if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) {
        partial.delete(path);
        cooling.set(path, Date.now() + 10 * 60000);    // missing or refused: not a signal problem
        return;
      }
      if (!res.ok) throw new Error("http " + res.status);
      blob = await res.blob();
      const total = res.status === 206
        ? Number((res.headers.get("Content-Range") || "").split("/")[1])
        : blob.size;
      const etag = res.headers.get("ETag");
      if (!total) {                                    // header hidden by CORS: can't resume safely
        cooling.set(path, Date.now() + 60 * 60000);
        return;
      }
      if (res.status !== 206) { p.parts = []; p.have = 0; }   // got the whole file instead
      else if (p.have && (total !== p.total || etag !== p.etag)) {
        partial.delete(path);                          // file was replaced meanwhile: start over
        return;
      }
      p.total = total;
      p.etag = etag;
    } catch (_) {
      if (ctl.yielded) return;                         // stepped aside for the playing track
      linkFailed();
      chunk = Math.max(CHUNK_MIN, chunk / 2);
      await nap(Math.min(30000, 1000 * 2 ** failures));
      return;
    } finally {
      clearTimeout(timer);
      inFlight = null;
    }

    linkOk();
    const took = performance.now() - t0;
    if (took < 2000) chunk = Math.min(CHUNK_MAX, chunk * 2);
    else if (took > 12000) chunk = Math.max(CHUNK_MIN, chunk / 2);
    p.parts.push(blob);
    p.have += blob.size;
    partial.set(path, p);
    if (p.have < p.total) return;

    partial.delete(path);
    const whole = new Blob(p.parts, { type: MIME[path.split(".").pop().toLowerCase()] || "" });
    try {
      await store(path, whole);
      await open(path);                                // the stored copy, so memory can be freed
    } catch (_) {}                                     // storage full or off: play it from memory
    if (!urls.has(path)) urls.set(path, URL.createObjectURL(whole));
    host.onChange(path);
  }

  // one download at a time, always for the soonest track that isn't here yet
  async function pump() {
    if (pumping || !host) return;
    pumping = true;
    try {
      for (;;) {
        const now = Date.now();
        const want = host.upcoming().find((t) => !urls.has(t.path) && !(cooling.get(t.path) > now));
        if (!want) break;
        if (meta.has(want.path) && await open(want.path)) continue;
        if (!host.linkFree()) await nap(2000);
        else await fetchPiece(want.path, want.url);
      }
    } finally {
      pumping = false;
    }
  }

  return {
    ready,
    start(callbacks) { host = callbacks; },
    pump,
    probe,
    open,
    urlFor: (path) => urls.get(path),
    has: (path) => urls.has(path) || meta.has(path),
    linkDown: () => navigator.onLine === false || (downAt > 0 && Date.now() - downAt < DOWN_FOR),

    // the playing track needs the connection: drop the piece in flight
    yieldLink() {
      if (inFlight) { inFlight.yielded = true; inFlight.abort(); }
    },

    // signal is back: stop waiting out the backoff
    retryNow() { linkOk(); if (wake) wake(); pump(); },

    // frees URLs and half downloads of tracks that are no longer nearby
    keepOnly(paths) {
      for (const p of [...urls.keys()]) if (!paths.has(p)) release(p);
      for (const p of [...partial.keys()]) if (!paths.has(p)) partial.delete(p);
    },

    // the copy turned out unplayable: remove it and stream instead for a while
    forget(path) {
      release(path);
      cooling.set(path, Date.now() + 60 * 60000);
      return erase([path]);
    },

    // drops copies of tracks that left the bucket (deleted or renamed)
    prune(paths) {
      const gone = [...meta.keys()].filter((p) => !paths.has(p));
      if (gone.length) erase(gone);
    },
  };
})();
