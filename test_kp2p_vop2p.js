'use strict';
// node --test test_kp2p_vop2p.js
// Runs kp2p.js sessions in-process against a local mock KP2P (WebSocket-over-TCP) camera.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const kp2p = require('./kp2p.js');

const {
  buildVop2pCmd, buildVop2pFrame, encodeTalkFrame, parseTalkFrame, isAdtsFrame,
  countAdtsFrames, buildAacSilenceFrame, startClient, constants: C,
} = kp2p;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs = 3000, what = 'condition') {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(10);
  }
}

// --- test-local ADTS builder (independent from kp2p.js) ---
const AUDIO_MARK = 0xa5;
function adtsFrame(payloadLen = 20, mark = AUDIO_MARK) {
  const len = 7 + payloadLen;
  const h = Buffer.from([0xff, 0xf1, 0x6c, 0x40 | ((len >> 11) & 3), (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc]);
  return Buffer.concat([h, Buffer.alloc(payloadLen, mark)]);
}
const SILENCE = buildAacSilenceFrame();

function splitAdts(buf) {
  const out = [];
  let off = 0;
  while (off + 7 <= buf.length) {
    assert.ok(isAdtsFrame(buf.subarray(off)), `ADTS sync at ${off}`);
    const flen = ((buf[off + 3] & 3) << 11) | (buf[off + 4] << 3) | (buf[off + 5] >> 5);
    out.push(buf.subarray(off, off + flen));
    off += flen;
  }
  return out;
}

const VIDEO_IDR = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x01, 0x02, 0x03]);
const VIDEO_P = Buffer.from([0, 0, 0, 1, 0x02, 0x01, 0xd0, 0x04, 0x05]);

function mediaPacket({ frameType, codec, f40, f44, f48, data, narf = false }) {
  const hdr = Buffer.alloc(64);
  hdr.writeUInt32LE(C.FRAME_MARF, 0);
  hdr.writeUInt32LE(C.FRAME_VERSION, 4);
  hdr.writeUInt32LE(0, 8);
  hdr.writeUInt32LE(data.length, 12);
  hdr.writeBigUInt64LE(BigInt(Date.now()), 16);
  hdr.writeUInt32LE(frameType, 24);
  hdr.writeUInt32LE(0, 28);
  hdr.write(codec, 32, 'latin1');
  hdr.writeUInt32LE(f40, 40);
  hdr.writeUInt32LE(f44, 44);
  hdr.writeUInt32LE(f48, 48);
  if (frameType === 0) hdr.writeUInt32LE(0x40000000, 52);
  const body = Buffer.concat([hdr, data]);
  if (!narf) return body;
  const pre = Buffer.alloc(40);
  pre.writeUInt32LE(C.FRAME_NARF, 0);
  return Buffer.concat([pre, body]);
}

// --- mock KP2P camera ---
function startMockCamera({ vopResult = 0, mediaIntervalMs = 25 } = {}) {
  const events = []; // { kind: 'vopCmd'|'vopFrame', t, ... }
  const sockets = new Set();
  let audioSeq = 0;

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let rx = Buffer.alloc(0);
    let upgraded = false;
    let media = null;

    const sendWs = (buf) => {
      if (sock.destroyed) return;
      let hdr;
      if (buf.length < 126) hdr = Buffer.from([0x82, buf.length]);
      else if (buf.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(buf.length, 2); }
      else { hdr = Buffer.alloc(10); hdr[0] = 0x82; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(buf.length), 2); }
      sock.write(Buffer.concat([hdr, buf]));
    };
    const sendIot = (cmd, body, errCode = 0) => {
      const h = Buffer.alloc(32);
      C.IOT_TAG.copy(h, 0);
      h.writeUInt32LE(cmd, 4);
      h.writeInt32LE(errCode, 24);
      h.writeUInt32LE(body.length, 28);
      sendWs(Buffer.concat([h, body]));
    };
    const sendApi = (cmd, result, payload) => {
      const h = Buffer.alloc(24);
      h.writeUInt32LE(C.API_TAG, 0);
      h.writeUInt32LE(1, 4);
      h.writeUInt32LE(cmd, 12);
      h.writeInt32LE(result, 16);
      h.writeUInt32LE(payload.length, 20);
      sendIot(C.IOT_CMD.DATA, Buffer.concat([h, payload]));
    };
    const startMedia = () => {
      let n = 0;
      media = setInterval(() => {
        const video = n % 50 === 0 ? VIDEO_IDR : VIDEO_P;
        sendIot(C.IOT_CMD.DATA, mediaPacket({ frameType: n % 50 === 0 ? 1 : 2, codec: 'H265', f40: 15, f44: 2560, f48: 1440, data: video }));
        audioSeq += 1;
        sendIot(C.IOT_CMD.DATA, mediaPacket({
          frameType: 0, codec: 'AAC1', f40: 8000, f44: 16, f48: 1, data: adtsFrame(20), narf: audioSeq % 2 === 0,
        }));
        n += 1;
      }, mediaIntervalMs);
    };

    const onMessage = (msg) => {
      if (msg.length >= 16 && msg.subarray(0, 16).equals(C.ARQ_HELLO)) return sendWs(Buffer.concat([C.ARQ_ACK, Buffer.alloc(4)]));
      if (msg.subarray(0, 4).equals(C.ARQ_TAG)) return undefined;
      if (msg.length < 32 || !msg.subarray(0, 4).equals(C.IOT_TAG)) return undefined;
      const cmd = msg.readUInt32LE(4);
      const body = msg.subarray(32);
      if (cmd === C.IOT_CMD.OPEN_REQ) return sendIot(C.IOT_CMD.OPEN_RES, Buffer.alloc(8));
      if (cmd === C.IOT_CMD.PING) return sendIot(C.IOT_CMD.PONG, Buffer.alloc(96));
      if (cmd !== C.IOT_CMD.DATA && cmd !== C.IOT_CMD.DATA_PRIOR) return undefined;
      const tag = body.readUInt32LE(0);
      if (tag === C.API_TAG) {
        const api = body.readUInt32LE(12);
        const payload = body.subarray(24);
        if (api === C.API_CMD.AUTH3_REQ) return sendApi(C.API_CMD.AUTH3_RSP, 0, Buffer.alloc(1024));
        if (api === C.API_CMD.AUTH_REQ) return sendApi(C.API_CMD.AUTH_RSP, 0, Buffer.alloc(4));
        if (api === C.API_CMD.LIVE_REQ) { sendApi(C.API_CMD.LIVE_RSP, 0, Buffer.alloc(44)); return startMedia(); }
        if (api === C.API_CMD.VOP2P_REQ) {
          assert.equal(payload.length, 8);
          events.push({ kind: 'vopCmd', t: Date.now(), vop: payload.readUInt32LE(0), ch: payload.readUInt32LE(4), iotCmd: cmd });
          return sendApi(C.API_CMD.VOP2P_RSP, vopResult, Buffer.alloc(8));
        }
        return undefined;
      }
      if (tag === C.FRAME_MARF && body.readUInt32LE(8) === C.FRAME_HEAD_TYPE_VOP2P) {
        events.push({ kind: 'vopFrame', t: Date.now(), iotCmd: cmd, raw: Buffer.from(body) });
      }
      return undefined;
    };

    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      if (!upgraded) {
        const end = rx.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = rx.subarray(0, end).toString('latin1');
        rx = rx.subarray(end + 4);
        const key = /Sec-WebSocket-Key: (.+)/.exec(head)[1].trim();
        const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        upgraded = true;
      }
      while (rx.length >= 2) {
        let len = rx[1] & 0x7f;
        let pos = 2;
        if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); pos = 4; }
        else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); pos = 10; }
        if (rx.length < pos + 4 + len) return;
        const mask = rx.subarray(pos, pos + 4);
        const payload = Buffer.from(rx.subarray(pos + 4, pos + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        const opcode = rx[0] & 0x0f;
        rx = rx.subarray(pos + 4 + len);
        if (opcode === 0x8) { sock.end(); return; }
        if (opcode === 0x2) onMessage(payload);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => { if (media) clearInterval(media); sockets.delete(sock); });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      events,
      vopCmds: () => events.filter((e) => e.kind === 'vopCmd'),
      vopFrames: () => events.filter((e) => e.kind === 'vopFrame'),
      close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    }));
  });
}

// --- talk socket client ---
function talkClient(sockPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    const msgs = [];
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        msgs.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    sock.on('error', () => {});
    sock.once('connect', () => resolve({
      sock,
      msgs,
      send: (type, payload) => sock.write(encodeTalkFrame(type, payload)),
      call: (args = {}) => sock.write(encodeTalkFrame(C.TALK_TYPE.CALL, args)),
      audio: (buf) => sock.write(encodeTalkFrame(C.TALK_TYPE.AUDIO, buf)),
      hangup: () => sock.write(encodeTalkFrame(C.TALK_TYPE.HANGUP)),
      status: () => sock.write(encodeTalkFrame(C.TALK_TYPE.STATUS)),
      next: (pred, ms = 3000) => waitFor(() => {
        const idx = msgs.findIndex(pred);
        return idx === -1 ? null : msgs.splice(idx, 1)[0];
      }, ms, 'talk reply'),
    }));
    sock.once('error', reject);
  });
}

// --- session fixture ---
async function startSession(t, extra = {}, mockOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp2p-'));
  const cam = await startMockCamera(mockOpts);
  const passfile = path.join(dir, 'pass');
  fs.writeFileSync(passfile, '123456\n', { mode: 0o600 });
  const logs = [];
  const opts = {
    host: '127.0.0.1',
    port: String(cam.port),
    user: 'admin',
    passfile,
    eseeid: '1234567890',
    ch: '0',
    stream: '0',
    out: path.join(dir, 'video.h265'),
    ...extra,
  };
  for (const k of Object.keys(opts)) if (typeof opts[k] === 'function') opts[k] = opts[k](dir);
  const client = await startClient(opts, { log: (m) => logs.push(m), exit: () => {} });
  t.after(async () => {
    client.shutdown(0);
    await client.exited;
    await cam.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitFor(() => client.stats().frameCount > 0 && client.stats().liveReady, 5000, 'live video');
  return { client, cam, dir, opts, logs };
}

// ---------------------------------------------------------------------------

test('pure helpers: VOP2P cmd/frame layout, talk framing, ADTS', () => {
  assert.deepEqual([...buildVop2pCmd(1, 0)], [1, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...buildVop2pCmd(2, 0)], [2, 0, 0, 0, 0, 0, 0, 0]);

  const alaw = Buffer.alloc(160, 0x55);
  const f = buildVop2pFrame(alaw, 1234567890123, 0);
  assert.equal(f.length, 64 + 160);
  assert.equal(f.readUInt32LE(0), 0x4652414d);
  assert.equal(f.readUInt32LE(4), 0x01000000);
  assert.equal(f.readUInt32LE(8), 2);
  assert.equal(f.readUInt32LE(12), 160);
  assert.equal(f.readBigUInt64LE(16), 1234567890123n);
  assert.equal(f.readUInt32LE(24), 0);
  assert.equal(f.readUInt32LE(28), 0);
  assert.deepEqual([...f.subarray(32, 40)], [...Buffer.from('G711A\0\0\0', 'latin1')]);
  assert.equal(f.readUInt32LE(40), 8000);
  assert.equal(f.readUInt32LE(44), 16);
  assert.equal(f.readUInt32LE(48), 1);
  assert.equal(f.readUInt32LE(52), 0x40000000);
  assert.equal(f.readUInt32LE(56), 0);
  assert.equal(f.readUInt32LE(60), 0);
  assert.ok(f.subarray(64).equals(alaw));

  const enc = encodeTalkFrame(C.TALK_TYPE.CALL, { priority: 'tts', timeout_s: 5 });
  assert.equal(parseTalkFrame(enc.subarray(0, 3)), null);
  assert.equal(parseTalkFrame(enc.subarray(0, enc.length - 1)), null);
  const p = parseTalkFrame(Buffer.concat([enc, Buffer.from([0x03])]));
  assert.equal(p.type, 1);
  assert.equal(p.size, enc.length);
  assert.deepEqual(JSON.parse(p.payload), { priority: 'tts', timeout_s: 5 });
  assert.throws(() => parseTalkFrame(Buffer.from([0x09, 0, 0, 0, 0])), /unknown talk frame type/);
  assert.throws(() => parseTalkFrame(Buffer.from([0x02, 0x7f, 0, 0, 0])), /too large/);

  assert.ok(isAdtsFrame(adtsFrame()));
  assert.ok(!isAdtsFrame(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c])));
  assert.equal(countAdtsFrames(Buffer.concat([adtsFrame(10), adtsFrame(30), adtsFrame(5)])), 3);
  assert.equal(SILENCE.toString('hex'), 'fff16c40017ffc01402007'); // 11 B AAC-LC 8 kHz mono silence
});

test('ADTS audio demux to --audio-out, ducked to silence during talkback', async (t) => {
  const { client, dir, opts } = await startSession(t, {
    'audio-out': (d) => path.join(d, 'audio.aac'),
    'talk-sock': (d) => path.join(d, 'talk.sock'),
  });
  const audioPath = opts['audio-out'];

  await waitFor(() => fs.existsSync(audioPath) && fs.statSync(audioPath).size >= 27 * 8, 3000, 'camera audio');
  const before = splitAdts(fs.readFileSync(audioPath));
  assert.ok(before.length >= 8);
  for (const fr of before) assert.ok(fr.equals(adtsFrame(20)), 'pre-talk audio is the camera ADTS frame, byte-exact');

  // video sink got only Annex-B video, never audio bytes
  const video = fs.readFileSync(opts.out);
  assert.ok(video.subarray(0, VIDEO_IDR.length).equals(VIDEO_IDR));
  assert.equal(video.indexOf(Buffer.from([0xff, 0xf1])), -1);

  const tc = await talkClient(path.join(dir, 'talk.sock'));
  tc.call({ priority: 'normal' });
  const ack = await tc.next((m) => m.event === 'call');
  assert.equal(ack.ok, true);
  assert.equal(ack.state, 'talking');

  const mark = fs.statSync(audioPath).size;
  await sleep(300);
  const during = splitAdts(fs.readFileSync(audioPath).subarray(mark));
  assert.ok(during.length >= 5, `expected ducked frames, got ${during.length}`);
  for (const fr of during) assert.ok(fr.equals(SILENCE), 'camera audio muted while talking');
  assert.ok(client.stats().audio.ducked >= 5);
  const videoBefore = client.stats().frameCount;

  tc.hangup();
  const bye = await tc.next((m) => m.event === 'hangup');
  assert.equal(bye.reason, 'client');
  await sleep(C.DUCK_TAIL_MS + 100);
  const mark2 = fs.statSync(audioPath).size;
  await sleep(250);
  const after = splitAdts(fs.readFileSync(audioPath).subarray(mark2));
  assert.ok(after.length >= 5);
  for (const fr of after) assert.ok(fr.equals(adtsFrame(20)), 'camera audio restored after hangup');
  assert.ok(client.stats().frameCount > videoBefore, 'video kept streaming through talkback');
  tc.sock.destroy();
});

test('--audio-out FIFO: reader loss (EPIPE) and reopen never interrupt video', async (t) => {
  const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'kp2p-fifo-'));
  t.after(() => fs.rmSync(dir0, { recursive: true, force: true }));
  const fifo = path.join(dir0, 'a.fifo');
  execFileSync('mkfifo', [fifo]);
  const { client } = await startSession(t, { 'audio-out': fifo });

  const readSome = async (minBytes) => {
    const rs = fs.createReadStream(fifo);
    const chunks = [];
    let total = 0;
    rs.on('data', (c) => { chunks.push(c); total += c.length; });
    await waitFor(() => total >= minBytes, 4000, 'fifo audio');
    rs.destroy();
    return Buffer.concat(chunks);
  };

  const first = await readSome(27 * 4);
  assert.ok(isAdtsFrame(first));
  const v1 = client.stats().frameCount;
  await sleep(700); // writer hits EPIPE, retries with ENXIO while nobody reads
  assert.ok(client.stats().frameCount > v1, 'video continues without an audio reader');
  const second = await readSome(27 * 4);
  assert.ok(isAdtsFrame(second));
  assert.ok(client.audioOut.stats.reopens >= 1);
});

test('VOP2P: CALL -> cmd61 ack -> paced MARF headType=2 packets -> HANGUP on disconnect', async (t) => {
  const { dir, cam } = await startSession(t, { 'talk-sock': (d) => path.join(d, 'talk.sock') });
  const tc = await talkClient(path.join(dir, 'talk.sock'));

  tc.call({});
  const ack = await tc.next((m) => m.event === 'call');
  assert.deepEqual([ack.ok, ack.state, ack.frame_ms, ack.floor_s], [true, 'talking', 20, 60]);
  const calls = cam.vopCmds();
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].vop, calls[0].ch, calls[0].iotCmd], [1, 0, C.IOT_CMD.DATA]);

  const pcm = Buffer.alloc(1000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i & 0xff;
  tc.audio(pcm.subarray(0, 300));
  tc.audio(pcm.subarray(300));
  await waitFor(() => cam.vopFrames().length >= 6, 2000, '6 paced frames');
  await sleep(60);
  assert.equal(cam.vopFrames().length, 6, '40 B remainder waits for more audio while the client is live');

  tc.status();
  const st = await tc.next((m) => m.event === 'status');
  assert.deepEqual([st.state, st.holder, st.queued_ms], ['talking', true, 5]);

  tc.sock.destroy(); // abrupt client disconnect
  await waitFor(() => cam.vopCmds().length === 2, 2000, 'auto HANGUP');
  const hang = cam.vopCmds()[1];
  assert.equal(hang.vop, 2);

  const frames = cam.vopFrames();
  assert.equal(frames.length, 7, 'remainder flushed (padded) before HANGUP');
  assert.ok(frames.every((f) => f.t <= hang.t));
  const payloads = [];
  let prevTs = -1n;
  for (const f of frames) {
    const r = f.raw;
    assert.equal(f.iotCmd, C.IOT_CMD.DATA);
    assert.equal(r.readUInt32LE(0), 0x4652414d);
    assert.equal(r.readUInt32LE(4), 0x01000000);
    assert.equal(r.readUInt32LE(8), 2);
    assert.equal(r.readUInt32LE(12), 160);
    assert.equal(r.length, 64 + 160);
    assert.equal(r.subarray(32, 37).toString('latin1'), 'G711A');
    assert.deepEqual([r.readUInt32LE(40), r.readUInt32LE(44), r.readUInt32LE(48), r.readFloatLE(52)], [8000, 16, 1, 2]);
    const ts = r.readBigUInt64LE(16);
    assert.ok(ts > prevTs, 'timestamps strictly increase');
    if (prevTs >= 0n && payloads.length < 6) assert.equal(ts - prevTs, 20n);
    prevTs = ts;
    payloads.push(r.subarray(64));
  }
  const sent = Buffer.concat(payloads);
  assert.ok(sent.subarray(0, 1000).equals(pcm));
  assert.ok(sent.subarray(1000).equals(Buffer.alloc(120, C.ALAW_SILENCE)));
  // pacing: 6 frames of 20 ms must span >= ~100 ms on the wire (not a burst)
  assert.ok(frames[5].t - frames[0].t >= 80, `paced span ${frames[5].t - frames[0].t} ms`);
});

test('talk mutex: BUSY, TTS preemption (40 ms frames), floor timeout auto-hangup', async (t) => {
  const { dir, cam } = await startSession(t, {
    'talk-sock': (d) => path.join(d, 'talk.sock'),
    'talk-frame-ms': '40',
  });
  const sockPath = path.join(dir, 'talk.sock');
  const a = await talkClient(sockPath);
  const b = await talkClient(sockPath);
  const tts = await talkClient(sockPath);
  const tts2 = await talkClient(sockPath);
  t.after(() => { for (const c of [a, b, tts, tts2]) c.sock.destroy(); });

  a.call({ priority: 'normal', timeout_s: 999 });
  const aAck = await a.next((m) => m.event === 'call');
  assert.equal(aAck.ok, true);
  assert.equal(aAck.floor_s, 60, 'floor clamped to 60 s max');

  b.call({ priority: 'normal' });
  const busy = await b.next((m) => m.error === 'BUSY');
  assert.deepEqual([busy.ok, busy.holder_priority], [false, 'normal']);
  b.audio(Buffer.alloc(320));
  assert.equal((await b.next((m) => m.error)).error, 'NO_FLOOR');

  tts.call({ priority: 'tts', timeout_s: 0.5 });
  const tAck = await tts.next((m) => m.event === 'call');
  assert.deepEqual([tAck.ok, tAck.preempted, tAck.priority, tAck.frame_ms], [true, true, 'tts', 40]);
  const pre = await a.next((m) => m.event === 'preempted');
  assert.deepEqual([pre.ok, pre.by], [false, 'tts']);
  assert.equal(cam.vopCmds().length, 1, 'preemption reuses the open camera call');

  a.audio(Buffer.alloc(320, 0x11));
  assert.equal((await a.next((m) => m.error)).error, 'NO_FLOOR');

  tts2.call({ priority: 'tts' });
  assert.equal((await tts2.next((m) => m.error)).error, 'BUSY', 'tts does not preempt tts');

  const framesBefore = cam.vopFrames().length;
  tts.audio(Buffer.alloc(640, 0x22));
  await waitFor(() => cam.vopFrames().length >= framesBefore + 2, 2000, 'tts frames');
  const ttsFrames = cam.vopFrames().slice(framesBefore);
  for (const f of ttsFrames) {
    assert.equal(f.raw.readUInt32LE(12), 320);
    assert.ok(f.raw.subarray(64).equals(Buffer.alloc(320, 0x22)), 'only the TTS talker audio is sent');
  }

  const t0 = Date.now();
  const bye = await tts.next((m) => m.event === 'hangup', 2000);
  assert.equal(bye.reason, 'timeout');
  assert.ok(Date.now() - t0 < 900);
  await waitFor(() => cam.vopCmds().length === 2, 1000, 'timeout HANGUP');
  assert.equal(cam.vopCmds()[1].vop, 2);

  b.status();
  const st = await b.next((m) => m.event === 'status');
  assert.deepEqual([st.state, st.busy, st.stats.busy, st.stats.preempted, st.stats.timeouts], ['idle', false, 2, 1, 1]);

  b.call({});
  assert.equal((await b.next((m) => m.event === 'call')).ok, true, 'floor free again after timeout');
});

test('CALL rejected by camera releases the floor', async (t) => {
  const { dir, cam } = await startSession(t, { 'talk-sock': (d) => path.join(d, 'talk.sock') }, { vopResult: -1 });
  const tc = await talkClient(path.join(dir, 'talk.sock'));
  t.after(() => tc.sock.destroy());
  tc.call({});
  const r = await tc.next((m) => m.error);
  assert.deepEqual([r.ok, r.error, r.code], [false, 'CALL_REJECTED', -1]);
  tc.status();
  assert.equal((await tc.next((m) => m.event === 'status')).state, 'idle');
  assert.equal(cam.vopFrames().length, 0);
});

test('C90 control helpers: SETUP2 & legacy SETUP payloads for siren and spotlight', () => {
  const { buildSetup2Payload, buildSetupLegacyPayload, buildC90ControlJson, encodeTalkFrame, parseTalkFrame, constants } = kp2p;
  const { TALK_TYPE } = constants;

  const auth = { username: 'admin', password: 'deadbeef00112233445566778899aabb' };
  const siren = buildC90ControlJson('siren', true, 15, auth);
  assert.equal(siren.Version, '2.0.0');
  assert.equal(siren.Method, 'set');
  assert.equal(siren.IPCam.V2['R/SoundManCtrl'].Operate, 'ON');
  assert.equal(siren.Authorization.password, auth.password);

  const sirenOff = buildC90ControlJson('siren', false, 15, auth);
  assert.equal(sirenOff.IPCam.V2['R/SoundManCtrl'].Operate, 'OFF');

  const spot = buildC90ControlJson('spotlight', true, 10, auth);
  assert.equal(spot.IPCam.V2['R/LightManCtrl'].Operate, 'ON');

  const spotOff = buildC90ControlJson('floodlight', false, 10, auth);
  assert.equal(spotOff.IPCam.V2['R/LightManCtrl'].Operate, 'OFF');

  const p2 = buildSetup2Payload(siren);
  const jlen = p2.readUInt32LE(32);
  assert.equal(p2.length, 36 + jlen + 1);
  assert.deepEqual(JSON.parse(p2.subarray(36, 36 + jlen).toString('utf8')), siren);

  const p1 = buildSetupLegacyPayload(spot);
  assert.equal(p1.length, 2052);
  const len1 = p1.readUInt32LE(0);
  assert.deepEqual(JSON.parse(p1.subarray(4, 4 + len1).toString('utf8')), spot);

  const frame = encodeTalkFrame(TALK_TYPE.CONTROL, { action: 'siren', on: true });
  const parsed = parseTalkFrame(frame);
  assert.equal(parsed.type, TALK_TYPE.CONTROL);
  assert.deepEqual(JSON.parse(parsed.payload.toString('utf8')), { action: 'siren', on: true });
});
