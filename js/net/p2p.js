// Match traffic over WebRTC data channels between players' browsers, instead of through Supabase.
//
// Supabase Realtime bills every message it delivers, and match traffic is nearly all of it. Here each
// pair of players in a match opens a WebRTC data channel and game messages go over that, so Supabase
// only carries the two messages per pair that set a connection up.
// - Routes: direct when both networks allow it, otherwise through Cloudflare's TURN relay, which also
//   runs over TLS on port 443 so it gets through school and work Wi-Fi filters. TURN logins come from
//   the turn-credentials Edge Function (supabase/functions/turn-credentials) and are only handed to
//   signed-in players.
// - Fallback: a pair without a working channel (TURN not set up, WebRTC blocked, someone on an older
//   version of the game) keeps using the Supabase room exactly as before. A message sent both ways lists
//   who already got it directly (realtime.js skips it for them), so nobody handles one twice.
// - The player with the lower id makes the offer, so two offers never cross. Offers and answers carry
//   all their network candidates at once (no trickle ICE), to keep the setup to two messages.
// MeshRoom has the same interface as Room, so the game doesn't know which way a message travelled.
import { Room } from './realtime.js';

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const GATHER_MS = 2500;    // longest wait for network candidates before sending an offer or answer
const CONNECT_MS = 12000;  // a channel that isn't open by then has failed
const RETRIES = 2;         // new attempts for a pair after a failure, before it stays on Supabase
const MAX_DIRECT = 60000;  // bigger messages (full snapshots) go through the room
const HEARD_MS = 15000;    // someone heard from on the room this recently counts as in the match

export const p2pSupported = () => typeof RTCPeerConnection !== 'undefined';

// ICE servers: Cloudflare's STUN and TURN from the Edge Function, or plain STUN without it.
// status: 'turn' (relay logins in hand), 'signedout' (relay logins are for signed-in players) or 'error'.
let ice = null;
async function iceServers(sb, fresh = false) {
  if (ice && !fresh && Date.now() < ice.until) return ice.servers;
  let servers = STUN, until = Date.now() + 5 * 60 * 1000, status = 'error'; // no TURN: ask again in 5 minutes
  try {
    const { data } = await sb.auth.getSession();
    if (!data?.session) status = 'signedout';
    else {
      const timeout = new Promise((resolve) => setTimeout(() => resolve({ error: 'timeout' }), 5000));
      const res = await Promise.race([sb.functions.invoke('turn-credentials', { body: {} }), timeout]);
      const list = res?.data?.iceServers;
      if (!res.error && Array.isArray(list) && list.length) {
        servers = list;
        status = 'turn';
        until = Date.now() + Math.max(60, (res.data.ttl || 3600) / 2) * 1000; // refresh at half its life
      }
    }
  } catch { /* plain STUN */ }
  ice = { servers, until, status };
  return servers;
}

// ───────── Settings → Test connection ─────────
// A browser can't try a direct connection without another player, so the test checks what one needs:
// whether this network lets the game reach the STUN servers (the outside address direct connections are
// made with), and whether a real connection through the TURN relay works, by connecting this browser to
// itself through it. Resolves { direct, relay, relayMs, relayVia, verdict } where relay is 'works',
// 'blocked', 'signedout' or 'unavailable' and verdict is 'direct', 'relay' or 'server'.
export async function testConnection(sb) {
  if (!p2pSupported()) return { direct: false, relay: 'unavailable', verdict: 'server', noWebRTC: true };
  const servers = await iceServers(sb, true), status = ice.status;
  const types = await candidateTypes(servers);
  const direct = types.has('srflx') || types.has('prflx');
  let relay = status === 'turn' ? 'blocked' : status === 'signedout' ? 'signedout' : 'unavailable', relayMs = null, relayVia = null;
  if (status === 'turn') {
    const r = await relayLoopback(servers);
    if (r) { relay = 'works'; relayMs = r.ms; relayVia = r.via; }
  }
  return { direct, relay, relayMs, relayVia, verdict: direct ? 'direct' : relay === 'works' ? 'relay' : 'server' };
}

async function candidateTypes(servers) {
  const pc = new RTCPeerConnection({ iceServers: servers }), types = new Set();
  pc.onicecandidate = (e) => {
    const c = e.candidate;
    if (c) types.add(c.type || (/ typ (\w+)/.exec(c.candidate) || [])[1]);
  };
  try {
    pc.createDataChannel('t');
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc, 5000);
  } catch { /* whatever was found */ }
  pc.close();
  return types;
}

// Two connections in this page, allowed to use only the relay. Resolves { ms, via } or null.
async function relayLoopback(servers) {
  const cfg = { iceServers: servers, iceTransportPolicy: 'relay' };
  const a = new RTCPeerConnection(cfg), b = new RTCPeerConnection(cfg);
  a.onicecandidate = (e) => { if (e.candidate) b.addIceCandidate(e.candidate).catch(() => null); };
  b.onicecandidate = (e) => { if (e.candidate) a.addIceCandidate(e.candidate).catch(() => null); };
  b.ondatachannel = (e) => { e.channel.onmessage = (m) => e.channel.send(m.data); }; // echo
  const dc = a.createDataChannel('t');
  try {
    const opened = new Promise((resolve, reject) => { dc.onopen = resolve; setTimeout(() => reject(new Error('timeout')), 10000); });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
    await opened;
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      await new Promise((resolve, reject) => { dc.onmessage = resolve; dc.send('ping'); setTimeout(() => reject(new Error('timeout')), 5000); });
      times.push(performance.now() - t0);
    }
    let via = null;
    const stats = await a.getStats();
    stats.forEach((s) => { if (s.type === 'local-candidate' && s.candidateType === 'relay' && s.relayProtocol) via ||= s.relayProtocol; });
    return { ms: Math.round(Math.min(...times)), via };
  } catch { return null; } finally { a.close(); b.close(); }
}

function gathered(pc, ms = GATHER_MS) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

const desc = (d) => ({ type: d.type, sdp: d.sdp });

export class MeshRoom {
  constructor(sb, name, me, presence = {}) {
    this.sb = sb;
    this.me = me;
    this.room = new Room(sb, name, me, presence);
    this.peers = new Map(); // id → { id, n, pc, dc, route, tries, timer, dead, failed }
    this.heard = new Map(); // id → when a room message last came from them
    this.closed = false;
  }

  get name() { return this.room.name; }
  on(e, fn) { this.room.on(e, fn); }
  onLeave(fn) { this.room.onLeave(fn); }
  onJoin(fn) { this.room.onJoin(fn); }
  onSync(fn) { this.room.onSync(fn); }
  members() { return this.room.members(); }
  track(extra) { return this.room.track(extra); }

  async connect() {
    this.room.onHeard = (id) => { if (id && id !== this.me.id) this.heard.set(id, Date.now()); };
    this.room.on('rtc', (d, from) => { if (d?.to === this.me.id && from) this.signal(d, from).catch(() => this.fail(this.peers.get(from))); });
    this.room.onSync((list) => this.meet(list));
    this.room.onLeave((id) => { if (!this.members().some((m) => m.id === id)) this.drop(id); });
    await this.room.connect();
    if (p2pSupported()) { iceServers(this.sb); this.meet(this.members()); }
    return this;
  }

  // Sends to everyone: over each open channel, and through the room for anyone without one.
  send(e, d) {
    const msg = JSON.stringify({ e, d }), direct = [];
    if (msg.length <= MAX_DIRECT) {
      for (const p of this.peers.values()) {
        if (p.dc?.readyState !== 'open') continue;
        try { p.dc.send(msg); direct.push(p.id); } catch { /* goes through the room below */ }
      }
    }
    if (!direct.length) return this.room.send(e, d);
    const now = Date.now(), rest = new Set(this.members().map((m) => m.id));
    for (const [id, t] of this.heard) if (now - t < HEARD_MS) rest.add(id);
    rest.delete(this.me.id);
    for (const id of direct) rest.delete(id);
    if (rest.size) this.room.send(e, d, direct);
  }

  leave() {
    this.closed = true;
    for (const p of this.peers.values()) this.close(p);
    this.peers.clear();
    this.room.leave();
  }

  // How this game reaches each other player, for the scoreboard.
  summary() {
    const ids = this.members().map((m) => m.id).filter((id) => id && id !== this.me.id);
    if (!ids.length) return '';
    const n = { direct: 0, relay: 0, server: 0 };
    for (const id of ids) {
      const p = this.peers.get(id);
      n[p?.dc?.readyState === 'open' ? (p.route === 'relay' ? 'relay' : 'direct') : 'server']++;
    }
    return `Connections: ${n.direct} direct · ${n.relay} relay · ${n.server} via server`;
  }

  // ───────── connections ─────────
  meet(list) {
    if (this.closed || !p2pSupported()) return;
    for (const m of list) if (m.id && m.id !== this.me.id && this.me.id < m.id && !this.peers.has(m.id)) this.call(m.id);
  }

  fresh(id) {
    const old = this.peers.get(id);
    if (old) this.close(old);
    const p = { id, n: Math.random().toString(36).slice(2, 10), tries: old?.tries || 0, dead: false };
    p.timer = setTimeout(() => { if (p.dc?.readyState !== 'open') this.fail(p); }, CONNECT_MS);
    this.peers.set(id, p);
    return p;
  }

  async makePc(p) {
    const pc = new RTCPeerConnection({ iceServers: await iceServers(this.sb) });
    if (p.dead) { pc.close(); throw new Error('replaced'); }
    p.pc = pc;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.fail(p); };
    return pc;
  }

  wire(p, dc) {
    p.dc = dc;
    dc.onopen = () => { clearTimeout(p.timer); p.tries = 0; this.findRoute(p); };
    dc.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m && typeof m.e === 'string') this.room.emit(m.e, m.d, p.id);
    };
    dc.onclose = () => this.fail(p);
  }

  async call(id) {
    const p = this.fresh(id);
    try {
      const pc = await this.makePc(p);
      this.wire(p, pc.createDataChannel('m', { ordered: true }));
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (!p.dead) this.room.send('rtc', { to: id, n: p.n, sdp: desc(pc.localDescription) });
    } catch { this.fail(p); }
  }

  async signal(d, from) {
    if (!d.sdp || this.closed || !p2pSupported()) return;
    if (d.sdp.type === 'offer') {
      if (from > this.me.id) return; // only the lower id offers
      const p = this.fresh(from);
      p.n = d.n;
      const pc = await this.makePc(p);
      pc.ondatachannel = (ev) => this.wire(p, ev.channel);
      await pc.setRemoteDescription(d.sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      if (!p.dead) this.room.send('rtc', { to: from, n: d.n, sdp: desc(pc.localDescription) });
    } else if (d.sdp.type === 'answer') {
      const p = this.peers.get(from);
      if (p && !p.dead && p.n === d.n && p.pc?.signalingState === 'have-local-offer') await p.pc.setRemoteDescription(d.sdp);
    }
  }

  // A connection broke or never opened. The offering side tries again a couple of times; after that
  // the pair stays on the Supabase room for the rest of the match.
  fail(p) {
    if (!p || p.dead) return;
    this.close(p);
    if (this.peers.get(p.id) !== p) return;
    const still = !this.closed && this.members().some((m) => m.id === p.id);
    if (still && this.me.id < p.id && p.tries < RETRIES) {
      this.peers.set(p.id, { id: p.id, tries: p.tries + 1, dead: true });
      setTimeout(() => { const q = this.peers.get(p.id); if (!this.closed && q?.dead && !q.failed) this.call(p.id); }, 2000 * (p.tries + 1));
    } else if (still) this.peers.set(p.id, { id: p.id, tries: p.tries, dead: true, failed: true });
    else this.peers.delete(p.id);
  }

  drop(id) {
    const p = this.peers.get(id);
    if (p) this.close(p);
    this.peers.delete(id);
  }

  close(p) {
    p.dead = true;
    clearTimeout(p.timer);
    try { p.dc?.close(); } catch { /* ignore */ }
    try { p.pc?.close(); } catch { /* ignore */ }
  }

  // Direct, or through the TURN relay? Shown on the scoreboard.
  async findRoute(p) {
    try {
      const stats = await p.pc.getStats();
      let pairId = null;
      stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId; });
      let pair = pairId && stats.get(pairId);
      if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = s; });
      const local = pair && stats.get(pair.localCandidateId), remote = pair && stats.get(pair.remoteCandidateId);
      p.route = local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct';
    } catch { p.route = 'direct'; }
  }
}
