# hiseeu-c90-unchained

Local 2K HEVC video, live audio, two-way talkback, and siren/spotlight control for standalone EseeCloud / Juan `monopoly=1` (`JAB...` serial) battery and solar IP cameras, tested on the Hiseeu C90. Feeds directly into Frigate, go2rtc, or MediaMTX over LAN with no vendor cloud and no firmware flashing.

![Local 2560x1440 HEVC frame pulled from a WAN-blocked Hiseeu C90 over TCP 10000](assets/c90-local-2k.jpg)

*2560x1440 main stream captured locally over KP2P with router WAN access blocked (note the offline RTC reset in the corner).*

## Battery and sleep behavior

Streaming works on battery while the camera is awake, though keeping a 24/7 stream open drains the pack quickly. Plug it into USB power (or a steady solar supply) if you want continuous recording.

When a battery C90 enters sleep mode:
- It stays joined to Wi-Fi and still answers ICMP ping (`ttl=255`, ~500-900 ms RTT).
- TCP port `10000` closes and returns `ECONNREFUSED`.
- PIR motion wakes the camera and reopens TCP `10000` even with WAN access blocked at the router.
- Both `stream_c90.sh` and `bridge.js` probe TCP `10000` every 2 seconds before spawning `kp2p.js` or `ffmpeg`, so sleeping cameras reconnect on wake without leaking FIFO-blocked `ffmpeg` processes.

## What is actually open on the camera

Port 554, 80, 8899, ONVIF, HTTP, bubble, go2rtc's `eseecloud://` source, and UDP discovery are all absent on standalone C90 firmware. The only open port is TCP `10000`, speaking Juan/EseeCloud KP2P over WebSocket.

Four protocol quirks you hit right away:

1. **Case-sensitive HTTP upgrade parser.** Node's built-in undici `WebSocket` sends lowercase `sec-websocket-key:` and `permessage-deflate`, and the camera closes the socket with 0 bytes. Sending Title-Case headers (`Sec-WebSocket-Key:`) over a raw `net.Socket` returns `HTTP/1.1 101 Switching Protocols`. `kp2p.js` implements raw RFC 6455 framing over `net.Socket` with zero npm dependencies.

   ```text
   # lowercase headers -> immediate TCP EOF (0 bytes)
   GET / HTTP/1.1
   upgrade: websocket
   connection: Upgrade
   sec-websocket-key: ...

   # title-case headers -> HTTP/1.1 101 Switching Protocols
   GET / HTTP/1.1
   Host: <cam-ip>:10000
   Upgrade: websocket
   Connection: Upgrade
   Sec-WebSocket-Key: ...
   Sec-WebSocket-Version: 13
   ```

2. **Salted MD5 wire password.** Standalone cameras (`monopoly=1` in EseeCloud's device API, `JAB...` serial) reject the raw 6-character `device_password`. The client hashes it first:

   ```text
   md5(eseeid + device_password + "JAE&.^F12")
   ```

3. **`AUTH3_REQ` instead of legacy `AUTH_REQ`.** Because the MD5 hex string is 32 bytes, legacy `AUTH_REQ` (`cmd=10`, AES-128-ECB) returns `-20`. The camera expects `AUTH3_REQ` (`cmd=140`): a 2048-byte zero-padded payload (`1024B` username + `1024B` hash) inside `IOT_DATA_PRIOR` (`iot_cmd=43`), answering `cmd=141` with `result=0`.

4. **Keep-alive pings.** The camera sends `IOT_PING` (`17`) frames during a live session and drops the socket if it does not receive `IOT_PONG` (`18`) back.

## Pull credentials from EseeCloud once

You need each camera's 10-digit Cloud ID (`eseeid`) and the 6-character `device_password` provisioned during pairing.

1. Open `https://v.dvr163.com/?type=hiseeu#/` in a browser, open DevTools -> Network -> Fetch/XHR, and sign in.
2. Inspect the JSON response for:

   ```text
   https://openapi.dvr163.com/device/device?method=list_v3...
   ```

3. Read `eseeid`, `device_user` (usually `admin`), and `device_password` (6 chars) from `list[0]`. If you have multiple cameras, each one appears as its own entry (`list[0]`, `list[1]`, ...) with its own `eseeid` and 6-character `device_password`. Save each password to a separate `chmod 600` file:

   ```sh
   mkdir -p ~/.config/hiseeu && chmod 700 ~/.config/hiseeu
   (umask 077; read -rs -p "6-char password: " P; printf '%s' "$P" > ~/.config/hiseeu/kp2p.pass; unset P; echo)
   ```

4. Close EseeCloud. You do not need the portal again.

**Troubleshooting `code=-20`:**
- `code=-20` means the 6-character `device_password` does not match what the camera holds.
- The EseeCloud iOS app has no Device Password menu for standalone C90s, so pull it from `list_v3` on `v.dvr163.com`.
- Common factory defaults (`123456`, `admin`, `888888`, `000000`) fail on `monopoly=1` cameras.

## Direct camera test

Needs Node.js 18+ and `ffmpeg`/`ffprobe`. Run the protocol handshake first:

```sh
node kp2p.js --host YOUR_CAMERA_IP --hello
```

Pull 4 seconds off main (`--stream 0`, 2560x1440) and sub (`--stream 1`, 800x448):

```sh
node kp2p.js --host YOUR_CAMERA_IP --user admin \
  --passfile ~/.config/hiseeu/kp2p.pass \
  --eseeid YOUR_CLOUD_ID --ch 0 --stream 0 --seconds 4 --out main.h265

node kp2p.js --host YOUR_CAMERA_IP --user admin \
  --passfile ~/.config/hiseeu/kp2p.pass \
  --eseeid YOUR_CLOUD_ID --ch 0 --stream 1 --seconds 4 --out sub.h265
```

Sample output:

```text
[c90] handshake OK
[c90] session open
[c90] login OK (auth3)
[c90] requesting ch=0 stream=0
[c90] live ack cmd=31 result=0
[c90] stream: codec=H265 2560x1440 15 fps, ch=0
[c90] first key frame received
[c90] done: 58 frames, 28196 bytes
```

The camera serves `--stream 0` and `--stream 1` concurrently on two separate sessions.

## Live audio, two-way talkback, and siren/spotlight

`kp2p.js` handles camera audio, VOP2P speaker talkback, and spotlight/siren controls over the same KP2P session:

- **Live camera audio (`ftype === 0`):** Pass `--audio-out /tmp/c90.aac.fifo` (file or named FIFO). `kp2p.js` writes raw ADTS AAC frames from the camera, injects silent ADTS frames during gaps so `ffmpeg` never stalls, and automatically reopens the FIFO if the reader restarts.
- **Two-way talkback (`VOP2P`, `cmd=60/61`):** Pass `--talk-sock /tmp/c90.sock`. Clients connect to that Unix domain socket using 5-byte framed messages (`u8 type + u32BE len + payload`):
  - `0x01 CALL`: JSON `{"priority":"normal","timeout_s":60}` opens half-duplex talkback (`VOP2P_CALL`) and ducks incoming camera audio to silence while you speak.
  - `0x02 AUDIO`: raw 8 kHz mono G.711 A-law (`alaw`), paced into 20 ms (160 B) or 40 ms (320 B) `MARF` `headType=2` packets.
  - `0x03 HANGUP`: ends talkback (`VOP2P_HANGUP`).
  - `0x04 STATUS`: returns current talk floor state as JSON.
- **Siren and spotlight (`SETUP` `cmd=80` / `SETUP2` `cmd=150`):** Send a `0x05 CONTROL` frame over `--talk-sock` with JSON `{"action":"spotlight","on":true}` or `{"action":"siren","on":true,"duration_s":10}` (verified on C90 firmware using `R/LightManCtrl` and `R/SoundManCtrl`). When using `bridge.js`, trigger them over HTTP:

  ```sh
  curl -X POST http://127.0.0.1:9000/control/hiseeu_c90/spotlight -d '{"on":true}'
  curl -X POST http://127.0.0.1:9000/control/hiseeu_c90/spotlight -d '{"on":false}'
  curl -X POST http://127.0.0.1:9000/control/hiseeu_c90/siren -d '{"on":true,"duration_s":5}'
  curl -X POST http://127.0.0.1:9000/control/hiseeu_c90/siren -d '{"on":false}'
  ```

Run the included unit tests (Node built-in test runner, no dependencies):

```sh
node --test test_kp2p_vop2p.js
```

## Browser playback fixes (`hvc1` and 48 kHz AAC)

Two raw C90 stream quirks break browser MSE playback and Frigate timeline seeking if you copy everything verbatim:

1. **8 kHz mono AAC audio:** The C90 outputs `AAC 8000 Hz 1ch`. Chrome and Safari MSE players stall or fail to scrub recordings with 8 kHz AAC. Resample audio to 48 kHz AAC (`-c:a aac -ar 48000 -ac 1 -b:a 64k`) for MSE/HLS/recordings, and add an Opus track in `go2rtc` for WebRTC.
2. **HEVC MP4 codec tag:** When stream-copying 2K HEVC into `.mp4` segments (such as Frigate recordings), pass `-tag:v hvc1` so Safari and iOS decoders accept the MP4 container instead of rejecting `hev1`.
3. **Low-bitrate probing and monotonic timestamps:** Keep `-blocksize 256 -probesize 16384 -analyzeduration 1500000` (a still/dark room drops to ~1-2 KB/s, starving `ffmpeg`'s default 32 KB buffer) and the `setts` bitstream filter in `stream_c90.sh` (forces `PTS == DTS` so MediaMTX WebRTC does not reject the stream for non-existent B-frames).

## Option 1: MediaMTX bridge (RTSP + WebRTC)

Edit `YOUR_CAMERA_IP` and `YOUR_CLOUD_ID` in `mediamtx.yml` (or see `examples/mediamtx-multi.yml` for two cameras) and run:

```sh
mediamtx ./mediamtx.yml
```

`mediamtx.yml` calls `./stream_c90.sh`, which handles the TCP `10000` sleep poll, resamples audio to 48 kHz AAC, and publishes both paths:

```sh
ffprobe -v error -rtsp_transport tcp -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate -of compact rtsp://127.0.0.1:8554/hiseeu_c90
# stream|codec_name=hevc|codec_type=video|width=2560|height=1440|r_frame_rate=15/1
# stream|codec_name=aac|codec_type=audio|sample_rate=48000

ffprobe -v error -rtsp_transport tcp -show_entries stream=codec_type,codec_name,width,height,r_frame_rate -of compact rtsp://127.0.0.1:8554/hiseeu_c90_sub
# stream|codec_name=hevc|codec_type=video|width=800|height=448|r_frame_rate=15/1
```

WebRTC test pages served by MediaMTX:
- `http://127.0.0.1:8889/hiseeu_c90/`
- `http://127.0.0.1:8889/hiseeu_c90_sub/`

## Option 2: `bridge.js` + go2rtc / Frigate

For Docker or multi-camera Frigate setups, `bridge.js` runs separate single-input `ffmpeg` pipelines for video (`/<name>.ts`) and 48 kHz AAC audio (`/<name>.aac`) so a stalled audio FIFO can never block video, exposes `/health`, and relays siren/spotlight HTTP calls.

Single camera:

```sh
C90_HOST=192.168.1.50 C90_ESEEID=YOUR_CLOUD_ID C90_PASS_FILE=~/.config/hiseeu/kp2p.pass node bridge.js
```

Multiple cameras (copy `examples/cameras.example.json` to `cameras.json`):

```sh
C90_CONFIG=./cameras.json node bridge.js
```

Complete configs are in `examples/`:
- `examples/go2rtc.yaml`: `bridge.js` HTTP inputs (HEVC + 48 kHz AAC + Opus + optional H.264 stream) and a direct `exec:` fallback.
- `examples/frigate.yml`: Frigate detect on `800x448` sub-stream + 2K main recording with `-tag:v hvc1` and 48 kHz AAC.
- `examples/mediamtx-multi.yml`: Two-camera MediaMTX setup.

Minimal Frigate camera block:

```yaml
cameras:
  front_yard:
    ffmpeg:
      output_args:
        record: -f segment -segment_time 10 -segment_format mp4 -reset_timestamps 1 -strftime 1 -c:v copy -tag:v hvc1 -c:a aac -ar 48000 -ac 1 -b:a 64k
      inputs:
        - path: rtsp://127.0.0.1:8554/hiseeu_c90_sub
          input_args: preset-rtsp-restream
          roles:
            - detect
        - path: rtsp://127.0.0.1:8554/hiseeu_c90
          input_args: preset-rtsp-restream
          roles:
            - record
    detect:
      enabled: true
      width: 800
      height: 448
      fps: 5
```

If Frigate runs in Docker without `network_mode: host`, point `rtspAddress` (or `HTTP_BIND` in `bridge.js`) at your Docker bridge or LAN IP instead of `127.0.0.1`.

## Block WAN access at the router

Once your local stream works:

1. Reserve a static DHCP lease for the camera's MAC address.
2. Add IPv4 firewall rules blocking both `LAN -> WAN` and `WAN -> LAN` (all protocols) for the camera's IP. That stops OTA firmware updates from closing port `10000` later.
3. Do not use Wi-Fi MAC filtering. That kicks the camera off your LAN completely.
4. Power-cycle the camera with the firewall rules active and confirm the local bridge reconnects on its own.

Do not port-forward TCP `10000` to the internet. KP2P has no TLS.

## License

MIT.
