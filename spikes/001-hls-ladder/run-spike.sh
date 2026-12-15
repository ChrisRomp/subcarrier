#!/usr/bin/env bash
set -euo pipefail

# Spike 001: Bounded HDHomeRun -> FFmpeg HLS ladder run inside subcarrier:local.
# Accepts tuner base URL and channel via CLI flags or environment variables.
# Never hardcodes or logs private tuner IPs or DeviceAuth tokens.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

TUNER_BASE_URL="${TUNER_BASE_URL:-}"
CHANNEL="${CHANNEL:-2.1}"
TUNER_PATH="${TUNER_PATH:-tuner0}"
TRANSCODE_PROFILE="${TRANSCODE_PROFILE:-mobile}"
DURATION_SECONDS="${DURATION_SECONDS:-50}"
DOCKER_IMAGE="${DOCKER_IMAGE:-subcarrier:local}"
SPIKE_OUT_DIR="${SPIKE_OUT_DIR:-${SCRIPT_DIR}/.out}"
BUILD_IMAGE="false"
DRY_RUN="false"

CONTAINER_NAME=""
DOCKER_PID=""
RAW_STDERR=""
CLEANED_UP="false"

usage() {
  cat <<'EOF'
Usage: run-spike.sh [options]

Options:
  --tuner-url URL       HDHomeRun base URL (e.g. http://<tuner-ip>, <tuner-ip>, or http://<tuner-ip>:5004)
                        or set TUNER_BASE_URL env var (required)
  --channel NUM         Virtual channel number (default: 2.1, or CHANNEL env var)
  --tuner NAME          Explicit tuner path, e.g. tuner0 or tuner1 (default: tuner0; /auto/ forbidden)
  --transcode PROFILE   HDHomeRun EXTEND transcode profile (default: mobile; allowed: heavy, mobile,
                        internet720, internet540, internet480, internet360, internet240, none)
  --duration SEC        Bounded run duration in seconds (default: 50)
  --out-dir DIR         Host output directory (default: spikes/001-hls-ladder/.out)
  --image NAME          Docker image tag (default: subcarrier:local)
  --build               Rebuild Docker image before running
  --dry-run             Validate options and print sanitized resolved config without running
  -h, --help            Show this help
EOF
}

require_value() {
  local opt="$1"
  if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
    echo "ERROR: Option ${opt} requires a value." >&2
    usage >&2
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tuner-url) require_value "$@"; TUNER_BASE_URL="$2"; shift 2 ;;
    --channel) require_value "$@"; CHANNEL="$2"; shift 2 ;;
    --tuner) require_value "$@"; TUNER_PATH="$2"; shift 2 ;;
    --transcode) require_value "$@"; TRANSCODE_PROFILE="$2"; shift 2 ;;
    --duration) require_value "$@"; DURATION_SECONDS="$2"; shift 2 ;;
    --out-dir) require_value "$@"; SPIKE_OUT_DIR="$2"; shift 2 ;;
    --image) require_value "$@"; DOCKER_IMAGE="$2"; shift 2 ;;
    --build) BUILD_IMAGE="true"; shift ;;
    --dry-run) DRY_RUN="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "${TUNER_BASE_URL}" ]]; then
  echo "ERROR: --tuner-url or TUNER_BASE_URL is required." >&2
  exit 2
fi

if [[ "${TUNER_PATH}" == "auto" || "${TUNER_PATH}" == "/auto/"* || ! "${TUNER_PATH}" =~ ^tuner[0-9]+$ ]]; then
  echo "ERROR: --tuner must be an explicit tuner path like tuner0 or tuner1 (never /auto/)." >&2
  exit 2
fi

if ! [[ "${CHANNEL}" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "ERROR: --channel must be a numeric virtual channel like 2 or 2.1." >&2
  exit 2
fi

case "${TRANSCODE_PROFILE}" in
  ""|none|heavy|mobile|internet720|internet540|internet480|internet360|internet240) ;;
  *)
    echo "ERROR: --transcode must be one of: heavy, mobile, internet720, internet540, internet480, internet360, internet240, none." >&2
    exit 2
    ;;
esac

if ! [[ "${DURATION_SECONDS}" =~ ^[0-9]+$ ]] || (( DURATION_SECONDS < 10 || DURATION_SECONDS > 300 )); then
  echo "ERROR: --duration must be an integer between 10 and 300 seconds." >&2
  exit 2
fi

# Normalize --out-dir to an absolute path for Docker bind mounts.
SPIKE_OUT_DIR="$(python3 -c 'import os, sys; print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "${SPIKE_OUT_DIR}")"

# Normalize URLs via Python urllib.parse:
# - supports scheme-less host[:port] (defaults to http)
# - status API on default port (80/443)
# - stream endpoint maps omitted port or base port 80/443 to :5004
# - rejects paths (other than /), query strings, fragments, userinfo, and unsupported schemes
PARSED_URL_OUTPUT=""
if ! PARSED_URL_OUTPUT="$(python3 -c '
import sys
from urllib.parse import urlsplit

raw = sys.argv[1].strip()
if not raw or any(ch.isspace() for ch in raw):
    raise SystemExit("ERROR: --tuner-url must not be empty or contain whitespace.")

candidate = raw if "://" in raw else f"http://{raw}"
parsed = urlsplit(candidate)

if parsed.scheme not in ("http", "https"):
    raise SystemExit(f"ERROR: --tuner-url scheme must be http or https (got {parsed.scheme!r}).")
if parsed.username is not None or parsed.password is not None:
    raise SystemExit("ERROR: --tuner-url must not include credentials.")
if parsed.path not in ("", "/"):
    raise SystemExit("ERROR: --tuner-url must not include a path.")
if parsed.query or parsed.fragment or "?" in candidate or "#" in candidate:
    raise SystemExit("ERROR: --tuner-url must not include a query string or fragment.")
if not parsed.hostname:
    raise SystemExit("ERROR: --tuner-url is missing a valid hostname.")

try:
    port = parsed.port
except ValueError:
    raise SystemExit("ERROR: --tuner-url contains an invalid port.")

host = parsed.hostname
netloc_host = f"[{host}]" if ":" in host else host
scheme = parsed.scheme
status_url = f"{scheme}://{netloc_host}/status.json"

if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
    stream_port = 5004
else:
    stream_port = port

stream_base = f"{scheme}://{netloc_host}:{stream_port}"
print(f"{scheme}\t{host}\t{status_url}\t{stream_base}\t{stream_port}")
' "${TUNER_BASE_URL}")"; then
  exit 2
fi

IFS=$'\t' read -r SCHEME TUNER_HOST STATUS_URL STREAM_BASE STREAM_PORT <<< "${PARSED_URL_OUTPUT}"

STREAM_URL="${STREAM_BASE}/${TUNER_PATH}/v${CHANNEL}"
STREAM_TEMPLATE="${SCHEME}://<TUNER_HOST>:${STREAM_PORT}/${TUNER_PATH}/v${CHANNEL}"
if [[ -n "${TRANSCODE_PROFILE}" ]]; then
  STREAM_URL="${STREAM_URL}?transcode=${TRANSCODE_PROFILE}"
  STREAM_TEMPLATE="${STREAM_TEMPLATE}?transcode=${TRANSCODE_PROFILE}"
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "status_url=${SCHEME}://<TUNER_HOST>/status.json"
  echo "stream_url=${STREAM_TEMPLATE}"
  echo "out_dir=${SPIKE_OUT_DIR}"
  echo "tuner=${TUNER_PATH}"
  echo "channel=${CHANNEL}"
  echo "transcode=${TRANSCODE_PROFILE}"
  echo "duration=${DURATION_SECONDS}"
  exit 0
fi

cleanup() {
  if [[ "${CLEANED_UP}" == "true" ]]; then
    return
  fi
  CLEANED_UP="true"
  if [[ -n "${CONTAINER_NAME}" ]]; then
    docker stop -t 5 "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${DOCKER_PID}" ]]; then
    wait "${DOCKER_PID}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${RAW_STDERR}" ]]; then
    rm -f "${RAW_STDERR}"
  fi
}

on_signal() {
  local sig="$1"
  cleanup
  trap - "${sig}" EXIT
  case "${sig}" in
    HUP) exit 129 ;;
    INT) exit 130 ;;
    TERM) exit 143 ;;
    *) exit 1 ;;
  esac
}

trap cleanup EXIT
trap 'on_signal HUP' HUP
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

# 1. Confirm the explicit tuner is idle before opening a stream.
echo "[spike] Checking tuner status for ${TUNER_PATH}..."
STATUS_JSON="$(curl -fsS --max-time 5 "${STATUS_URL}")"
TUNER_STATE="$(python3 -c '
import json, sys
target = sys.argv[1]
items = json.loads(sys.argv[2])
for item in items:
    if item.get("Resource") == target:
        busy = any(k in item for k in ("VctNumber", "TargetIP", "Frequency"))
        print("busy" if busy else "idle")
        sys.exit(0)
print("missing")
' "${TUNER_PATH}" "${STATUS_JSON}")"

if [[ "${TUNER_STATE}" != "idle" ]]; then
  echo "ERROR: ${TUNER_PATH} is not idle (state=${TUNER_STATE}). Aborting without opening stream." >&2
  exit 1
fi
echo "[spike] Confirmed ${TUNER_PATH} is idle."

# 2. Ensure pinned container image exists.
if [[ "${BUILD_IMAGE}" == "true" ]] || ! docker image inspect "${DOCKER_IMAGE}" >/dev/null 2>&1; then
  echo "[spike] Building ${DOCKER_IMAGE} from ${REPO_ROOT}/Dockerfile..."
  docker build -t "${DOCKER_IMAGE}" "${REPO_ROOT}"
fi

# 3. Allocate a fresh generation-specific output directory with narrow permissions.
# Parent output directory is 0700 (host user only); generation dirs are 0770 so
# container USER node can write when launched with --group-add "$(id -g)" while
# keeping host-user ownership for cleanup.
HOST_GID="$(id -g)"
GEN_ID="gen-$(date -u +%Y%m%dT%H%M%SZ)-$$"
GEN_HOST_DIR="${SPIKE_OUT_DIR}/${GEN_ID}"
mkdir -p "${SPIKE_OUT_DIR}"
chmod 0700 "${SPIKE_OUT_DIR}"
mkdir -p "${GEN_HOST_DIR}/720p" "${GEN_HOST_DIR}/540p" "${GEN_HOST_DIR}/360p"
chmod 0770 "${GEN_HOST_DIR}" "${GEN_HOST_DIR}/720p" "${GEN_HOST_DIR}/540p" "${GEN_HOST_DIR}/360p"

CONTAINER_NAME="subcarrier-spike-${GEN_ID}"
RAW_STDERR="${GEN_HOST_DIR}/ffmpeg.stderr.raw.log"
SANITIZED_STDERR="${GEN_HOST_DIR}/ffmpeg.stderr.log"
STATS_LOG="${GEN_HOST_DIR}/docker.stats.log"
TIMING_JSON="${GEN_HOST_DIR}/timing.json"
INSPECT_JSON="${GEN_HOST_DIR}/inspect.json"

# 4. Launch FFmpeg HLS ladder inside subcarrier:local (non-root USER node).
# Aligned 720p/540p/360p H.264 + stereo AAC 48k, 2s segments, list_size 12,
# delete_threshold 4, no append_list, independent_segments, closed 60-frame GOP at 30000/1001 fps.
echo "[spike] Starting ${DOCKER_IMAGE} container (${GEN_ID}) for ${DURATION_SECONDS}s on ${TUNER_PATH}/v${CHANNEL} (${TRANSCODE_PROFILE})..."
START_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"

docker run --rm --init \
  --name "${CONTAINER_NAME}" \
  --group-add "${HOST_GID}" \
  -v "${GEN_HOST_DIR}:/hls/${GEN_ID}" \
  --entrypoint ffmpeg \
  "${DOCKER_IMAGE}" \
  -hide_banner -loglevel warning -stats_period 5 \
  -fflags +genpts+discardcorrupt \
  -i "${STREAM_URL}" \
  -filter_complex "[0:v]fps=30000/1001,split=3[v720in][v540in][v360in];[v720in]scale=1280:720:flags=bicubic[v720];[v540in]scale=960:540:flags=bicubic[v540];[v360in]scale=640:360:flags=bicubic[v360]" \
  -map "[v720]" -map 0:a:0 \
  -map "[v540]" -map 0:a:0 \
  -map "[v360]" -map 0:a:0 \
  -c:v libx264 -preset veryfast -profile:v main -pix_fmt yuv420p \
  -g 60 -keyint_min 60 -sc_threshold 0 \
  -x264-params "keyint=60:min-keyint=60:scenecut=0:open-gop=0" \
  -b:v:0 2800k -maxrate:v:0 3000k -bufsize:v:0 5600k \
  -b:v:1 1500k -maxrate:v:1 1650k -bufsize:v:1 3000k \
  -b:v:2 800k  -maxrate:v:2 880k  -bufsize:v:2 1600k \
  -c:a aac -profile:a aac_low -ar 48000 -ac 2 \
  -b:a:0 128k -b:a:1 128k -b:a:2 96k \
  -f hls \
  -hls_time 2 \
  -hls_list_size 12 \
  -hls_delete_threshold 4 \
  -hls_flags delete_segments+independent_segments+temp_file \
  -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0,name:720p v:1,a:1,name:540p v:2,a:2,name:360p" \
  -hls_segment_filename "/hls/${GEN_ID}/%v/seg_%05d.ts" \
  "/hls/${GEN_ID}/%v/index.m3u8" \
  >"${RAW_STDERR}" 2>&1 &
DOCKER_PID=$!

FIRST_MASTER_MS=""
FIRST_ALL_VARIANTS_MS=""
LAST_STATS_SEC=-10

while kill -0 "${DOCKER_PID}" 2>/dev/null; do
  NOW_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"
  ELAPSED_MS=$(( NOW_MS - START_MS ))
  ELAPSED_SEC=$(( ELAPSED_MS / 1000 ))

  if [[ -z "${FIRST_MASTER_MS}" && -s "${GEN_HOST_DIR}/master.m3u8" ]]; then
    if grep -q "#EXT-X-STREAM-INF" "${GEN_HOST_DIR}/master.m3u8" 2>/dev/null; then
      FIRST_MASTER_MS="${ELAPSED_MS}"
      echo "[spike] First valid master.m3u8 at ${FIRST_MASTER_MS} ms"
    fi
  fi

  if [[ -z "${FIRST_ALL_VARIANTS_MS}" && -n "${FIRST_MASTER_MS}" ]]; then
    if grep -q "#EXTINF:" "${GEN_HOST_DIR}/720p/index.m3u8" 2>/dev/null \
      && grep -q "#EXTINF:" "${GEN_HOST_DIR}/540p/index.m3u8" 2>/dev/null \
      && grep -q "#EXTINF:" "${GEN_HOST_DIR}/360p/index.m3u8" 2>/dev/null; then
      FIRST_ALL_VARIANTS_MS="${ELAPSED_MS}"
      echo "[spike] All 3 variants have first segment at ${FIRST_ALL_VARIANTS_MS} ms"
    fi
  fi

  if (( ELAPSED_SEC - LAST_STATS_SEC >= 5 )); then
    LAST_STATS_SEC="${ELAPSED_SEC}"
    STAT_LINE="$(docker stats --no-stream --format '{{.CPUPerc}} | {{.MemUsage}} ({{.MemPerc}}) | net={{.NetIO}} | block={{.BlockIO}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
    if [[ -n "${STAT_LINE}" ]]; then
      echo "t=${ELAPSED_SEC}s | ${STAT_LINE}" >> "${STATS_LOG}"
    fi
  fi

  if (( ELAPSED_SEC >= DURATION_SECONDS )); then
    echo "[spike] Reached bounded duration (${DURATION_SECONDS}s). Stopping container cleanly..."
    docker stop -t 5 "${CONTAINER_NAME}" >/dev/null 2>&1 || true
    break
  fi

  sleep 0.25
done

set +e
wait "${DOCKER_PID}"
DOCKER_EXIT=$?
set -e
DOCKER_PID=""

END_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"
TOTAL_MS=$(( END_MS - START_MS ))

# Sanitize stderr log: redact tuner host IP/hostname so it never lands in saved artifacts.
python3 -c '
import pathlib, sys
raw = pathlib.Path(sys.argv[1]).read_text(errors="replace")
host = sys.argv[2]
sanitized = raw.replace(host, "<TUNER_IP>")
if ":" in host:
    sanitized = sanitized.replace(f"[{host}]", "<TUNER_IP>")
pathlib.Path(sys.argv[3]).write_text(sanitized)
' "${RAW_STDERR}" "${TUNER_HOST}" "${SANITIZED_STDERR}"
rm -f "${RAW_STDERR}"

# Verify tuner returned to idle.
POST_STATUS_JSON="$(curl -fsS --max-time 5 "${STATUS_URL}" || echo "[]")"
POST_TUNER_STATE="$(python3 -c '
import json, sys
target = sys.argv[1]
items = json.loads(sys.argv[2])
for item in items:
    if item.get("Resource") == target:
        busy = any(k in item for k in ("VctNumber", "TargetIP", "Frequency"))
        print("busy" if busy else "idle")
        sys.exit(0)
print("unknown")
' "${TUNER_PATH}" "${POST_STATUS_JSON}")"

python3 -c '
import json, pathlib, sys
def opt_int(val):
    return int(val) if val != "" else None

payload = {
    "generationId": sys.argv[2],
    "tunerPath": sys.argv[3],
    "channel": sys.argv[4],
    "transcodeProfile": sys.argv[5],
    "requestedDurationSec": int(sys.argv[6]),
    "actualDurationMs": int(sys.argv[7]),
    "firstValidMasterMs": opt_int(sys.argv[8]),
    "firstAllVariantsMs": opt_int(sys.argv[9]),
    "dockerExitCode": int(sys.argv[10]),
    "postRunTunerState": sys.argv[11],
}
pathlib.Path(sys.argv[1]).write_text(json.dumps(payload, indent=2) + "\n")
' \
  "${TIMING_JSON}" \
  "${GEN_ID}" \
  "${TUNER_PATH}" \
  "${CHANNEL}" \
  "${TRANSCODE_PROFILE}" \
  "${DURATION_SECONDS}" \
  "${TOTAL_MS}" \
  "${FIRST_MASTER_MS}" \
  "${FIRST_ALL_VARIANTS_MS}" \
  "${DOCKER_EXIT}" \
  "${POST_TUNER_STATE}"

echo "[spike] Run complete: total=${TOTAL_MS}ms, docker_exit=${DOCKER_EXIT}, post_tuner_state=${POST_TUNER_STATE}"
echo "[spike] Inspecting HLS output inside ${DOCKER_IMAGE} (single container run with node + ffprobe)..."

set +e
docker run --rm \
  --group-add "${HOST_GID}" \
  -v "${GEN_HOST_DIR}:/hls/${GEN_ID}:ro" \
  -v "${SCRIPT_DIR}/inspect-hls.mjs:/tmp/inspect-hls.mjs:ro" \
  --entrypoint node \
  "${DOCKER_IMAGE}" \
  /tmp/inspect-hls.mjs "/hls/${GEN_ID}" --json > "${INSPECT_JSON}"
INSPECT_EXIT=$?
set -e

if [[ -s "${INSPECT_JSON}" ]]; then
  if ! node "${SCRIPT_DIR}/inspect-hls.mjs" --format-json "${INSPECT_JSON}"; then
    echo "ERROR: Inspector output in ${INSPECT_JSON} was not valid JSON." >&2
    cat "${INSPECT_JSON}" >&2
  fi
else
  echo "ERROR: Inspector produced no JSON output (exit=${INSPECT_EXIT})." >&2
fi

echo "[spike] Output directory: ${GEN_HOST_DIR}"
exit "${INSPECT_EXIT}"
