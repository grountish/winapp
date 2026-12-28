// Serves /playlist.json built live from the R2 bucket listing, so tracks
// uploaded by any tool appear in the player without regenerating a manifest.
// Track shape mirrors scripts/gen-playlist.py: folder = album,
// filename = title, "Title - Artist.ext" fills artist (last " - " wins).
//
// POST /commit applies the player's staged edits (delete / rename of tracks
// and album folders). It needs the EDIT_TOKEN secret as a Bearer token and is
// disabled when that secret is unset. Edits only remove or move objects, so
// they never grow the bucket — uploads stay with SpotiFLAC and its quota check.

const AUDIO_EXT = new Set([
  ".mp3", ".m4a", ".m4b", ".aac", ".wav", ".aif", ".aiff",
  ".flac", ".caf", ".ogg", ".opus",
]);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

function makeTrack(key) {
  const name = key.split("/").pop();
  const dot = name.lastIndexOf(".");
  if (dot < 0 || name.startsWith(".") || !AUDIO_EXT.has(name.slice(dot).toLowerCase())) {
    return null;
  }
  const stem = name.slice(0, dot);
  const slash = key.lastIndexOf("/");
  const dir = slash < 0 ? "" : key.slice(0, slash);   // root files have no album
  const album = dir.split("/").pop() || null;
  let title = stem;
  let artist = null;
  const sep = stem.lastIndexOf(" - ");
  if (sep !== -1) {
    title = stem.slice(0, sep);
    artist = stem.slice(sep + 3);
  }
  const track = { path: key, title };
  if (artist) track.artist = artist;
  if (album) track.album = album;
  return track;
}

async function playlist(env) {
  const tracks = [];
  let usedBytes = 0; // whole-bucket total, not just audio — quota counts everything
  let cursor;
  do {
    const page = await env.MUSIC.list({ cursor, limit: 1000 });
    for (const obj of page.objects) {
      usedBytes += obj.size;
      const t = makeTrack(obj.key);
      if (t) tracks.push(t);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  tracks.sort((a, b) =>
    (a.album || "").localeCompare(b.album || "") || a.path.localeCompare(b.path)
  );

  let base = env.PUBLIC_BASE || "";
  if (base && !base.endsWith("/")) base += "/";

  return Response.json({ base, usedBytes, tracks }, {
    headers: { ...CORS, "Cache-Control": "no-store" },
  });
}

// ---------- editing ----------

// Hashing both sides first gives equal-length buffers, which timingSafeEqual needs.
async function authorized(request, env) {
  if (!env.EDIT_TOKEN) return false;
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(env.EDIT_TOKEN)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// An object key: non-empty, relative, no "." / ".." / empty segments.
function validKey(k) {
  return typeof k === "string" && k.length > 0 && k.length <= 1024 &&
    k.split("/").every((s) => s && s !== "." && s !== "..");
}

// Folder ops take the folder path without a trailing slash, so the prefix they
// act on is never "" — an empty prefix would mean the whole bucket.
const prefixOf = (dir) => dir + "/";

async function exists(env, key) {
  return (await env.MUSIC.head(key)) !== null;
}

// R2 has no rename: copy the bytes to the new key, then drop the old one.
async function moveObject(env, from, to) {
  if (from === to) return;
  if (await exists(env, to)) throw new Error("target exists: " + to);
  const obj = await env.MUSIC.get(from);
  if (!obj) throw new Error("not found: " + from);
  await env.MUSIC.put(to, obj.body, {
    httpMetadata: obj.httpMetadata,
    customMetadata: obj.customMetadata,
  });
  await env.MUSIC.delete(from);
}

async function listPrefix(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.MUSIC.list({ prefix, cursor, limit: 1000 });
    for (const obj of page.objects) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function applyOp(env, op) {
  switch (op && op.op) {
    case "delete": {
      if (!validKey(op.key)) throw new Error("bad key");
      if (!(await exists(env, op.key))) throw new Error("not found: " + op.key);
      await env.MUSIC.delete(op.key);
      return { deleted: 1 };
    }
    case "rename": {
      if (!validKey(op.from) || !validKey(op.to)) throw new Error("bad key");
      await moveObject(env, op.from, op.to);
      return { moved: 1 };
    }
    case "deleteDir": {
      if (!validKey(op.dir)) throw new Error("bad folder");
      const keys = await listPrefix(env, prefixOf(op.dir));
      if (!keys.length) throw new Error("folder is empty or missing: " + op.dir);
      for (let i = 0; i < keys.length; i += 1000) {
        await env.MUSIC.delete(keys.slice(i, i + 1000));
      }
      return { deleted: keys.length };
    }
    case "renameDir": {
      if (!validKey(op.from) || !validKey(op.to)) throw new Error("bad folder");
      if (op.from === op.to) return { moved: 0 };
      const from = prefixOf(op.from);
      const to = prefixOf(op.to);
      if (to.startsWith(from)) throw new Error("cannot move a folder inside itself");
      const keys = await listPrefix(env, from);
      if (!keys.length) throw new Error("folder is empty or missing: " + op.from);
      // merging into an existing folder is allowed; a clashing filename is not
      // overwritten — it stays behind and is reported
      const clashes = [];
      let moved = 0;
      for (const key of keys) {
        try {
          await moveObject(env, key, to + key.slice(from.length));
          moved++;
        } catch (err) {
          clashes.push(err.message);
        }
      }
      if (clashes.length) throw new Error(`moved ${moved}/${keys.length}; ` + clashes.join("; "));
      return { moved };
    }
    default:
      throw new Error("unknown op");
  }
}

async function commit(request, env) {
  const json = (body, status = 200) => Response.json(body, { status, headers: CORS });
  if (!env.EDIT_TOKEN) return json({ error: "editing disabled: EDIT_TOKEN not set" }, 503);
  if (!(await authorized(request, env))) return json({ error: "wrong password" }, 401);

  let body;
  try { body = await request.json(); } catch (_) { return json({ error: "body must be JSON" }, 400); }
  const ops = Array.isArray(body && body.ops) ? body.ops : null;
  if (!ops) return json({ error: "expected { ops: [...] }" }, 400);

  // ops run in order so a track rename can precede its folder's rename;
  // one failure doesn't stop the rest — the player keeps failed ops staged
  const results = [];
  for (const op of ops) {
    try {
      results.push({ ok: true, ...(await applyOp(env, op)) });
    } catch (err) {
      results.push({ ok: false, error: err.message });
    }
  }
  return json({ results });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/commit") return commit(request, env);
    if (request.method === "GET") return playlist(env);
    return new Response("method not allowed", { status: 405, headers: CORS });
  },
};
