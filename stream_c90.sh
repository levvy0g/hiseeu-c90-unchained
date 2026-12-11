#!/usr/bin/env bash
set -euo pipefail

# Local KP2P -> RTSP stream wrapper for standalone Hiseeu C90 / EseeCloud (monopoly=1) cameras.
# - Probes TCP :10000 before spawning kp2p.js or ffmpeg so sleeping cameras do not leak FIFO-blocked ffmpeg processes.
# - Resamples the camera's 8 kHz mono AAC audio to 48 kHz AAC so Chrome/Safari MSE playback and seeking work cleanly.
#
# Required env vars:
#   HISEEU_HOST      Camera LAN IP (e.g. 192.168.1.50)
#   HISEEU_ESEEID    10-digit EseeCloud ID
#
# Optional env vars:
#   HISEEU_USER          default: admin
#   HISEEU_PASS_FILE     default: $HOME/.config/hiseeu/kp2p.pass
#   HISEEU_CH            default: 0
#   HISEEU_STREAM        default: $1 or 0 (0 = 2K main, 1 = 800x448 sub)
#   HISEEU_RTSP_PATH     default: $2 or hiseeu_c90
#   HISEEU_RTSP_BASE     default: rtsp://127.0.0.1:8554
#   HISEEU_ENABLE_AUDIO  default: 1 for stream 0, 0 for stream 1
#   HISEEU_TALK_SOCK     optional Unix socket path for VOP2P two-way audio + siren/spotlight control
#   HISEEU_PROBE_POLL_S  seconds between TCP :10000 wake polls while sleeping (default: 2)

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST="${HISEEU_HOST:?Set HISEEU_HOST to your camera LAN IP (e.g. 192.168.1.50)}"
ESEEID="${HISEEU_ESEEID:?Set HISEEU_ESEEID to your 10-digit Cloud ID}"
USER="${HISEEU_USER:-admin}"
PASS_FILE="${HISEEU_PASS_FILE:-$HOME/.config/hiseeu/kp2p.pass}"
CH="${HISEEU_CH:-0}"
STREAM="${1:-${HISEEU_STREAM:-0}}"
PATH_NAME="${2:-${HISEEU_RTSP_PATH:-hiseeu_c90}}"
RTSP_BASE="${HISEEU_RTSP_BASE:-rtsp://127.0.0.1:8554}"
RTSP_URL="${HISEEU_RTSP_URL:-${RTSP_BASE}/${PATH_NAME}}"
PROBE_POLL_S="${HISEEU_PROBE_POLL_S:-2}"

if [ "$STREAM" = "0" ]; then DEFAULT_AUDIO=1; else DEFAULT_AUDIO=0; fi
ENABLE_AUDIO="${HISEEU_ENABLE_AUDIO:-$DEFAULT_AUDIO}"
TALK_SOCK="${HISEEU_TALK_SOCK:-}"

AUDIO_DIR=""
cleanup() {
  pkill -P $$ 2>/dev/null || true
  if [ -n "$AUDIO_DIR" ]; then rm -rf "$AUDIO_DIR"; fi
}
trap 'cleanup; exit 0' EXIT INT TERM

# Wait until TCP :10000 actually accepts connections before creating FIFOs or launching ffmpeg.
# Battery-powered C90s stay on Wi-Fi while asleep (ping responds) but refuse TCP :10000 until PIR wakes them.
probe_port() {
  node -e '
    const net = require("node:net");
    const s = net.createConnection({ host: process.argv[1], port: 10000 });
    s.setTimeout(1500);
    s.once("connect", () => { s.destroy(); process.exit(0); });
    s.once("timeout", () => { s.destroy(); process.exit(1); });
    s.once("error", () => { s.destroy(); process.exit(1); });
  ' "$HOST"
}

logged_sleep=0
while ! probe_port; do
  if [ "$logged_sleep" = "0" ]; then
    echo "[stream_c90] ${PATH_NAME} (${HOST}:10000) sleeping or unreachable; polling every ${PROBE_POLL_S}s" >&2
    logged_sleep=1
  fi
  sleep "$PROBE_POLL_S"
done

KP2P_ARGS=(
  --host "$HOST"
  --user "$USER"
  --passfile "$PASS_FILE"
  --eseeid "$ESEEID"
  --ch "$CH"
  --stream "$STREAM"
  --out -
)
if [ -n "$TALK_SOCK" ]; then
  KP2P_ARGS+=(--talk-sock "$TALK_SOCK")
fi

FFMPEG_IN_OPTS=(
  -fflags +nobuffer
  -flags low_delay
  -use_wallclock_as_timestamps 1
)
VIDEO_SETTS="setts=pts=if(eq(N\,0)\,0\,max(PREV_OUTPTS+1\,PTS-STARTPTS)):dts=if(eq(N\,0)\,0\,max(PREV_OUTDTS+1\,PTS-STARTPTS))"

if [ "$ENABLE_AUDIO" = "1" ]; then
  AUDIO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hiseeu_${PATH_NAME}.XXXXXX")"
  AUDIO_FIFO="$AUDIO_DIR/audio.aac"
  mkfifo -m 600 "$AUDIO_FIFO"
  KP2P_ARGS+=(--audio-out "$AUDIO_FIFO")

  node "$SCRIPT_DIR/kp2p.js" "${KP2P_ARGS[@]}" \
  | ffmpeg -hide_banner -loglevel warning \
    "${FFMPEG_IN_OPTS[@]}" \
    -probesize 16384 -analyzeduration 1500000 \
    -blocksize 256 \
    -f hevc -i pipe:0 \
    "${FFMPEG_IN_OPTS[@]}" \
    -thread_queue_size 512 \
    -probesize 2048 -analyzeduration 500000 \
    -f aac -i "$AUDIO_FIFO" \
    -map 0:v:0 -map 1:a:0 \
    -c:v copy -bsf:v "$VIDEO_SETTS" \
    -c:a aac -ar 48000 -ac 1 -b:a 64k \
    -flush_packets 1 \
    -f rtsp -rtsp_transport tcp "$RTSP_URL"
else
  node "$SCRIPT_DIR/kp2p.js" "${KP2P_ARGS[@]}" \
  | ffmpeg -hide_banner -loglevel warning \
    "${FFMPEG_IN_OPTS[@]}" \
    -probesize 16384 -analyzeduration 1500000 \
    -blocksize 256 \
    -f hevc -i pipe:0 \
    -c:v copy -bsf:v "$VIDEO_SETTS" \
    -flush_packets 1 \
    -f rtsp -rtsp_transport tcp "$RTSP_URL"
fi
