#!/usr/bin/env node
// Standalone local KP2P client for Hiseeu C90 cameras (TCP port 10000, zero cloud).
// Zero npm dependencies (Node.js >= 18). Outputs raw Annex-B H.265/H.264 to stdout or a file.
//
// Usage:
//   node kp2p.js --host 192.168.1.50 --hello
//   node kp2p.js --host 192.168.1.50 --user admin --passfile ~/.config/hiseeu/kp2p.pass --eseeid <10_DIGIT_ID> --ch 0 --stream 0 --seconds 5 --out main.h265
//   node kp2p.js --host 192.168.1.50 --user admin --passfile ~/.config/hiseeu/kp2p.pass --eseeid <10_DIGIT_ID> --ch 0 --stream 1 --out -
//
// Audio + two-way talk (VOP2P) on the same live session:
//   --audio-out <path>        write incoming ADTS AAC camera audio to <path> (regular file or FIFO;
//                             FIFOs are reopened automatically when the reader goes away)
//   --talk-sock <path>        Unix socket for talkback clients (frames: u8 type + u32BE len + payload)
//                               0x01 CALL   JSON {"priority":"normal|tts","timeout_s":N}
//                               0x02 AUDIO  raw G.711 A-law, 8 kHz mono
//                               0x03 HANGUP
//                               0x04 STATUS
//                               0x05 CONTROL JSON {"action":"siren|spotlight","on":true|false,"duration_s":10}
//                             replies are JSON lines: {"ok":true,...}\n
//   --talk-frame-ms <20|40>   outbound VOP2P packet size (160 B / 320 B A-law), default 20
//   --talk-max-s <N>          max talk floor in seconds (capped at 60), default 60
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');

// Wire constants observed on TCP/10000
const ARQ_HELLO = Buffer.from('d9ffcc028c38eed2d199ac6026947fae', 'hex');
const ARQ_ACK = Buffer.from('96d5390d12fcbe8f4790d932ccd849f3', 'hex');
const ARQ_TAG = Buffer.from('cefaeffe', 'hex');
const IOT_TAG = Buffer.from('abbccdde', 'hex');
const API_TAG = 0x4b503250; // "P2PK" (LE)
const FRAME_MARF = 0x4652414d;
const FRAME_NARF = 0x4652414e;
const LEGACY_AES_KEY = Buffer.from('~!JUAN*&Vision-=', 'latin1');
const MONOPOLY_SALT = 'JAE&.^F12';

const IOT_CMD = {
  PING: 17,
  PONG: 18,
  DATA: 19,
  OPEN_REQ: 20,
  OPEN_RES: 21,
  DATA_PRIOR: 43,
};

const API_CMD = {
  AUTH_REQ: 10,
  AUTH_RSP: 11,
  LIVE_REQ: 30,
  LIVE_RSP: 31,
  VOP2P_REQ: 60,
  VOP2P_RSP: 61,
  SETUP_REQ: 80,
  SETUP_RSP: 81,
  AUTH3_REQ: 140,
  AUTH3_RSP: 141,
  SETUP2_REQ: 150,
  SETUP2_RSP: 151,
};

const LIVE_START = 2;
const STALL_LIMIT_MS = 8000;
const CONNECT_TIMEOUT_MS = 20000;
const PING_INTERVAL_MS = 10000;

// VOP2P (two-way audio) constants
const VOP2P = { CALL: 1, HANGUP: 2 };
const FRAME_HEAD_TYPE_MEDIA = 0;
const FRAME_HEAD_TYPE_VOP2P = 2;
const FRAME_VERSION = 0x01000000;
const ALAW_SILENCE = 0xd5;
const ALAW_BYTES_PER_MS = 8; // 8 kHz, 8-bit A-law
const TALK_MAX_MS = 60000;
const TALK_ACK_TIMEOUT_MS = 5000;
const TALK_QUEUE_HIGH = 16000; // 2 s of A-law: pause the talk client above this
const TALK_QUEUE_LOW = 4000; // resume below this
const TALK_QUEUE_HARD_CAP = 240000; // 30 s safety cap (drop oldest)
const TALK_MAX_FRAME_LEN = 65536;
const TALK_TYPE = { CALL: 0x01, AUDIO: 0x02, HANGUP: 0x03, STATUS: 0x04, CONTROL: 0x05 };
const DUCK_TAIL_MS = 400; // keep camera audio muted briefly after hangup (echo tail)

// Incoming audio (--audio-out)
const AAC_FRAME_MS = 128; // 1024 samples @ 8 kHz
const AUDIO_FILL_GAP_MS = 1000; // insert AAC silence when camera audio stalls longer than this
const AUDIO_MAX_BUFFERED = 64 * 1024;
const AUDIO_REOPEN_MS = 500;
// AAC-LC mono raw_data_block: SCE(tag 0, global_gain 160, max_sfb 0, no tools) + END
const AAC_SILENT_SCE = Buffer.from([0x01, 0x40, 0x20, 0x07]);

function log(msg) {
  process.stderr.write(`[c90] ${msg}\n`);
}

function parseCli(argv) {
  const opts = {};
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i++;
    }
  }
  return opts;
}

function readPassword(opts) {
  if (opts.passfile) {
    return Promise.resolve(fs.readFileSync(opts.passfile, 'utf8').replace(/\r?\n$/, ''));
  }
  if (process.env.C90_PASS !== undefined) return Promise.resolve(process.env.C90_PASS);
  return new Promise((resolve) => {
    process.stderr.write('Camera password: ');
    const stdin = process.stdin;
    let buf = '';
    if (stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onInput = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          if (stdin.setRawMode) stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onInput);
          process.stderr.write('\n');
          return resolve(buf);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onInput);
  });
}

function deriveWirePassword(rawPass, eseeid) {
  if (eseeid && rawPass && rawPass.length === 6) {
    return crypto.createHash('md5').update(`${eseeid}${rawPass}${MONOPOLY_SALT}`, 'utf8').digest('hex');
  }
  return rawPass;
}

function encryptLegacyBlock(text) {
  const padded = Buffer.alloc(32);
  Buffer.from(String(text), 'utf8').copy(padded, 0, 0, 31);
  const cipher = crypto.createCipheriv('aes-128-ecb', LEGACY_AES_KEY, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

function buildAuth3Payload(user, pass) {
  const payload = Buffer.alloc(2048);
  Buffer.from(String(user), 'utf8').copy(payload, 0, 0, 1024);
  Buffer.from(String(pass), 'utf8').copy(payload, 1024, 0, 1024);
  return payload;
}

// Raw RFC 6455 binary WebSocket over TCP using Title-Case HTTP Upgrade headers.
// The C90's embedded HTTP parser drops sockets that send lowercase header names.
class TcpWebSocket {
  constructor(host, port, urlPath = '/') {
    this.onOpen = null;
    this.onMessage = null;
    this.onError = null;
    this.onClose = null;
    this._closed = false;
    this._ready = false;
    this._rx = Buffer.alloc(0);
    this._fragments = [];

    const wsKey = crypto.randomBytes(16).toString('base64');
    this._socket = net.createConnection({ host, port }, () => {
      const upgradeReq = [
        `GET ${urlPath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');
      this._socket.write(upgradeReq);
    });
    this._socket.setNoDelay(true);
    this._socket.on('data', (chunk) => this._consume(chunk));
    this._socket.on('error', (err) => {
      if (!this._closed && this.onError) this.onError(err);
    });
    this._socket.on('close', () => {
      if (!this._closed) {
        this._closed = true;
        if (this.onClose) this.onClose();
      }
    });
  }

  _writeFrame(opcode, data) {
    if (this._closed || this._socket.destroyed) return;
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const len = body.length;
    let offset = 2;
    let headerSize = 6;
    if (len >= 126 && len < 65536) headerSize += 2;
    else if (len >= 65536) headerSize += 8;

    const out = Buffer.allocUnsafe(headerSize + len);
    out[0] = 0x80 | (opcode & 0x0f);
    if (len < 126) {
      out[1] = 0x80 | len;
    } else if (len < 65536) {
      out[1] = 0x80 | 126;
      out.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      out[1] = 0x80 | 127;
      out.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }

    const mask = crypto.randomBytes(4);
    mask.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) out[offset + i] = body[i] ^ mask[i & 3];
    this._socket.write(out);
  }

  sendBinary(buf) {
    this._writeFrame(0x2, buf);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    try { this._writeFrame(0x8, Buffer.alloc(0)); } catch {}
    try { this._socket.end(); } catch {}
    try { this._socket.destroy(); } catch {}
  }

  _consume(chunk) {
    this._rx = this._rx.length ? Buffer.concat([this._rx, chunk]) : chunk;

    if (!this._ready) {
      const hdrEnd = this._rx.indexOf('\r\n\r\n');
      if (hdrEnd === -1) return;
      const head = this._rx.subarray(0, hdrEnd).toString('latin1');
      this._rx = this._rx.subarray(hdrEnd + 4);
      if (!/^HTTP\/1\.\d 101\b/i.test(head)) {
        if (this.onError) this.onError(new Error(`Upgrade rejected: ${head.split('\r\n')[0]}`));
        this.close();
        return;
      }
      this._ready = true;
      if (this.onOpen) this.onOpen();
    }

    while (this._rx.length >= 2) {
      const b0 = this._rx[0];
      const b1 = this._rx[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let pos = 2;

      if (payloadLen === 126) {
        if (this._rx.length < pos + 2) return;
        payloadLen = this._rx.readUInt16BE(pos);
        pos += 2;
      } else if (payloadLen === 127) {
        if (this._rx.length < pos + 8) return;
        payloadLen = Number(this._rx.readBigUInt64BE(pos));
        pos += 8;
      }

      let mask = null;
      if (masked) {
        if (this._rx.length < pos + 4) return;
        mask = this._rx.subarray(pos, pos + 4);
        pos += 4;
      }

      if (this._rx.length < pos + payloadLen) return;
      const payload = Buffer.from(this._rx.subarray(pos, pos + payloadLen));
      this._rx = this._rx.subarray(pos + payloadLen);

      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x8) {
        this.close();
        if (this.onClose) this.onClose();
        return;
      }
      if (opcode === 0x9) {
        this._writeFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) continue;

      if (!fin) {
        this._fragments.push(payload);
      } else {
        const msg = this._fragments.length ? Buffer.concat([...this._fragments, payload]) : payload;
        this._fragments = [];
        if (this.onMessage) this.onMessage(msg);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

function buildVop2pCmd(vopCmd, channel = 0) {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(vopCmd >>> 0, 0);
  b.writeUInt32LE(channel >>> 0, 4);
  return b;
}

// MARF headType=2 (PROC_FRAME_HEAD_TYPE_VOP2P) frame carrying G.711 A-law bytes.
function buildVop2pFrame(alaw, timestampMs, channel = 0) {
  const data = Buffer.isBuffer(alaw) ? alaw : Buffer.from(alaw);
  const out = Buffer.alloc(64 + data.length);
  out.writeUInt32LE(FRAME_MARF, 0);
  out.writeUInt32LE(FRAME_VERSION, 4);
  out.writeUInt32LE(FRAME_HEAD_TYPE_VOP2P, 8);
  out.writeUInt32LE(data.length, 12);
  out.writeBigUInt64LE(BigInt(Math.max(0, Math.floor(Number(timestampMs) || 0))), 16);
  out.writeUInt32LE(0, 24); // frameType = audio
  out.writeUInt32LE(channel >>> 0, 28);
  out.write('G711A', 32, 'latin1'); // remaining bytes of the 8-byte field stay \0
  out.writeUInt32LE(8000, 40); // sample_rate
  out.writeUInt32LE(16, 44); // sample_width
  out.writeUInt32LE(1, 48); // channels
  out.writeFloatLE(2.0, 52); // compress_ratio (0x40000000)
  data.copy(out, 64);
  return out;
}

function buildSetup2Payload(jsonObj) {
  const txt = typeof jsonObj === 'string' ? jsonObj : JSON.stringify(jsonObj);
  const raw = Buffer.from(txt, 'utf8');
  const out = Buffer.alloc(36 + raw.length + 1);
  out.writeUInt32LE(raw.length, 32);
  raw.copy(out, 36);
  return out;
}

function buildSetupLegacyPayload(jsonObj) {
  const txt = typeof jsonObj === 'string' ? jsonObj : JSON.stringify(jsonObj);
  const raw = Buffer.from(txt, 'utf8');
  const out = Buffer.alloc(2052);
  out.writeUInt32LE(Math.min(raw.length, 2047), 0);
  raw.copy(out, 4, 0, Math.min(raw.length, 2047));
  return out;
}

function buildC90ControlJson(action, on = true, durationS = 10, auth = null) {
  const enabled = Boolean(on);
  const operate = enabled ? 'ON' : 'OFF';
  const authorization = auth && auth.password
    ? { Verify: '', username: String(auth.username || 'admin'), password: String(auth.password) }
    : undefined;
  if (action === 'siren') {
    return {
      Version: '2.0.0',
      Method: 'set',
      IPCam: {
        V2: {
          'R/SoundManCtrl': { Operate: operate },
        },
      },
      ...(authorization ? { Authorization: authorization } : {}),
    };
  }
  if (action === 'spotlight' || action === 'floodlight') {
    return {
      Version: '2.0.0',
      Method: 'set',
      IPCam: {
        V2: {
          'R/LightManCtrl': { Operate: operate },
        },
      },
      ...(authorization ? { Authorization: authorization } : {}),
    };
  }
  throw new Error(`unsupported C90 control action: ${action}`);
}

function encodeTalkFrame(type, payload = Buffer.alloc(0)) {
  let body = payload;
  if (!Buffer.isBuffer(body)) {
    body = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  }
  const hdr = Buffer.alloc(5);
  hdr[0] = type & 0xff;
  hdr.writeUInt32BE(body.length, 1);
  return Buffer.concat([hdr, body]);
}

// Returns null when more bytes are needed, else { type, payload, size }. Throws on invalid input.
function parseTalkFrame(buf, maxLen = TALK_MAX_FRAME_LEN) {
  if (!buf || buf.length < 5) return null;
  const type = buf[0];
  if (type < TALK_TYPE.CALL || type > TALK_TYPE.CONTROL) {
    throw new Error(`unknown talk frame type 0x${type.toString(16).padStart(2, '0')}`);
  }
  const len = buf.readUInt32BE(1);
  if (len > maxLen) throw new Error(`talk frame too large (${len} > ${maxLen})`);
  if (buf.length < 5 + len) return null;
  return { type, payload: buf.subarray(5, 5 + len), size: 5 + len };
}

function parseMediaHeader(view) {
  if (!view || view.length < 64) return null;
  return {
    magic: view.readUInt32LE(0),
    headType: view.readUInt32LE(8),
    frameSize: view.readUInt32LE(12),
    timestamp: view.readBigUInt64LE(16),
    frameType: view.readUInt32LE(24),
    channel: view.readUInt32LE(28),
    codec: view.subarray(32, 40).toString('latin1').replace(/\0+$/, ''),
    // video: fps/width/height; audio: sample_rate/sample_width/channels
    f40: view.readUInt32LE(40),
    f44: view.readUInt32LE(44),
    f48: view.readUInt32LE(48),
  };
}

function isAdtsFrame(buf) {
  return !!buf && buf.length >= 7 && buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0;
}

function countAdtsFrames(buf) {
  let off = 0;
  let n = 0;
  while (off + 7 <= buf.length && buf[off] === 0xff && (buf[off + 1] & 0xf0) === 0xf0) {
    const flen = ((buf[off + 3] & 0x03) << 11) | (buf[off + 4] << 3) | (buf[off + 5] >> 5);
    if (flen < 7) break;
    n += 1;
    off += flen;
  }
  return Math.max(1, n);
}

function buildAdtsHeader(frameLen, { profile = 1, sfIndex = 11, chanCfg = 1 } = {}) {
  const h = Buffer.alloc(7);
  h[0] = 0xff;
  h[1] = 0xf1; // MPEG-4, layer 0, no CRC
  h[2] = ((profile & 3) << 6) | ((sfIndex & 0x0f) << 2) | ((chanCfg >> 2) & 1);
  h[3] = ((chanCfg & 3) << 6) | ((frameLen >> 11) & 3);
  h[4] = (frameLen >> 3) & 0xff;
  h[5] = ((frameLen & 7) << 5) | 0x1f; // buffer fullness 0x7FF (VBR)
  h[6] = 0xfc;
  return h;
}

// A decodable silent AAC-LC mono ADTS frame matching the camera's stream parameters
// (taken from an observed ADTS header when available). Returns null if not mono AAC-LC.
function buildAacSilenceFrame(template) {
  let profile = 1;
  let sfIndex = 11; // 8000 Hz
  let chanCfg = 1;
  if (isAdtsFrame(template)) {
    profile = (template[2] >> 6) & 3;
    sfIndex = (template[2] >> 2) & 0x0f;
    chanCfg = ((template[2] & 1) << 2) | (template[3] >> 6);
  }
  if (profile !== 1 || chanCfg !== 1) return null;
  const len = 7 + AAC_SILENT_SCE.length;
  return Buffer.concat([buildAdtsHeader(len, { profile, sfIndex, chanCfg }), AAC_SILENT_SCE]);
}

// ---------------------------------------------------------------------------
// --audio-out sink: never throws into the video path; FIFOs are (re)opened non-blocking.
// ---------------------------------------------------------------------------

class AudioOut {
  constructor(filePath, { log: logFn = () => {}, maxBuffered = AUDIO_MAX_BUFFERED, reopenMs = AUDIO_REOPEN_MS } = {}) {
    this.path = filePath;
    this.log = logFn;
    this.maxBuffered = maxBuffered;
    this.reopenMs = reopenMs;
    this.stream = null;
    this.isFifo = false;
    this.opening = false;
    this.closed = false;
    this.timer = null;
    this.everOpened = false;
    this.lastErr = '';
    this.stats = { written: 0, dropped: 0, reopens: 0 };
  }

  start() {
    this._open();
    return this;
  }

  get ready() {
    return !!this.stream && !this.stream.destroyed;
  }

  _open() {
    if (this.closed || this.stream || this.opening) return;
    let st = null;
    try { st = fs.statSync(this.path); } catch {}
    this.isFifo = !!st && st.isFIFO();
    if (!this.isFifo) {
      this._attach(fs.createWriteStream(this.path, { flags: this.everOpened ? 'a' : 'w' }));
      return;
    }
    // O_NONBLOCK: fails fast with ENXIO when nobody reads the FIFO yet (no blocked threads).
    this.opening = true;
    fs.open(this.path, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK, (err, fd) => {
      this.opening = false;
      if (this.closed) {
        if (!err) fs.close(fd, () => {});
        return;
      }
      if (err) return this._retry(err);
      this._attach(new net.Socket({ fd, readable: false, writable: true }));
    });
  }

  _attach(stream) {
    this.stream = stream;
    if (this.everOpened) this.stats.reopens += 1;
    this.everOpened = true;
    this.lastErr = '';
    this.log(`audio-out open: ${this.path}${this.isFifo ? ' (fifo)' : ''}`);
    stream.on('error', (err) => this._drop(stream, err));
    stream.on('close', () => this._drop(stream, null));
  }

  _drop(stream, err) {
    if (this.stream !== stream) return;
    this.stream = null;
    try { stream.destroy(); } catch {}
    if (this.closed) return;
    if (err) this._retry(err);
    else this._schedule();
  }

  _retry(err) {
    const code = (err && (err.code || err.message)) || 'unknown';
    if (code !== this.lastErr) {
      this.lastErr = code;
      this.log(code === 'ENXIO'
        ? `audio-out: waiting for reader on ${this.path}`
        : `audio-out: ${code}, reopening ${this.path}`);
    }
    this._schedule();
  }

  _schedule() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._open();
    }, this.reopenMs);
  }

  write(buf) {
    if (!this.ready || this.stream.writableLength > this.maxBuffered) {
      this.stats.dropped += 1;
      return false;
    }
    this.stream.write(buf);
    this.stats.written += 1;
    return true;
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.stream;
    this.stream = null;
    if (s) {
      s.on('error', () => {});
      try { s.end(); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Talk floor: mutex, TTS preemption, floor timer, pacing, camera VOP2P call state.
// A client "ctx" is { reply(obj), pause(), resume(), gone, onReleased }.
// ---------------------------------------------------------------------------

class TalkController {
  constructor(o) {
    this.sendCmd = o.sendCmd; // (vopCmd) => void
    this.sendAudio = o.sendAudio; // (alawFrame, timestampMs) => void
    this.isReady = o.isReady || (() => true);
    this.log = o.log || (() => {});
    this.frameMs = Number(o.frameMs) === 40 ? 40 : 20;
    this.frameBytes = this.frameMs * ALAW_BYTES_PER_MS;
    this.maxTalkMs = Math.min(TALK_MAX_MS, Number(o.maxTalkMs) > 0 ? Number(o.maxTalkMs) : TALK_MAX_MS);
    this.ackTimeoutMs = o.ackTimeoutMs || TALK_ACK_TIMEOUT_MS;
    this.duckTailMs = o.duckTailMs === undefined ? DUCK_TAIL_MS : o.duckTailMs;

    this.state = 'idle'; // idle | calling | talking | draining
    this.holder = null;
    this.priority = null;
    this.floorMs = this.maxTalkMs;
    this.floorTimer = null;
    this.floorDeadline = 0;
    this.drainReason = '';
    this.queue = Buffer.alloc(0);
    this.pendingAcks = [];
    this.pacer = null;
    this.paceStart = 0;
    this.paceSent = 0;
    this.tsBase = 0;
    this.lastTs = -1;
    this.duckUntil = 0;
    this.closed = false;
    this.stats = { calls: 0, framesSent: 0, bytesSent: 0, busy: 0, preempted: 0, timeouts: 0 };
  }

  get ducking() {
    return this.state !== 'idle' || Date.now() < this.duckUntil;
  }

  call(ctx, args = {}) {
    const priority = args.priority === 'tts' ? 'tts' : String(args.priority || 'normal');
    let floorMs = this.maxTalkMs;
    const t = Number(args.timeout_s);
    if (Number.isFinite(t) && t > 0) floorMs = Math.min(floorMs, t * 1000);
    ctx.noFloorNotified = false;

    if (this.closed || !this.isReady()) return ctx.reply({ ok: false, error: 'NOT_READY' });
    if (this.holder === ctx) {
      if (this.state === 'calling') return undefined; // the camera ack will answer
      return ctx.reply(this._callReply({ already: true }));
    }
    if (this.holder) {
      if (priority === 'tts' && this.priority !== 'tts') return this._preempt(ctx, priority, floorMs);
      this.stats.busy += 1;
      return ctx.reply({ ok: false, error: 'BUSY', holder_priority: this.priority, state: this.state });
    }

    this.holder = ctx;
    this.priority = priority;
    this.floorMs = floorMs;
    this.queue = Buffer.alloc(0);
    this.state = 'calling';
    this.stats.calls += 1;
    this.log(`talk: CALL (priority=${priority}, floor=${floorMs / 1000}s)`);
    this._sendCmd(VOP2P.CALL);
    return undefined;
  }

  audio(ctx, buf) {
    if (ctx !== this.holder || this.state === 'draining') {
      if (ctx !== this.holder && !ctx.noFloorNotified) {
        ctx.noFloorNotified = true;
        ctx.reply({ ok: false, error: 'NO_FLOOR' });
      }
      return;
    }
    if (!buf.length) return;
    this.queue = this.queue.length ? Buffer.concat([this.queue, buf]) : Buffer.from(buf);
    if (this.queue.length > TALK_QUEUE_HARD_CAP) {
      this.queue = this.queue.subarray(this.queue.length - TALK_QUEUE_HARD_CAP);
    }
    if (this.queue.length > TALK_QUEUE_HIGH && !ctx.paused) ctx.pause();
    if (this.state === 'talking' && !this.paceStart) this._tick();
  }

  hangup(ctx) {
    if (ctx !== this.holder) {
      return ctx.reply(this.holder ? { ok: false, error: 'NOT_HOLDER' } : { ok: true, event: 'hangup', state: 'idle' });
    }
    if (this.state === 'calling') return this._hangupNow('client');
    if (this.state === 'talking') {
      this.state = 'draining';
      this.drainReason = 'client';
      this._tick();
    }
    return undefined;
  }

  disconnect(ctx) {
    const first = !ctx.gone;
    ctx.gone = true;
    if (this.holder === ctx) {
      if (this.state === 'talking') {
        this.state = 'draining';
        this.drainReason = 'disconnect';
        this._tick();
      } else if (this.state === 'calling') {
        this._hangupNow('disconnect');
      }
      return;
    }
    if (first && ctx.onReleased) ctx.onReleased();
  }

  status(ctx) {
    return {
      ok: true,
      event: 'status',
      state: this.state,
      holder: !!ctx && ctx === this.holder,
      busy: !!this.holder && ctx !== this.holder,
      priority: this.priority,
      frame_ms: this.frameMs,
      max_s: this.maxTalkMs / 1000,
      floor_s: this.holder ? this.floorMs / 1000 : null,
      floor_remaining_s: this.floorDeadline ? Math.max(0, (this.floorDeadline - Date.now()) / 1000) : null,
      queued_ms: this.queue.length / ALAW_BYTES_PER_MS,
      ducking: this.ducking,
      stats: { ...this.stats },
    };
  }

  // Camera replied API cmd=61.
  onAck(result) {
    const p = this.pendingAcks.shift();
    if (!p) {
      this.log(`talk: unexpected vop2p ack result=${result}`);
      return;
    }
    clearTimeout(p.timer);
    if (p.vop !== VOP2P.CALL) {
      if (result !== 0) this.log(`talk: hangup ack result=${result}`);
      return;
    }
    if (this.state !== 'calling') return; // hung up before the camera answered
    if (result !== 0) {
      this.log(`talk: camera refused CALL (code=${result})`);
      const h = this._release();
      h.reply({ ok: false, error: 'CALL_REJECTED', code: result });
      this._done(h);
      return;
    }
    this.state = 'talking';
    this._startFloor();
    this._startPacer();
    this.log('talk: floor open');
    this.holder.reply(this._callReply());
    this._tick();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pendingAcks) clearTimeout(p.timer);
    this.pendingAcks = [];
    if (this.state !== 'idle') {
      try { this.sendCmd(VOP2P.HANGUP); } catch {}
      const h = this._release();
      h.reply({ ok: true, event: 'hangup', reason: 'session_closed' });
      this._done(h);
    }
    this.duckUntil = 0;
  }

  // --- internals ---

  _callReply(extra = {}) {
    return {
      ok: true,
      event: 'call',
      state: this.state,
      priority: this.priority,
      frame_ms: this.frameMs,
      floor_s: this.floorMs / 1000,
      ...extra,
    };
  }

  _sendCmd(vop) {
    const p = { vop, timer: null };
    p.timer = setTimeout(() => {
      const i = this.pendingAcks.indexOf(p);
      if (i !== -1) this.pendingAcks.splice(i, 1);
      if (vop === VOP2P.CALL && this.state === 'calling') {
        this.log('talk: CALL ack timeout');
        try { this.sendCmd(VOP2P.HANGUP); } catch {}
        const h = this._release();
        h.reply({ ok: false, error: 'CALL_TIMEOUT' });
        this._done(h);
      }
    }, this.ackTimeoutMs);
    this.pendingAcks.push(p);
    this.sendCmd(vop);
  }

  _preempt(ctx, priority, floorMs) {
    const old = this.holder;
    this.stats.preempted += 1;
    this.log(`talk: ${priority} preempts ${this.priority} talker`);
    if (old.paused) old.resume();
    old.reply({ ok: false, event: 'preempted', by: priority });
    this._done(old);

    this.holder = ctx;
    this.priority = priority;
    this.floorMs = floorMs;
    this.queue = Buffer.alloc(0);
    this.paceStart = 0;
    if (this.state === 'calling') return; // pending CALL ack will answer the new holder
    this.state = 'talking';
    this._startFloor();
    this._startPacer();
    ctx.reply(this._callReply({ preempted: true }));
  }

  _startFloor() {
    if (this.floorTimer) clearTimeout(this.floorTimer);
    this.floorDeadline = Date.now() + this.floorMs;
    this.floorTimer = setTimeout(() => {
      this.floorTimer = null;
      this.stats.timeouts += 1;
      this.log(`talk: floor timeout after ${this.floorMs / 1000}s, hanging up`);
      this._hangupNow('timeout');
    }, this.floorMs);
  }

  _startPacer() {
    if (!this.pacer) this.pacer = setInterval(() => this._tick(), Math.max(5, this.frameMs / 2));
  }

  _tick() {
    if (this.state !== 'talking' && this.state !== 'draining') return;
    const draining = this.state === 'draining';
    const now = Date.now();
    if (!this.paceStart) {
      if (this.queue.length < this.frameBytes && !(draining && this.queue.length)) {
        if (draining) this._finishDrain();
        return;
      }
      this.paceStart = now;
      this.paceSent = 0;
      this.tsBase = Math.max(now, this.lastTs + this.frameMs);
    }
    const due = Math.floor((now - this.paceStart) / this.frameMs) + 1;
    while (this.paceSent < due) {
      let frame;
      if (this.queue.length >= this.frameBytes) {
        frame = this.queue.subarray(0, this.frameBytes);
        this.queue = this.queue.subarray(this.frameBytes);
      } else if (draining && this.queue.length) {
        frame = Buffer.alloc(this.frameBytes, ALAW_SILENCE);
        this.queue.copy(frame, 0);
        this.queue = Buffer.alloc(0);
      } else {
        break;
      }
      const ts = this.tsBase + this.paceSent * this.frameMs;
      this.lastTs = ts;
      this.paceSent += 1;
      this.stats.framesSent += 1;
      this.stats.bytesSent += frame.length;
      this.sendAudio(Buffer.from(frame), ts);
    }
    if (this.holder && this.holder.paused && this.queue.length < TALK_QUEUE_LOW) this.holder.resume();
    if (this.paceSent < due) {
      this.paceStart = 0; // underrun: restart the clock on the next audio instead of bursting
      if (draining && !this.queue.length) this._finishDrain();
    }
  }

  _finishDrain() {
    const reason = this.drainReason || 'client';
    this.log(`talk: HANGUP (${reason})`);
    this._sendCmd(VOP2P.HANGUP);
    const h = this._release();
    h.reply({ ok: true, event: 'hangup', reason });
    this._done(h);
  }

  _hangupNow(reason) {
    if (this.state === 'idle') return;
    this.log(`talk: HANGUP (${reason})`);
    this._sendCmd(VOP2P.HANGUP);
    const h = this._release();
    h.reply({ ok: true, event: 'hangup', reason });
    this._done(h);
  }

  _release() {
    const h = this.holder;
    if (this.pacer) clearInterval(this.pacer);
    if (this.floorTimer) clearTimeout(this.floorTimer);
    this.pacer = null;
    this.floorTimer = null;
    this.floorDeadline = 0;
    this.paceStart = 0;
    this.queue = Buffer.alloc(0);
    this.holder = null;
    this.priority = null;
    this.drainReason = '';
    this.state = 'idle';
    this.duckUntil = Date.now() + this.duckTailMs;
    if (h && h.paused) h.resume();
    return h;
  }

  _done(h) {
    if (h && h.gone && h.onReleased) {
      const cb = h.onReleased;
      h.onReleased = null;
      cb();
    }
  }
}

// Unix socket server speaking the length-prefixed talk protocol.
function startTalkServer(sockPath, controller, logFn = () => {}, onControl = null) {
  try {
    const st = fs.lstatSync(sockPath);
    if (!st.isSocket()) throw new Error(`refusing to replace non-socket path ${sockPath}`);
    fs.unlinkSync(sockPath); // stale socket from a previous run
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const clients = new Set();
  let nextId = 1;
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    clients.add(sock);
    let rx = Buffer.alloc(0);
    const ctx = {
      id: nextId++,
      paused: false,
      gone: false,
      noFloorNotified: false,
      onReleased: null,
      reply: (obj) => {
        if (!sock.destroyed && sock.writable) sock.write(`${JSON.stringify(obj)}\n`);
      },
      pause: () => { ctx.paused = true; sock.pause(); },
      resume: () => { ctx.paused = false; sock.resume(); },
    };

    const dispatch = (type, payload) => {
      if (type === TALK_TYPE.AUDIO) return controller.audio(ctx, payload);
      if (type === TALK_TYPE.HANGUP) return controller.hangup(ctx);
      if (type === TALK_TYPE.STATUS) return ctx.reply(controller.status(ctx));
      if (type === TALK_TYPE.CONTROL) {
        let args = {};
        try {
          args = payload.length ? JSON.parse(payload.toString('utf8')) : {};
        } catch {
          return ctx.reply({ ok: false, error: 'BAD_REQUEST', message: 'CONTROL payload must be JSON' });
        }
        if (typeof onControl !== 'function') {
          return ctx.reply({ ok: false, error: 'UNSUPPORTED', message: 'control handler not available' });
        }
        return onControl(ctx, args);
      }
      // CALL
      let args = {};
      if (payload.length) {
        try {
          args = JSON.parse(payload.toString('utf8'));
        } catch {
          return ctx.reply({ ok: false, error: 'BAD_REQUEST', message: 'CALL payload must be JSON' });
        }
        if (!args || typeof args !== 'object') args = {};
      }
      return controller.call(ctx, args);
    };

    sock.on('data', (chunk) => {
      rx = rx.length ? Buffer.concat([rx, chunk]) : chunk;
      try {
        for (;;) {
          const f = parseTalkFrame(rx);
          if (!f) break;
          rx = rx.subarray(f.size);
          dispatch(f.type, f.payload);
          if (sock.destroyed) return;
        }
      } catch (err) {
        ctx.reply({ ok: false, error: 'BAD_FRAME', message: err.message });
        rx = Buffer.alloc(0);
        sock.end();
        controller.disconnect(ctx);
      }
    });
    sock.on('end', () => {
      ctx.onReleased = () => { if (!sock.destroyed) sock.end(); };
      controller.disconnect(ctx);
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      clients.delete(sock);
      controller.disconnect(ctx);
    });
  });

  server.on('error', (err) => logFn(`talk-sock error: ${err.message}`));
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    logFn(`talk-sock listening on ${sockPath}`);
  });

  return {
    server,
    close() {
      for (const s of clients) s.destroy();
      clients.clear();
      server.close();
      try {
        if (fs.lstatSync(sockPath).isSocket()) fs.unlinkSync(sockPath);
      } catch {}
    },
  };
}

// ---------------------------------------------------------------------------
// KP2P session
// ---------------------------------------------------------------------------

function optPath(v) {
  return v && v !== true ? String(v) : '';
}

// env: { log(msg), exit(code) } — injectable so tests can run sessions in-process.
async function startClient(opts, env = {}) {
  const logFn = env.log || log;
  const exitFn = env.exit || ((code) => process.exit(code));

  const host = String(opts.host);
  const port = Number(opts.port || 10000);
  const user = String(opts.user || 'admin');
  const channel = Number(opts.ch || 0);
  const stream = Number(opts.stream || 0);
  const durationSec = Number(opts.seconds || 0);
  const outPath = String(opts.out || '-');
  const eseeid = String(opts.eseeid || process.env.C90_ESEEID || '');
  const helloOnly = Boolean(opts.hello);
  const audioOutPath = helloOnly ? '' : optPath(opts['audio-out']);
  const talkSockPath = helloOnly ? '' : optPath(opts['talk-sock']);
  const talkFrameMs = Number(opts['talk-frame-ms'] || 20);
  const talkMaxMs = Math.min(TALK_MAX_MS, Number(opts['talk-max-s']) > 0 ? Number(opts['talk-max-s']) * 1000 : TALK_MAX_MS);
  if (talkSockPath && talkFrameMs !== 20 && talkFrameMs !== 40) logFn('--talk-frame-ms must be 20 or 40, using 20');

  const rawPass = helloOnly ? '' : await readPassword(opts);
  const wirePass = helloOnly ? '' : deriveWirePassword(rawPass, eseeid);

  const sink = helloOnly ? null : (outPath === '-' ? process.stdout : fs.createWriteStream(outPath));
  if (sink) {
    sink.on('error', (err) => {
      if (err && err.code === 'EPIPE') exitFn(0);
    });
  }

  const sid = 1 + Math.floor(Math.random() * 9999);
  let seq = 0;
  let awaitingAck = true;
  let pingHandle = null;
  let pendingFrame = null;
  let streamStartedAt = 0;
  let lastFrameAt = 0;
  let frameCount = 0;
  let byteCount = 0;
  let streamRejected = false;
  let liveReady = false;
  let exiting = false;
  const timers = new Set();

  // audio receive state
  let lastAudioAt = 0;
  let adtsTemplate = null;
  let audioInfoLogged = false;
  let audioCodecWarned = false;
  const audioStats = { frames: 0, ducked: 0, filled: 0 };

  let resolveExited;
  const exited = new Promise((r) => { resolveExited = r; });

  const ws = new TcpWebSocket(host, port);
  const audioOut = audioOutPath ? new AudioOut(audioOutPath, { log: logFn }).start() : null;
  let talk = null;
  let talkServer = null;

  const shutdown = (code, reason) => {
    if (exiting) return;
    exiting = true;
    if (reason) logFn(reason);
    if (pingHandle) clearInterval(pingHandle);
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    timers.clear();
    if (talk) talk.close(); // sends HANGUP while the socket is still up
    if (talkServer) talkServer.close();
    if (audioOut) audioOut.close();
    try { ws.close(); } catch {}
    if (sink && sink !== process.stdout) sink.end();
    setTimeout(() => {
      resolveExited(code);
      exitFn(code);
    }, 250);
  };

  const sendArqPayload = (buf) => {
    const prefix = Buffer.alloc(8);
    ARQ_TAG.copy(prefix, 0);
    prefix.writeUInt32LE(buf.length, 4);
    ws.sendBinary(prefix);
    ws.sendBinary(buf);
  };

  const sendIot = (cmd, payload = Buffer.alloc(0)) => {
    const hdr = Buffer.alloc(32);
    IOT_TAG.copy(hdr, 0);
    hdr.writeUInt32LE(cmd, 4);
    hdr[11] = 1;
    hdr.writeUInt32LE(sid, 16);
    hdr.writeUInt32LE(payload.length, 28);
    sendArqPayload(Buffer.concat([hdr, payload]));
  };

  const sendApi = (cmd, payload, highPriority = false) => {
    seq += 1;
    const hdr = Buffer.alloc(24);
    hdr.writeUInt32LE(API_TAG, 0);
    hdr.writeUInt32LE(1, 4);
    hdr.writeUInt32LE(seq, 8);
    hdr.writeUInt32LE(cmd, 12);
    hdr.writeUInt32LE(payload.length, 20);
    sendIot(highPriority ? IOT_CMD.DATA_PRIOR : IOT_CMD.DATA, Buffer.concat([hdr, payload]));
  };

  const pendingControls = [];
  const handleControl = (ctx, args) => {
    if (!liveReady || exiting) {
      return ctx.reply({ ok: false, error: 'NOT_READY', message: 'camera session is not ready' });
    }
    const action = String(args.action || '').toLowerCase();
    const on = args.on === undefined ? true : Boolean(args.on);
    const durationS = Number(args.duration_s || 10);
    let jsonObj;
    try {
      jsonObj = args.raw_json && typeof args.raw_json === 'object'
        ? args.raw_json
        : buildC90ControlJson(action, on, durationS, { username: user, password: wirePass });
    } catch (err) {
      return ctx.reply({ ok: false, error: 'BAD_REQUEST', message: err.message });
    }
    const entry = {
      ctx,
      action,
      on,
      jsonObj,
      triedSetup2: false,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      const idx = pendingControls.indexOf(entry);
      if (idx !== -1) pendingControls.splice(idx, 1);
      ctx.reply({ ok: false, error: 'CONTROL_TIMEOUT', action, on });
    }, 4000);
    entry.timer.unref();
    timers.add(entry.timer);
    pendingControls.push(entry);
    // Hardware-verified on C90 Z-IOT V1.0.1.55 / FW 5.11.32.0: SETUP_REQ (80) over IOT_CMD.DATA
    sendApi(API_CMD.SETUP_REQ, buildSetupLegacyPayload(jsonObj), false);
    logFn(`control: sent SETUP_REQ action=${action} on=${on}`);
    return undefined;
  };

  if (talkSockPath) {
    talk = new TalkController({
      sendCmd: (vop) => sendApi(API_CMD.VOP2P_REQ, buildVop2pCmd(vop, channel)),
      sendAudio: (frame, ts) => sendIot(IOT_CMD.DATA, buildVop2pFrame(frame, ts, channel)),
      isReady: () => liveReady && !exiting,
      log: logFn,
      frameMs: talkFrameMs,
      maxTalkMs: talkMaxMs,
    });
    try {
      talkServer = startTalkServer(talkSockPath, talk, logFn, handleControl);
    } catch (err) {
      logFn(`talk-sock disabled: ${err.message}`);
      talk = null;
    }
  }

  const writeVideoFrame = (nalData, frameType) => {
    if (streamRejected) return;
    if (frameType !== 1 && frameType !== 2) return; // skip audio (0) and OOB
    lastFrameAt = Date.now();
    if (!streamStartedAt && frameType !== 1) return; // wait for first IDR keyframe
    if (!streamStartedAt) {
      streamStartedAt = Date.now();
      logFn('first key frame received');
      if (durationSec > 0) {
        timers.add(setTimeout(() => shutdown(0, `done: ${frameCount} frames, ${byteCount} bytes`), durationSec * 1000));
      }
    }
    frameCount += 1;
    byteCount += nalData.length;
    sink.write(nalData);
  };

  const writeAudioFrame = (data, codec) => {
    if (!audioOut || streamRejected || !streamStartedAt) return; // start audio aligned with first IDR
    if (!isAdtsFrame(data)) {
      if (!audioCodecWarned) {
        audioCodecWarned = true;
        logFn(`audio-out: dropping non-ADTS audio (codec=${codec})`);
      }
      return;
    }
    lastAudioAt = Date.now();
    adtsTemplate = Buffer.from(data.subarray(0, 7));
    audioStats.frames += 1;
    if (talk && talk.ducking) {
      // Half-duplex: replace camera audio with silence while we talk (keeps RTSP timing continuous).
      const silence = buildAacSilenceFrame(adtsTemplate);
      audioStats.ducked += 1;
      if (silence) for (let i = countAdtsFrames(data); i > 0; i--) audioOut.write(silence);
      return;
    }
    audioOut.write(data);
  };

  const deliverFrame = (data, frameType, codec) => {
    if (frameType === 0) writeAudioFrame(data, codec);
    else writeVideoFrame(data, frameType);
  };

  const handleIotPayload = (pkt) => {
    if (pendingFrame) {
      const looksLikeApi = pkt.length >= 24 && pkt.readUInt32LE(0) === API_TAG && pkt.readUInt32LE(20) === pkt.length - 24;
      if (!looksLikeApi) {
        pendingFrame.parts.push(pkt);
        pendingFrame.received += pkt.length;
        if (pendingFrame.received >= pendingFrame.total) {
          const full = Buffer.concat(pendingFrame.parts, pendingFrame.received).subarray(0, pendingFrame.total);
          const { frameType: ftype, codec: fcodec } = pendingFrame;
          pendingFrame = null;
          deliverFrame(full, ftype, fcodec);
        }
        return;
      }
    }

    if (pkt.length < 4) return;
    const tag = pkt.readUInt32LE(0);

    if (tag === API_TAG && pkt.length >= 24) {
      const cmd = pkt.readUInt32LE(12);
      const result = pkt.readInt32LE(16);

      if (cmd === API_CMD.AUTH_RSP || cmd === API_CMD.AUTH3_RSP) {
        if (result !== 0) {
          return shutdown(2, `login refused (cmd=${cmd} code=${result})`);
        }
        logFn(`login OK (${cmd === API_CMD.AUTH3_RSP ? 'auth3' : 'auth'})`);
        const req = Buffer.alloc(12);
        req.writeUInt32LE(channel, 0);
        req.writeUInt32LE(stream, 4);
        req.writeUInt32LE(LIVE_START, 8);
        sendApi(API_CMD.LIVE_REQ, req);
        logFn(`requesting ch=${channel} stream=${stream}`);
        return;
      }

      if (cmd === API_CMD.LIVE_RSP) {
        if (result !== 0) {
          streamRejected = true;
          logFn(`live stream refused (code=${result}), retrying later`);
          timers.add(setTimeout(() => shutdown(7, 'stopped after stream refusal'), STALL_LIMIT_MS));
          return;
        }
        liveReady = true;
        logFn(`live ack cmd=${cmd} result=${result}`);
        return;
      }

      if (cmd === API_CMD.VOP2P_RSP) {
        if (talk) talk.onAck(result);
        else logFn(`vop2p ack result=${result}`);
        return;
      }

      if (cmd === API_CMD.SETUP2_RSP || cmd === API_CMD.SETUP_RSP) {
        const entry = pendingControls.shift();
        if (entry) {
          if (cmd === API_CMD.SETUP_RSP && result !== 0 && !entry.triedSetup2) {
            entry.triedSetup2 = true;
            pendingControls.unshift(entry);
            sendApi(API_CMD.SETUP2_REQ, buildSetup2Payload(entry.jsonObj), false);
            logFn(`control: SETUP_REQ returned ${result}, retrying SETUP2_REQ`);
            return;
          }
          clearTimeout(entry.timer);
          timers.delete(entry.timer);
          let respText = '';
          if (cmd === API_CMD.SETUP_RSP && pkt.length >= 28) {
            const dlen = pkt.readUInt32LE(24);
            respText = pkt.subarray(28, Math.min(pkt.length, 28 + dlen)).toString('utf8').replace(/\0+$/, '').slice(0, 500);
          } else if (pkt.length > 60) {
            respText = pkt.subarray(60).toString('utf8').replace(/\0+$/, '').slice(0, 500);
          }
          entry.ctx.reply({
            ok: result === 0,
            action: entry.action,
            on: entry.on,
            cmd,
            result,
            response: respText || null,
          });
        }
        return;
      }

      logFn(`api cmd=${cmd} result=${result}`);
      return;
    }

    if (tag === FRAME_MARF || tag === FRAME_NARF) {
      const view = tag === FRAME_NARF ? pkt.subarray(40) : pkt;
      const h = parseMediaHeader(view);
      if (!h || h.headType !== FRAME_HEAD_TYPE_MEDIA) return;
      const { frameSize, frameType, channel: chan, codec } = h;

      if (frameCount === 0 && !pendingFrame && frameType !== 0 && !streamRejected) {
        logFn(`stream: codec=${codec} ${h.f44}x${h.f48} ${h.f40} fps, ch=${chan}`);
        if (h.f40 === 0) {
          streamRejected = true;
          logFn('camera returned 0 fps placeholder frame');
          timers.add(setTimeout(() => shutdown(7, 'stopped on placeholder stream'), STALL_LIMIT_MS));
          return;
        }
      }

      if (chan !== channel) return;
      if (frameType !== 0 && codec !== 'H264' && codec !== 'H265') {
        return shutdown(3, `unsupported codec: ${codec}`);
      }
      if (frameType === 0 && audioOut && !audioInfoLogged) {
        audioInfoLogged = true;
        logFn(`audio: codec=${codec} ${h.f40} Hz ${h.f44}-bit ${h.f48}ch`);
      }

      const raw = view.subarray(64);
      if (raw.length < frameSize) {
        pendingFrame = { total: frameSize, received: raw.length, parts: [raw], frameType, codec };
        return;
      }
      deliverFrame(raw.subarray(0, frameSize), frameType, codec);
    }
    return undefined;
  };

  const stallTimer = setInterval(() => {
    if (frameCount > 0 && Date.now() - lastFrameAt > STALL_LIMIT_MS) {
      shutdown(6, `no frames for ${STALL_LIMIT_MS / 1000}s, disconnecting`);
    }
  }, 1000);
  stallTimer.unref();
  timers.add(stallTimer);

  if (audioOut) {
    // Keep the AAC elementary stream alive (ffmpeg probing, RTSP continuity) when the camera sends none.
    const fill = setInterval(() => {
      if (!streamStartedAt || exiting) return;
      if (Date.now() - Math.max(lastAudioAt, streamStartedAt) < AUDIO_FILL_GAP_MS) return;
      const silence = buildAacSilenceFrame(adtsTemplate);
      if (silence && audioOut.write(silence)) audioStats.filled += 1;
    }, AAC_FRAME_MS);
    fill.unref();
    timers.add(fill);
  }

  ws.onOpen = () => {
    const openMsg = Buffer.alloc(20);
    ARQ_HELLO.copy(openMsg, 0);
    openMsg.writeUInt32LE(sid, 16);
    ws.sendBinary(openMsg);
  };

  ws.onError = (err) => shutdown(1, `socket error: ${err.message || err}`);
  ws.onClose = () => shutdown(streamStartedAt ? 0 : 1, 'connection closed');

  ws.onMessage = (msg) => {
    if (msg.length >= 4 && msg.subarray(0, 4).equals(ARQ_TAG)) return;

    if (awaitingAck) {
      awaitingAck = false;
      if (msg.length < 16 || !msg.subarray(0, 16).equals(ARQ_ACK)) {
        return shutdown(1, `unexpected handshake reply: ${msg.subarray(0, 16).toString('hex')}`);
      }
      logFn('handshake OK');
      const openBody = Buffer.alloc(8);
      openBody.writeUInt16LE(sid & 0xffff, 0);
      sendIot(IOT_CMD.OPEN_REQ, openBody);
      return undefined;
    }

    if (msg.length < 32 || !msg.subarray(0, 4).equals(IOT_TAG)) return undefined;
    const cmd = msg.readUInt32LE(4);
    const errCode = msg.readInt32LE(24);
    const body = msg.subarray(32);

    if (cmd === IOT_CMD.OPEN_RES) {
      if (errCode !== 0) return shutdown(1, `session open refused: ${errCode}`);
      logFn('session open');
      if (helloOnly) return shutdown(0, 'TEST OK: camera speaks kp2p on port 10000');

      pingHandle = setInterval(() => sendIot(IOT_CMD.PING, Buffer.alloc(96)), PING_INTERVAL_MS);
      if (opts.auth3 || user.length >= 32 || wirePass.length >= 32) {
        sendApi(API_CMD.AUTH3_REQ, buildAuth3Payload(user, wirePass), true);
      } else {
        sendApi(API_CMD.AUTH_REQ, Buffer.concat([encryptLegacyBlock(user), encryptLegacyBlock(wirePass)]));
      }
      return undefined;
    }

    if (cmd === IOT_CMD.PING) {
      sendIot(IOT_CMD.PONG, Buffer.alloc(96));
      return undefined;
    }

    if (cmd === IOT_CMD.DATA || cmd === IOT_CMD.DATA_PRIOR) {
      handleIotPayload(body);
    }
    return undefined;
  };

  const connectTimer = setTimeout(() => {
    if (!streamStartedAt && !helloOnly) shutdown(1, 'timeout waiting for video');
  }, CONNECT_TIMEOUT_MS);
  connectTimer.unref();
  timers.add(connectTimer);

  return {
    shutdown: (code = 0, reason) => shutdown(code, reason),
    exited,
    talk,
    audioOut,
    stats: () => ({ frameCount, byteCount, audio: { ...audioStats }, liveReady }),
  };
}

async function run() {
  const opts = parseCli(process.argv);
  if (!opts.host) {
    log('missing --host <camera IP>');
    process.exit(1);
  }
  await startClient(opts);
}

module.exports = {
  // protocol helpers
  buildVop2pCmd,
  buildVop2pFrame,
  buildSetup2Payload,
  buildSetupLegacyPayload,
  buildC90ControlJson,
  encodeTalkFrame,
  parseTalkFrame,
  parseMediaHeader,
  isAdtsFrame,
  countAdtsFrames,
  buildAdtsHeader,
  buildAacSilenceFrame,
  parseCli,
  deriveWirePassword,
  // components
  AudioOut,
  TalkController,
  TcpWebSocket,
  startTalkServer,
  startClient,
  // constants
  constants: {
    ARQ_HELLO,
    ARQ_ACK,
    ARQ_TAG,
    IOT_TAG,
    API_TAG,
    FRAME_MARF,
    FRAME_NARF,
    FRAME_VERSION,
    FRAME_HEAD_TYPE_VOP2P,
    IOT_CMD,
    API_CMD,
    VOP2P,
    TALK_TYPE,
    ALAW_SILENCE,
    TALK_MAX_MS,
    DUCK_TAIL_MS,
  },
};

if (require.main === module) {
  run().catch((err) => {
    log(`fatal: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}
