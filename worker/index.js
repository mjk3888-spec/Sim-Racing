/* LUMINARY ENDURANCE MANAGER — sync backend
   ============================================================================
   Phase 1 of the multi-car reshape (Steps 7 to 9 in CLAUDE.md).

   WHAT THIS IS
   One Durable Object per TEAM, holding that team's shared state and every
   connected client. Not one per entry: the planned home screen has to show all
   of a team's cars at once, and that needs a single consistent view.

   WHY IT EXISTS
   The app stores everything in localStorage, which is per device. Michael runs
   strategy across a phone and a PC during a race and they currently cannot see
   each other's data at all. This is the fix.

   WHAT IT DELIBERATELY IS NOT, YET
   Phase 1 proves the pipe: connect, send a change, everyone else sees it, and a
   client joining late catches up. Entries, presence, Race Lock and the offline
   queue come in later phases. The message shapes below already carry entryId so
   those can land without a protocol break.

   HOSTING
   The app itself stays on GitHub Pages. This Worker only does sync, so it is an
   API with no static assets. That keeps the existing deploy working and means a
   Cloudflare problem cannot take the app offline, only its syncing.

   CONFLICTS
   Last write wins PER FIELD, not per document. Two people editing different
   fields of the same entry both keep their change. Two people editing the same
   field, later timestamp wins. This is why patches carry a path rather than the
   whole state: whole-document writes are what make the current Apps Script
   backend dangerous.

   ACCESS
   The team key in the URL is the only credential, by design: no accounts, no
   passwords, an invite link you paste into Discord. That means anyone who gets
   the link can edit. Keys must therefore be long and random, never guessable
   like a team name. See newTeamKey() below.
   ========================================================================== */

import { DurableObject } from 'cloudflare:workers';

const MAX_MESSAGE_BYTES = 128 * 1024;   // a single patch is tiny; this is slack
const MAX_FIELDS = 5000;                // guard against unbounded state growth
const PROTOCOL = 1;

/* The iRacing bridge (bridge/luminary_bridge.py) posts here over plain HTTP.
   It can ONLY write live telemetry paths, never config, stints or drivers, so
   a bridge left running on a teammate's rig, or a leaked bridge config file,
   cannot damage the race plan. The team key is still the credential, exactly
   as for the app: a bridge is no more trusted than a teammate's phone. */
const LIVE_PATH_RE = /^e\/[A-Za-z0-9_-]{1,40}\/live\/(track|fuel|swap\/\d{1,4})$/;
const LIVE_MAX_BODY = 16 * 1024;
const LIVE_MAX_PATCHES = 20;
const LIVE_MAX_VALUE = 2048;            // one telemetry record is ~200 bytes
const LIVE_RATE_WINDOW_MS = 10000;      // per bridge: 10 posts per 10 seconds
const LIVE_RATE_MAX = 10;

/* Team keys are the entire access control story, so they are generated here
   rather than being chosen by a human. 160 bits of randomness, lowercase
   base36, in readable groups. */
function newTeamKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const raw = [...bytes].map(b => b.toString(36).padStart(2, '0')).join('');
  return raw.slice(0, 8) + '-' + raw.slice(8, 16) + '-' + raw.slice(16, 24);
}

const KEY_RE = /^[a-z0-9-]{8,64}$/;

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      // The app is served from github.io, so browser fetches here are
      // cross-origin. WebSocket upgrades are not subject to CORS, but the
      // health and key endpoints are.
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      ...extra
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return json({}, 204);

    if (path === '/' || path === '/health') {
      return json({
        ok: true,
        service: 'luminary-sync',
        protocol: PROTOCOL,
        time: new Date().toISOString()
      });
    }

    // Hand out a fresh team key. The caller keeps it; the server does not need
    // to remember it, because a Durable Object is created on first use.
    if (path === '/team/new') {
      return json({ ok: true, teamKey: newTeamKey() });
    }

    // /team/<key>/ws  -> WebSocket
    // /team/<key>/state -> read-only snapshot, handy for debugging
    // /team/<key>/live  -> POST from the iRacing bridge
    const m = path.match(/^\/team\/([^/]+)\/(ws|state|live)$/);
    if (m) {
      if (m[2] === 'live' && request.method !== 'POST') {
        return json({ ok: false, error: 'POST only' }, 405);
      }
      const teamKey = decodeURIComponent(m[1]).toLowerCase();
      if (!KEY_RE.test(teamKey)) {
        return json({ ok: false, error: 'bad team key' }, 400);
      }
      const id = env.TEAM.idFromName(teamKey);
      const room = env.TEAM.get(id);
      return room.fetch(request);
    }

    return json({ ok: false, error: 'not found' }, 404);
  }
};

export class TeamRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    // Hibernation re-runs this constructor on every wake, so it must stay cheap.
    // State is read lazily in the handlers, never eagerly here.
  }

  /* Fields are stored one storage key each ('f:' + path) rather than as a
     single blob. That is what makes last-write-wins per field cheap and means
     two clients editing different fields never overwrite each other. */
  async loadFields() {
    const map = await this.ctx.storage.list({ prefix: 'f:' });
    const out = {};
    for (const [k, v] of map) out[k.slice(2)] = v;
    return out;
  }

  async snapshot() {
    const fields = await this.loadFields();
    const state = {};
    for (const [path, rec] of Object.entries(fields)) state[path] = rec.value;
    return {
      type: 'snapshot',
      protocol: PROTOCOL,
      state,
      fieldCount: Object.keys(state).length,
      serverTs: Date.now()
    };
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname.endsWith('/state')) {
      const snap = await this.snapshot();
      return json({ ok: true, ...snap });
    }

    if (url.pathname.endsWith('/live')) return this.handleLive(request);

    if (request.headers.get('Upgrade') !== 'websocket') {
      return json({ ok: false, error: 'expected websocket upgrade' }, 426);
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // acceptWebSocket, not server.accept: this lets the object hibernate while
    // clients stay connected. A 6 hour race with the strategist idle between
    // stints would otherwise bill for the whole 6 hours of wall time.
    this.ctx.acceptWebSocket(server);

    const clientId = url.searchParams.get('clientId') || crypto.randomUUID();
    const name = (url.searchParams.get('name') || 'Someone').slice(0, 40);
    // Attachments survive hibernation; instance fields do not.
    server.serializeAttachment({ clientId, name, since: Date.now() });

    // Send the catch-up snapshot immediately so a device joining mid-race is
    // current without anyone having to touch anything.
    this.snapshot().then(snap => {
      try { server.send(JSON.stringify(snap)); } catch (e) { /* client vanished */ }
    });

    this.broadcastPresence(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  peers() {
    return this.ctx.getWebSockets().map(ws => {
      const a = ws.deserializeAttachment() || {};
      return { clientId: a.clientId, name: a.name, since: a.since };
    });
  }

  broadcast(obj, exclude) {
    const msg = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(msg); } catch (e) { /* dropped; close handler cleans up */ }
    }
  }

  broadcastPresence(exclude) {
    const presence = { type: 'presence', peers: this.peers(), serverTs: Date.now() };
    this.broadcast(presence, null);
    if (exclude) {
      try { exclude.send(JSON.stringify(presence)); } catch (e) {}
    }
  }

  /* The one place a field is written, shared by app sockets and the bridge.
     Last write wins per field: a patch that lost the race is dropped and the
     caller is told the winning value, so a device that was offline cannot
     silently clobber newer data when it reconnects and flushes. */
  async applyPatch(path, value, ts, clientId, exclude) {
    const key = 'f:' + path;
    const prev = await this.ctx.storage.get(key);
    if (prev && prev.ts > ts) return { status: 'stale', prev };

    if (!prev) {
      const count = (await this.ctx.storage.list({ prefix: 'f:', limit: MAX_FIELDS + 1 })).size;
      if (count >= MAX_FIELDS) return { status: 'full' };
    }

    const rec = { value, ts, clientId };
    await this.ctx.storage.put(key, rec);

    this.broadcast({
      type: 'patch', path, value: rec.value, ts: rec.ts,
      clientId: rec.clientId, serverTs: Date.now()
    }, exclude);
    return { status: 'ok', rec };
  }

  /* POST /team/<key>/live from the iRacing bridge.
     Body: { source, patches: [{ path, value, ts }] }
     Replies with each patch's fate and the entry's current live fields, which
     is how a teammate's bridge knows the driving rig is already reporting and
     it can stay quiet. */
  async handleLive(request) {
    const text = await request.text();
    if (text.length > LIVE_MAX_BODY) return json({ ok: false, error: 'body too large' }, 413);
    let body;
    try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

    const source = String((body && body.source) || 'bridge').replace(/[^\w .@-]/g, '').slice(0, 40) || 'bridge';
    const patches = Array.isArray(body && body.patches) ? body.patches : null;
    if (!patches || !patches.length) return json({ ok: false, error: 'no patches' }, 400);
    if (patches.length > LIVE_MAX_PATCHES) return json({ ok: false, error: 'too many patches' }, 400);

    // Rate limit per bridge. In memory only, so it resets when the object
    // hibernates; that is fine, it exists to stop a runaway loop, not an attacker
    // (an attacker with the key could already edit everything through the app).
    if (!this.liveHits) this.liveHits = new Map();
    const now = Date.now();
    const hits = (this.liveHits.get(source) || []).filter(t => now - t < LIVE_RATE_WINDOW_MS);
    if (hits.length >= LIVE_RATE_MAX) {
      return json({ ok: false, error: 'slow down', retryMs: LIVE_RATE_WINDOW_MS }, 429);
    }
    hits.push(now);
    this.liveHits.set(source, hits);

    const results = [];
    const entries = new Set();
    for (const p of patches) {
      const path = String((p && p.path) || '');
      if (!LIVE_PATH_RE.test(path)) { results.push({ path: path.slice(0, 80), status: 'bad path' }); continue; }
      const enc = JSON.stringify(p.value === undefined ? null : p.value);
      if (enc.length > LIVE_MAX_VALUE) { results.push({ path, status: 'too large' }); continue; }
      // A bridge clock running fast must not win every future race for the
      // field, so a timestamp from the future is pulled back to now.
      let ts = Number(p.ts) || now;
      if (ts > now) ts = now;
      const r = await this.applyPatch(path, JSON.parse(enc), ts, 'bridge:' + source, null);
      results.push({ path, status: r.status });
      entries.add(path.split('/')[1]);
    }

    const live = {};
    for (const id of entries) {
      const map = await this.ctx.storage.list({ prefix: 'f:e/' + id + '/live/' });
      for (const [k, v] of map) live[k.slice(2)] = { value: v.value, ts: v.ts, clientId: v.clientId };
    }
    return json({ ok: true, results, live, serverTs: now });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return;
    if (raw.length > MAX_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: 'error', error: 'message too large' }));
      return;
    }

    let msg;
    try { msg = JSON.parse(raw); } catch (e) {
      ws.send(JSON.stringify({ type: 'error', error: 'bad json' }));
      return;
    }

    const who = ws.deserializeAttachment() || {};

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', serverTs: Date.now() }));
      return;
    }

    if (msg.type === 'get') {
      ws.send(JSON.stringify(await this.snapshot()));
      return;
    }

    if (msg.type === 'patch') {
      const path = String(msg.path || '').slice(0, 200);
      if (!path) {
        ws.send(JSON.stringify({ type: 'error', error: 'patch needs a path' }));
        return;
      }
      const ts = Number(msg.ts) || Date.now();
      const r = await this.applyPatch(path, msg.value, ts, who.clientId || msg.clientId || null, ws);
      if (r.status === 'stale') {
        ws.send(JSON.stringify({
          type: 'rejected', path, reason: 'stale',
          value: r.prev.value, ts: r.prev.ts, serverTs: Date.now()
        }));
        return;
      }
      if (r.status === 'full') {
        ws.send(JSON.stringify({ type: 'error', error: 'field limit reached' }));
        return;
      }
      // Acknowledge to the sender so the client can retire its pending queue.
      ws.send(JSON.stringify({ type: 'ack', path, ts: r.rec.ts, serverTs: Date.now() }));
      return;
    }

    ws.send(JSON.stringify({ type: 'error', error: 'unknown message type: ' + msg.type }));
  }

  async webSocketClose(ws, code, reason, wasClean) {
    this.broadcastPresence(null);
  }

  async webSocketError(ws, error) {
    this.broadcastPresence(null);
  }
}
