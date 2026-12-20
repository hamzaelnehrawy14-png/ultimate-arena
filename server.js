#!/usr/bin/env node
/* ULTIMATE ARENA - Local Wi-Fi host server (no npm packages needed, Node 16+)
   - Serves Ultimate_Arena.html on http://<this-computer-ip>:PORT
   - Runs ONE room, code FIT123: exactly 1 host + 1 guest, everything else is refused.
   - The room code only names the room. The network address is this server's IP. */
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const PORT = +process.env.PORT || 3000, ROOM = 'FIT123', GAME = path.join(__dirname, 'Ultimate_Arena.html');
const room = { host: null, guest: null };           // each: {ws, uid}

/* ---------------- minimal RFC 6455 WebSocket ---------------- */
class WS {
  constructor(sock) { this.s = sock; this.buf = Buffer.alloc(0); this.open = true; this.onmsg = () => {}; this.onclose = () => {};
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    sock.on('close', () => this.end()); sock.on('error', () => this.end());
    sock.setNoDelay(true); this.alive = true;
    this.t = setInterval(() => { if (!this.alive) return this.kill(); this.alive = false; this.frame(0x9, Buffer.alloc(0)); }, 10000); }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const op = b[0] & 15, masked = b[1] & 128; let len = b[1] & 127, o = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); o = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); o = 10; }
      if (len > 1 << 20) return this.kill();
      if (b.length < o + (masked ? 4 : 0) + len) return;
      let p; if (masked) { const m = b.subarray(o, o + 4); p = Buffer.from(b.subarray(o + 4, o + 4 + len)); for (let i = 0; i < len; i++) p[i] ^= m[i & 3]; o += 4 + len; }
      else { p = b.subarray(o, o + len); o += len; }
      this.buf = b.subarray(o); this.alive = true;
      if (op === 1) this.onmsg(p.toString('utf8')); else if (op === 8) return this.kill(); else if (op === 9) this.frame(0xA, p);
    }
  }
  frame(op, p) {
    if (!this.open) return; const n = p.length; let h;
    if (n < 126) h = Buffer.from([0x80 | op, n]); else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
    try { this.s.write(Buffer.concat([h, p])); } catch (e) { this.end(); }
  }
  send(o) { this.frame(1, Buffer.from(JSON.stringify(o))); }
  kill() { try { this.frame(8, Buffer.alloc(0)); this.s.destroy(); } catch (e) {} this.end(); }
  end() { if (!this.open) return; this.open = false; clearInterval(this.t); this.onclose(); }
}

/* ---------------- room logic ---------------- */
const norm = c => String(c == null ? '' : c).replace(/[\s\u200b-\u200d\ufeff]+/g, '').toUpperCase();
const uidOf = u => String(u || '').slice(0, 24), nameOf = n => String(n || '').slice(0, 12);
function drop(role, ws) {                            // a socket left
  const r = room[role]; if (!r || r.ws !== ws) return; room[role] = null;
  if (role === 'host') { const g = room.guest; room.guest = null; if (g) { g.ws.send({ op: 'host_gone' }); g.ws.kill(); } log('host left - room closed'); }
  else { if (room.host) room.host.ws.send({ op: 'peer_gone' }); log('guest left'); }
}
function handle(ws, m) {
  let d; try { d = JSON.parse(m); } catch (e) { return; }
  if (!d || typeof d.op !== 'string') return;
  if (d.op === 'host') {
    if (norm(d.code) !== ROOM) return ws.send({ op: 'err', code: 'INVALID' });
    const u = uidOf(d.uid);
    if (room.host && room.host.uid !== u) return ws.send({ op: 'err', code: 'FULL' });
    if (room.host) { room.host.ws.kill(); }
    room.host = { ws, uid: u, role: 'host' }; ws.role = 'host'; ws.send({ op: 'hosted' }); log('host ready (' + u + ')');
    if (room.guest) { room.guest.ws.send({ op: 'host_gone' }); room.guest.ws.kill(); room.guest = null; }
  } else if (d.op === 'join') {
    if (norm(d.code) !== ROOM) return ws.send({ op: 'err', code: 'INVALID' });
    if (!room.host) return ws.send({ op: 'err', code: 'NO_HOST' });
    const u = uidOf(d.uid);
    if (room.host.uid === u) return ws.send({ op: 'err', code: 'SELF' });
    if (room.guest) { if (room.guest.uid !== u) return ws.send({ op: 'err', code: 'FULL' }); room.guest.ws.kill(); }
    room.guest = { ws, uid: u, role: 'guest' }; ws.role = 'guest'; ws.send({ op: 'joined' });
    room.host.ws.send({ op: 'peer', uid: u, name: nameOf(d.name), inM: !!d.inM }); log('guest joined (' + u + ')');
  } else if (d.op === 'd') {                          // relay game data to the other seat only
    const to = ws.role === 'host' ? room.guest : ws.role === 'guest' ? room.host : null;
    if (to && to.ws.open) to.ws.send({ op: 'd', d: d.d });
  } else if (d.op === 'ping') ws.send({ op: 'pong' });
}
const log = s => console.log(new Date().toLocaleTimeString() + '  ' + s);

/* ---------------- http ---------------- */
const srv = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/' || u === '/index.html' || u === '/Ultimate_Arena.html') {
    fs.readFile(GAME, (e, b) => { if (e) { res.writeHead(500); return res.end('Put Ultimate_Arena.html next to server.js'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(b); });
  } else if (u === '/status') { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify({ ok: 1, host: !!room.host, guest: !!room.guest })); }
  else { res.writeHead(404); res.end('Not found'); }
});
srv.on('upgrade', (req, sock) => {
  const k = req.headers['sec-websocket-key'];
  if (!k || req.url.split('?')[0] !== '/ws') return sock.destroy();
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
    crypto.createHash('sha1').update(k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  const ws = new WS(sock); ws.role = null;
  ws.onmsg = m => handle(ws, m); ws.onclose = () => { if (ws.role) drop(ws.role, ws); };
});
srv.listen(PORT, '0.0.0.0', () => {
  const ips = [].concat(...Object.values(os.networkInterfaces())).filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n  ULTIMATE ARENA - Local Wi-Fi server running (room ' + ROOM + ')\n');
  console.log('  Open this address on BOTH devices (same Wi-Fi):');
  (ips.length ? ips : ['localhost']).forEach(ip => console.log('      http://' + ip + ':' + PORT));
  console.log('\n  Device 1: LOCAL WIFI > HOST MATCH     Device 2: LOCAL WIFI > JOIN MATCH > fit123\n');
});
