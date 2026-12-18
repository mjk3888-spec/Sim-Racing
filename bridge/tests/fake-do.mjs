/* A fake Durable Object runtime: in-memory storage with the same get/put/list
   semantics the worker uses, and fake sockets that record what they are sent.
   Lets the REAL worker/index.js code run under Node with no Cloudflare. */
import worker, { TeamRoom } from '../../worker/index.js';

export class FakeSocket {
  constructor(att) { this.sent = []; this.att = att; }
  send(m) { this.sent.push(JSON.parse(m)); }
  serializeAttachment(a) { this.att = a; }
  deserializeAttachment() { return this.att; }
  last(type) { return [...this.sent].reverse().find(m => m.type === type); }
}

function makeCtx() {
  const data = new Map();
  const sockets = [];
  return {
    data, sockets,
    storage: {
      async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; },
      async put(k, v) { data.set(k, structuredClone(v)); },
      async list({ prefix = '', limit } = {}) {
        const keys = [...data.keys()].filter(k => k.startsWith(prefix)).sort();
        const out = new Map();
        for (const k of keys.slice(0, limit || keys.length)) out.set(k, structuredClone(data.get(k)));
        return out;
      }
    },
    acceptWebSocket(ws) { sockets.push(ws); },
    getWebSockets() { return sockets; }
  };
}

export function makeEnv() {
  const rooms = new Map();
  return {
    rooms,
    TEAM: {
      idFromName(n) { return n; },
      get(id) {
        if (!rooms.has(id)) rooms.set(id, new TeamRoom(makeCtx(), {}));
        return rooms.get(id);
      }
    }
  };
}

/* Join a fake app socket to a room, as the WebSocket upgrade would. */
export function joinSocket(env, key, clientId = 'app1') {
  const room = env.TEAM.get(key);
  const ws = new FakeSocket({ clientId, name: 'Phone', since: Date.now() });
  room.ctx.acceptWebSocket(ws);
  return { room, ws };
}

export { worker };
