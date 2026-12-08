# hiseeu-c90-unchained

Local RTSP and WebRTC for a standalone Hiseeu C90 camera without EseeCloud.

Before you do anything: plug the camera into wall power and turn continuous recording ON in the EseeCloud app while it still has internet. If it's left in battery sleep mode it shuts Wi-Fi down and port 10000 won't answer at all. Don't lock yourself out before changing that setting.

## What's actually open on the C90

Port 554, 80, 8899, ONVIF, HTTP, bubble, eseecloud in go2rtc, UDP discovery: none of it exists on this firmware. The only open port on the camera is TCP `10000`, speaking Juan/EseeCloud KP2P over WebSocket.

A few firmware quirks you hit immediately on a standalone C90:

1. The embedded HTTP parser on port 10000 is case-sensitive. Node's built-in undici `WebSocket` sends lowercase `sec-websocket-key:` and `permessage-deflate`, and the camera closes the TCP socket with 0 bytes. Sending Title-Case `Sec-WebSocket-Key:` over a raw `net.Socket` gets `HTTP/1.1 101 Switching Protocols`. `kp2p.js` talks raw RFC 6455 over `net.Socket` with zero dependencies.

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

2. Standalone C90 cameras (`monopoly=1` in EseeCloud's device API, `JAB...` serial) don't authenticate with their raw 6-character `device_password`. The client has to hash it first:

```text
md5(eseeid + device_password + "JAE&.^F12")
```

3. Because that MD5 hex string is 32 characters, legacy `AUTH_REQ` (`cmd=10`, AES-128-ECB) always returns `-20`. The camera expects `AUTH3_REQ` (`cmd=140`): a 2048-byte zero-padded payload (`1024B` username + `1024B` derived hash) wrapped in `IOT_DATA_PRIOR` (`iot_cmd=43`). It answers `cmd=141` with `result=0`.

4. The camera periodically sends `IOT_PING` (`17`) frames and expects `IOT_PONG` (`18`) back to keep the stream alive.

## Get your credentials off EseeCloud once

You need your camera's 10-digit Cloud ID (`eseeid`) and the 6-character `device_password` EseeCloud provisioned on it when you paired it.

Open `https://v.dvr163.com/?type=hiseeu#/` in a browser, open DevTools -> Network -> Fetch/XHR, and log in. Find the response for:

```text
https://openapi.dvr163.com/device/device?method=list_v3...
```

Pull `eseeid`, `device_user` (almost always `admin`), and `device_password` (6 chars) from `list[0]`. Save just the 6-char password to a `chmod 600` file:

```sh
mkdir -p ~/.config/hiseeu && chmod 700 ~/.config/hiseeu
(umask 077; read -rs -p "6-char password: " P; printf '%s' "$P" > ~/.config/hiseeu/kp2p.pass; unset P; echo)
```

Close EseeCloud. You won't need it again.

## Test the camera directly

Needs Node.js 18+, `ffmpeg`/`ffprobe`, and [MediaMTX](https://github.com/bluenviron/mediamtx/releases).

```sh
node kp2p.js --host YOUR_CAMERA_IP --hello
```

Then pull a 4-second test clip off main (`--stream 0`) and sub (`--stream 1`):

```sh
node kp2p.js --host YOUR_CAMERA_IP --user admin \
  --passfile ~/.config/hiseeu/kp2p.pass \
  --eseeid YOUR_CLOUD_ID --ch 0 --stream 0 --seconds 4 --out main.h265

node kp2p.js --host YOUR_CAMERA_IP --user admin \
  --passfile ~/.config/hiseeu/kp2p.pass \
  --eseeid YOUR_CLOUD_ID --ch 0 --stream 1 --seconds 4 --out sub.h265
```

Actual output from my C90:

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

The C90 serves `--stream 0` and `--stream 1` at the same time without refusing the second session.

## MediaMTX bridge (RTSP + browser WebRTC)

Replace `YOUR_CAMERA_IP` and `YOUR_CLOUD_ID` in `mediamtx.yml` and run:

```sh
mediamtx ./mediamtx.yml
```

Two `ffmpeg` flags in `mediamtx.yml` are there on purpose, don't strip them:
- `-blocksize 256 -probesize 16384 -analyzeduration 1500000`: in a dark/still room the C90 drops to ~1-2 KB/s, which starves `ffmpeg`'s default 32 KB pipe buffer past MediaMTX's read timeout.
- `-bsf:v "setts=..."`: forces monotonic `PTS == DTS` with zero re-encoding. Without it, `-use_wallclock_as_timestamps 1` on raw Annex-B HEVC occasionally emits `DTS != PTS`, which makes MediaMTX close WebRTC viewers with `WebRTC doesn't support H265 streams with B-frames` even though there are no B-frames.

Check both local RTSP streams:

```sh
ffprobe -v error -rtsp_transport tcp -show_entries stream=codec_name,width,height,r_frame_rate,pix_fmt -of compact rtsp://127.0.0.1:8554/hiseeu_c90
# stream|codec_name=hevc|width=2560|height=1440|pix_fmt=yuvj420p|r_frame_rate=15/1

ffprobe -v error -rtsp_transport tcp -show_entries stream=codec_name,width,height,r_frame_rate,pix_fmt -of compact rtsp://127.0.0.1:8554/hiseeu_c90_sub
# stream|codec_name=hevc|width=800|height=448|pix_fmt=yuvj420p|r_frame_rate=15/1
```

Browser playback via MediaMTX WebRTC (Chrome/Safari, native H.265):
- `http://127.0.0.1:8889/hiseeu_c90/`
- `http://127.0.0.1:8889/hiseeu_c90_sub/`

## Frigate config

Run detect on the 800x448 sub-stream (~145 kbps) and record on the 2K main stream:

```yaml
cameras:
  hiseeu_c90:
    ffmpeg:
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

If Frigate is in Docker without `network_mode: host`, change `rtspAddress` in `mediamtx.yml` from `127.0.0.1:8554` to your LAN or Docker bridge IP.

## Cut its internet access

After verifying your local stream, assign a static DHCP lease to the camera's MAC and block WAN (internet) traffic to its IP at your router (`LAN -> WAN` and `WAN -> LAN`, all protocols) so OTA firmware updates can't silently kill port 10000 later.

Don't use Wi-Fi MAC filtering for this. That kicks it off your LAN completely. Use IPv4 firewall filtering between LAN and WAN.

Power-cycle the camera once the firewall rule is up (unplug USB and cycle its power switch/button if the internal battery keeps it alive) and make sure MediaMTX reconnects on its own with no internet. Mine came back up on both streams after a cold boot with WAN blocked.

Audio frames (`ftype === 0`) are ignored by `kp2p.js` (video only). And obviously don't port-forward `10000` to the internet, there's no TLS on KP2P.

## License

MIT.
