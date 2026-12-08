#!/usr/bin/env node
// Standalone local KP2P client for Hiseeu C90 cameras (TCP port 10000, zero cloud).
// Zero npm dependencies (Node.js >= 18). Outputs raw Annex-B H.265/H.264 to stdout or a file.
//
// Usage:
//   node kp2p.js --host 192.168.1.50 --hello
//   node kp2p.js --host 192.168.1.50 --user admin --passfile ~/.config/hiseeu/kp2p.pass --eseeid <10_DIGIT_ID> --ch 0 --stream 0 --seconds 5 --out main.h265
//   node kp2p.js --host 192.168.1.50 --user admin --passfile ~/.config/hiseeu/kp2p.pass --eseeid <10_DIGIT_ID> --ch 0 --stream 1 --out -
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
  AUTH3_REQ: 140,
  AUTH3_RSP: 141,
};

const LIVE_START = 2;
const STALL_LIMIT_MS = 8000;
const CONNECT_TIMEOUT_MS = 20000;
const PING_INTERVAL_MS = 10000;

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

async function run() {
  const opts = parseCli(process.argv);
  if (!opts.host) {
    log('missing --host <camera IP>');
    process.exit(1);
  }

  const host = String(opts.host);
  const port = Number(opts.port || 10000);
  const user = String(opts.user || 'admin');
  const channel = Number(opts.ch || 0);
  const stream = Number(opts.stream || 0);
  const durationSec = Number(opts.seconds || 0);
  const outPath = String(opts.out || '-');
  const eseeid = String(opts.eseeid || process.env.C90_ESEEID || '');
  const helloOnly = Boolean(opts.hello);

  const rawPass = helloOnly ? '' : await readPassword(opts);
  const wirePass = helloOnly ? '' : deriveWirePassword(rawPass, eseeid);

  const sink = helloOnly ? null : (outPath === '-' ? process.stdout : fs.createWriteStream(outPath));
  if (sink) {
    sink.on('error', (err) => {
      if (err && err.code === 'EPIPE') process.exit(0);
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
  let exiting = false;

  const ws = new TcpWebSocket(host, port);

  const shutdown = (code, reason) => {
    if (exiting) return;
    exiting = true;
    if (reason) log(reason);
    if (pingHandle) clearInterval(pingHandle);
    try { ws.close(); } catch {}
    if (sink && sink !== process.stdout) sink.end();
    setTimeout(() => process.exit(code), 250);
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

  const writeVideoFrame = (nalData, frameType) => {
    if (streamRejected) return;
    if (frameType !== 1 && frameType !== 2) return; // skip audio (0) and OOB
    lastFrameAt = Date.now();
    if (!streamStartedAt && frameType !== 1) return; // wait for first IDR keyframe
    if (!streamStartedAt) {
      streamStartedAt = Date.now();
      log('first key frame received');
      if (durationSec > 0) {
        setTimeout(() => shutdown(0, `done: ${frameCount} frames, ${byteCount} bytes`), durationSec * 1000);
      }
    }
    frameCount += 1;
    byteCount += nalData.length;
    sink.write(nalData);
  };

  const handleIotPayload = (pkt) => {
    if (pendingFrame) {
      const looksLikeApi = pkt.length >= 24 && pkt.readUInt32LE(0) === API_TAG && pkt.readUInt32LE(20) === pkt.length - 24;
      if (!looksLikeApi) {
        pendingFrame.parts.push(pkt);
        pendingFrame.received += pkt.length;
        if (pendingFrame.received >= pendingFrame.total) {
          const full = Buffer.concat(pendingFrame.parts, pendingFrame.received).subarray(0, pendingFrame.total);
          const ftype = pendingFrame.frameType;
          pendingFrame = null;
          writeVideoFrame(full, ftype);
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
        log(`login OK (${cmd === API_CMD.AUTH3_RSP ? 'auth3' : 'auth'})`);
        const req = Buffer.alloc(12);
        req.writeUInt32LE(channel, 0);
        req.writeUInt32LE(stream, 4);
        req.writeUInt32LE(LIVE_START, 8);
        sendApi(API_CMD.LIVE_REQ, req);
        log(`requesting ch=${channel} stream=${stream}`);
        return;
      }

      if (cmd === API_CMD.LIVE_RSP) {
        if (result !== 0) {
          streamRejected = true;
          log(`live stream refused (code=${result}), retrying later`);
          setTimeout(() => shutdown(7, 'stopped after stream refusal'), STALL_LIMIT_MS);
          return;
        }
        log(`live ack cmd=${cmd} result=${result}`);
        return;
      }

      log(`api cmd=${cmd} result=${result}`);
      return;
    }

    if (tag === FRAME_MARF || tag === FRAME_NARF) {
      let view = tag === FRAME_NARF ? pkt.subarray(40) : pkt;
      if (view.length < 64) return;
      const headType = view.readUInt32LE(8);
      const frameSize = view.readUInt32LE(12);
      if (headType !== 0) return;

      const frameType = view.readUInt32LE(24);
      const chan = view.readUInt32LE(28);
      const codec = view.subarray(32, 40).toString('latin1').replace(/\0+$/, '');
      const fps = view.readUInt32LE(40);
      const width = view.readUInt32LE(44);
      const height = view.readUInt32LE(48);

      if (frameCount === 0 && !pendingFrame && frameType !== 0 && !streamRejected) {
        log(`stream: codec=${codec} ${width}x${height} ${fps} fps, ch=${chan}`);
        if (fps === 0) {
          streamRejected = true;
          log('camera returned 0 fps placeholder frame');
          setTimeout(() => shutdown(7, 'stopped on placeholder stream'), STALL_LIMIT_MS);
          return;
        }
      }

      if (chan !== channel) return;
      if (frameType !== 0 && codec !== 'H264' && codec !== 'H265') {
        return shutdown(3, `unsupported codec: ${codec}`);
      }

      const raw = view.subarray(64);
      if (raw.length < frameSize) {
        pendingFrame = { total: frameSize, received: raw.length, parts: [raw], frameType };
        return;
      }
      writeVideoFrame(raw.subarray(0, frameSize), frameType);
    }
  };

  setInterval(() => {
    if (frameCount > 0 && Date.now() - lastFrameAt > STALL_LIMIT_MS) {
      shutdown(6, `no frames for ${STALL_LIMIT_MS / 1000}s, disconnecting`);
    }
  }, 1000).unref();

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
      log('handshake OK');
      const openBody = Buffer.alloc(8);
      openBody.writeUInt16LE(sid & 0xffff, 0);
      sendIot(IOT_CMD.OPEN_REQ, openBody);
      return;
    }

    if (msg.length < 32 || !msg.subarray(0, 4).equals(IOT_TAG)) return;
    const cmd = msg.readUInt32LE(4);
    const errCode = msg.readInt32LE(24);
    const body = msg.subarray(32);

    if (cmd === IOT_CMD.OPEN_RES) {
      if (errCode !== 0) return shutdown(1, `session open refused: ${errCode}`);
      log('session open');
      if (helloOnly) return shutdown(0, 'TEST OK: camera speaks kp2p on port 10000');

      pingHandle = setInterval(() => sendIot(IOT_CMD.PING, Buffer.alloc(96)), PING_INTERVAL_MS);
      if (opts.auth3 || user.length >= 32 || wirePass.length >= 32) {
        sendApi(API_CMD.AUTH3_REQ, buildAuth3Payload(user, wirePass), true);
      } else {
        sendApi(API_CMD.AUTH_REQ, Buffer.concat([encryptLegacyBlock(user), encryptLegacyBlock(wirePass)]));
      }
      return;
    }

    if (cmd === IOT_CMD.PING) {
      sendIot(IOT_CMD.PONG, Buffer.alloc(96));
      return;
    }

    if (cmd === IOT_CMD.DATA || cmd === IOT_CMD.DATA_PRIOR) {
      handleIotPayload(body);
    }
  };

  setTimeout(() => {
    if (!streamStartedAt && !helloOnly) shutdown(1, 'timeout waiting for video');
  }, CONNECT_TIMEOUT_MS).unref();
}

run();
