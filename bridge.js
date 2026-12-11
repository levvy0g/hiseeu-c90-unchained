#!/usr/bin/env node
// Multi-camera HTTP MPEG-TS + 48 kHz AAC bridge and siren/spotlight control relay for go2rtc / Frigate.
// - Probes TCP :10000 every 2s before spawning kp2p.js or ffmpeg (prevents FIFO-blocked ffmpeg leaks while asleep).
// - Keeps video (/<name>.ts) and resampled 48 kHz audio (/<name>.aac) on separate single-input ffmpeg pipelines so
//   neither stream can deadlock the other. go2rtc merges them cleanly into RTSP/WebRTC/MSE.
// - Exposes POST /control/<camera>/(siren|spotlight) and GET /health.
//
// Configuration:
//   Single camera via env vars:
//     C90_NAME=hiseeu_c90 C90_HOST=192.168.1.50 C90_ESEEID=1234567890 C90_PASS_FILE=~/.config/hiseeu/kp2p.pass node bridge.js
//   Or multiple cameras via JSON config file (C90_CONFIG=./cameras.json):
//     [
//       { "name": "front_cam", "host": "192.168.1.50", "eseeid": "1234567890", "passfile": "/path/to/cam1.pass", "audio": true, "talk": true },
//       { "name": "back_cam",  "host": "192.168.1.51", "eseeid": "1234567891", "passfile": "/path/to/cam2.pass", "audio": true, "talk": true }
//     ]
'use strict';

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.HTTP_PORT || 9000);
const BIND = process.env.HTTP_BIND || '127.0.0.1';
const RUN_DIR = process.env.KP2P_RUN_DIR || path.join(os.tmpdir(), 'kp2p-run');
const KP2P_BIN = path.join(__dirname, 'kp2p.js');

fs.mkdirSync(RUN_DIR, { recursive: true });

// Remove stale audio FIFOs left by an unclean exit
for (const f of fs.readdirSync(os.tmpdir())) {
  if (f.startsWith('kp2p_') && f.endsWith('.aac.fifo')) {
    try { fs.unlinkSync(path.join(os.tmpdir(), f)); } catch {}
  }
}

function loadCameras() {
  if (process.env.C90_CONFIG) {
    const raw = JSON.parse(fs.readFileSync(process.env.C90_CONFIG, 'utf8'));
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('C90_CONFIG must be a non-empty JSON array');
    }
    return raw;
  }
  const host = process.env.C90_HOST;
  const eseeid = process.env.C90_ESEEID;
  if (!host || !eseeid) {
    console.error('Set C90_HOST and C90_ESEEID (or C90_CONFIG=/path/to/cameras.json).');
    process.exit(1);
  }
  return [{
    name: process.env.C90_NAME || 'hiseeu_c90',
    host,
    user: process.env.C90_USER || 'admin',
    eseeid,
    passfile: process.env.C90_PASS_FILE || path.join(os.homedir(), '.config', 'hiseeu', 'kp2p.pass'),
    audio: process.env.C90_ENABLE_AUDIO !== '0',
    talk: process.env.C90_ENABLE_TALK !== '0',
    sub: process.env.C90_ENABLE_SUB !== '0',
  }];
}

function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok, errCode) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ ok, errCode });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true, null));
    sock.once('timeout', () => finish(false, 'ETIMEDOUT'));
    sock.once('error', (err) => finish(false, err.code || 'ERR'));
  });
}

class StreamHub {
  constructor(cfg) {
    this.cfg = cfg;
    this.clients = new Set();
    this.audioClients = new Set();
    this.bytesOut = 0;
    this.audioBytesOut = 0;
    this.restarts = 0;
    this.lastDataAt = 0;
    this.reachable = false;
    this.lastProbeErr = null;
    this.runSeq = 0;
    this.stopping = false;
    this.kp2p = null;
    this.ffmpeg = null;
    this.audioFfmpeg = null;
    this.audioFifo = null;
    this.retryTimer = null;
  }

  scheduleStart(delayMs) {
    if (this.stopping) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start();
    }, delayMs);
  }

  async start() {
    if (this.stopping) return;
    const { name, host, user, eseeid, passfile, stream, audio, talkSock } = this.cfg;

    // Probe TCP :10000 before spawning kp2p.js + ffmpeg so sleeping C90s
    // never spawn or leak FIFO-blocked ffmpeg processes.
    const probe = await probeTcp(host, 10000, 1500);
    if (this.stopping) return;
    if (!probe.ok) {
      if (this.reachable || this.lastProbeErr !== probe.errCode) {
        console.log(`[bridge] ${name} (${host}:10000) sleeping/unreachable (${probe.errCode}); polling every 2s`);
      }
      this.reachable = false;
      this.lastProbeErr = probe.errCode;
      this.scheduleStart(2000);
      return;
    }

    this.reachable = true;
    this.lastProbeErr = null;
    const runId = ++this.runSeq;

    const kpArgs = [
      KP2P_BIN,
      '--host', host,
      '--user', user || 'admin',
      '--passfile', passfile,
      '--eseeid', String(eseeid),
      '--ch', '0',
      '--stream', String(stream),
      '--out', '-',
    ];

    let audioFifoPath = null;
    if (audio) {
      audioFifoPath = path.join(os.tmpdir(), `kp2p_${name}.${runId}.aac.fifo`);
      try { fs.unlinkSync(audioFifoPath); } catch {}
      execFileSync('mkfifo', ['-m', '600', audioFifoPath]);
      kpArgs.push('--audio-out', audioFifoPath);
    }
    this.audioFifo = audioFifoPath;

    if (talkSock) {
      try { fs.unlinkSync(talkSock); } catch {}
      kpArgs.push('--talk-sock', talkSock);
    }

    const ffArgs = [
      '-hide_banner', '-loglevel', 'warning',
      '-fflags', '+nobuffer+genpts',
      '-flags', 'low_delay',
      '-probesize', '65536', '-analyzeduration', '1500000',
      '-use_wallclock_as_timestamps', '1',
      '-f', 'hevc', '-i', 'pipe:0',
      '-c:v', 'copy',
      '-mpegts_flags', '+resend_headers+initial_discontinuity',
      '-flush_packets', '1',
      '-f', 'mpegts', 'pipe:1',
    ];

    console.log(`[bridge] starting ${name} (${host} stream=${stream} audio=${audio} talk=${Boolean(talkSock)})`);
    const kp = spawn(process.execPath, kpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const ff = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.kp2p = kp;
    this.ffmpeg = ff;

    // Resample 8 kHz mono ADTS AAC -> 48 kHz ADTS AAC so Chrome/Safari MSE and Frigate recordings seek cleanly.
    let aff = null;
    if (audioFifoPath) {
      aff = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'warning',
        '-f', 'aac', '-i', audioFifoPath,
        '-c:a', 'aac', '-ar', '48000', '-ac', '1', '-b:a', '64k',
        '-flush_packets', '1',
        '-f', 'adts', 'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      this.audioFfmpeg = aff;
      aff.stderr.on('data', (d) => process.stderr.write(`[${name}/aff] ${d}`));
      aff.stdout.on('data', (chunk) => {
        this.audioBytesOut += chunk.length;
        for (const res of this.audioClients) {
          if (res.writableEnded || res.destroyed) {
            this.audioClients.delete(res);
            continue;
          }
          if (res.writableLength < 256 * 1024) res.write(chunk);
        }
      });
    } else {
      this.audioFfmpeg = null;
    }

    kp.stdout.pipe(ff.stdin);
    ff.stdin.on('error', () => {});
    kp.stderr.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
    ff.stderr.on('data', (d) => process.stderr.write(`[${name}/ff] ${d}`));

    ff.stdout.on('data', (chunk) => {
      this.bytesOut += chunk.length;
      this.lastDataAt = Date.now();
      for (const res of this.clients) {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
          continue;
        }
        if (res.writableLength < 2 * 1024 * 1024) res.write(chunk);
      }
    });

    let restarted = false;
    const onExit = (who, code) => {
      if (restarted) return;
      restarted = true;
      try { kp.kill('SIGKILL'); } catch {}
      try { ff.kill('SIGKILL'); } catch {}
      try { aff?.kill('SIGKILL'); } catch {}
      if (audioFifoPath) { try { fs.unlinkSync(audioFifoPath); } catch {} }
      if (this.stopping) return;
      this.restarts += 1;
      console.log(`[bridge] ${name} (${who}) exited code=${code}; retrying in 2s`);
      this.scheduleStart(2000);
    };
    kp.on('exit', (code) => onExit('kp2p', code));
    ff.on('exit', (code) => onExit('ffmpeg', code));
  }

  stop() {
    this.stopping = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try { this.kp2p?.kill('SIGKILL'); } catch {}
    try { this.ffmpeg?.kill('SIGKILL'); } catch {}
    try { this.audioFfmpeg?.kill('SIGKILL'); } catch {}
    if (this.audioFifo) { try { fs.unlinkSync(this.audioFifo); } catch {} }
    for (const res of this.clients) { try { res.end(); } catch {} }
    this.clients.clear();
    for (const res of this.audioClients) { try { res.end(); } catch {} }
    this.audioClients.clear();
  }
}

function sendControlOverSock(sockPath, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!sockPath || !fs.existsSync(sockPath)) {
      return reject(Object.assign(new Error('camera control socket not available (sleeping/offline)'), { status: 503 }));
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const frame = Buffer.alloc(5 + body.length);
    frame[0] = 0x05; // TALK_TYPE.CONTROL
    frame.writeUInt32BE(body.length, 1);
    body.copy(frame, 5);

    const sock = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    sock.setTimeout(timeoutMs);
    sock.on('timeout', () => done(Object.assign(new Error('control socket timeout'), { status: 504 })));
    sock.on('error', (err) => done(Object.assign(new Error(`control socket error: ${err.message}`), { status: 503 })));
    sock.on('connect', () => sock.write(frame));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        try { done(null, JSON.parse(buf.slice(0, nl))); }
        catch (err) { done(Object.assign(new Error(`invalid reply: ${err.message}`), { status: 502 })); }
      }
    });
  });
}

const cameras = loadCameras();
const hubs = new Map();
const cameraToSock = new Map();

for (const cam of cameras) {
  const talkSock = cam.talk !== false ? path.join(RUN_DIR, `${cam.name}.sock`) : null;
  if (talkSock) cameraToSock.set(cam.name, talkSock);

  const mainHub = new StreamHub({
    name: cam.name,
    host: cam.host,
    user: cam.user || 'admin',
    eseeid: cam.eseeid,
    passfile: cam.passfile,
    stream: 0,
    audio: cam.audio !== false,
    talkSock,
  });
  hubs.set(cam.name, mainHub);
  mainHub.start();

  if (cam.sub !== false) {
    const subName = `${cam.name}_sub`;
    const subHub = new StreamHub({
      name: subName,
      host: cam.host,
      user: cam.user || 'admin',
      eseeid: cam.eseeid,
      passfile: cam.passfile,
      stream: 1,
      audio: false,
      talkSock: null,
    });
    hubs.set(subName, subHub);
    subHub.start();
  }
}

const server = http.createServer((req, res) => {
  const cleanPath = (req.url || '/').split('?')[0];

  if (req.method === 'POST') {
    const mCtrl = cleanPath.match(/^\/control\/([a-zA-Z0-9_-]+)\/(siren|spotlight|floodlight)$/);
    if (mCtrl) {
      const camId = mCtrl[1];
      const action = mCtrl[2];
      const sockPath = cameraToSock.get(camId);
      if (!sockPath) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `unknown camera ${camId}` }) + '\n');
        return;
      }
      let raw = '';
      req.on('data', (d) => { if (raw.length < 16384) raw += d.toString('utf8'); });
      req.on('end', async () => {
        let parsed = {};
        if (raw.trim()) {
          try { parsed = JSON.parse(raw); } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid JSON body' }) + '\n');
            return;
          }
        }
        const on = parsed.on === undefined ? true : Boolean(parsed.on);
        const durationS = Number(parsed.duration_s || 10);
        try {
          const reply = await sendControlOverSock(sockPath, { action, on, duration_s: durationS });
          res.writeHead(reply.ok ? 200 : 502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ camera: camId, ...reply }) + '\n');
        } catch (err) {
          res.writeHead(err.status || 502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, camera: camId, action, error: err.message }) + '\n');
        }
      });
      return;
    }
  }

  if (cleanPath === '/health') {
    const status = {};
    for (const [name, hub] of hubs) {
      status[name] = {
        live: Date.now() - hub.lastDataAt < 10000,
        reachable: hub.reachable,
        last_probe_err: hub.lastProbeErr,
        bytes_out: hub.bytesOut,
        audio_bytes_out: hub.audioBytesOut,
        clients: hub.clients.size,
        audio_clients: hub.audioClients.size,
        restarts: hub.restarts,
        talk_sock: hub.cfg.talkSock,
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status, null, 2) + '\n');
    return;
  }

  const mAac = cleanPath.match(/^\/([a-zA-Z0-9_-]+)\.aac$/);
  if (mAac && hubs.has(mAac[1])) {
    const hub = hubs.get(mAac[1]);
    res.writeHead(200, {
      'Content-Type': 'audio/aac',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    hub.audioClients.add(res);
    req.on('close', () => hub.audioClients.delete(res));
    return;
  }

  const m = cleanPath.match(/^\/([a-zA-Z0-9_-]+)(?:\.ts)?$/);
  if (!m || !hubs.has(m[1])) {
    res.writeHead(404);
    res.end('not found\n');
    return;
  }

  const hub = hubs.get(m[1]);
  res.writeHead(200, {
    'Content-Type': 'video/mp2t',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();
  hub.clients.add(res);
  req.on('close', () => hub.clients.delete(res));
});

server.listen(PORT, BIND, () => {
  console.log(`[bridge] listening on http://${BIND}:${PORT} (${cameras.length} camera(s))`);
});

function shutdown() {
  server.close();
  for (const hub of hubs.values()) hub.stop();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
