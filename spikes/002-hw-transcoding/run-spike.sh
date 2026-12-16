#!/usr/bin/env bash
set -euo pipefail

# Reproducible target-hardware verification spike for Subcarrier HW transcoding.
# Intended to run on a linux/amd64 Docker host with /dev/dri/renderD128 (e.g. Intel Quick Sync / VA-API).
#
# Usage:
#   IMAGE=subcarrier:local \
#   HDHOMERUN_URL=http://<tuner-host> \
#   DEVICE=/dev/dri/renderD128 \
#   ./spikes/002-hw-transcoding/run-spike.sh
#
# Optional env vars:
#   RENDER_GID          Host group ID of $DEVICE (auto-detected via stat -c '%g' on Linux)
#   CHANNEL_720P        HDHomeRun virtual channel number for a progressive 720p channel
#   CHANNEL_1080I       HDHomeRun virtual channel number for an interlaced 1080i channel
#   SAMPLE_SECONDS      Duration for resource sampling per mode (default: 30)

IMAGE="${IMAGE:-subcarrier:local}"
DEVICE="${DEVICE:-/dev/dri/renderD128}"
HDHOMERUN_URL="${HDHOMERUN_URL:-}"
SAMPLE_SECONDS="${SAMPLE_SECONDS:-30}"
OUT_DIR="${OUT_DIR:-$(mktemp -d /tmp/subcarrier-hw-spike.XXXXXX)}"
mkdir -p -- "${OUT_DIR}"

STARTED_CONTAINERS=()

cleanup_containers() {
  local cname
  for cname in "${STARTED_CONTAINERS[@]:-}"; do
    if [[ -n "${cname}" ]]; then
      docker rm -f "${cname}" >/dev/null 2>&1 || true
    fi
  done
}
trap cleanup_containers EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

register_container() {
  STARTED_CONTAINERS+=("$1")
}

remove_container() {
  local cname="$1"
  docker rm -f "${cname}" >/dev/null 2>&1 || true
}

wait_for_live() {
  local cname="$1"
  local host_port="$2"
  local deadline=$((SECONDS + 60))
  until curl -fsS --max-time 2 "http://127.0.0.1:${host_port}/api/health/live" >/dev/null 2>&1; do
    if (( SECONDS >= deadline )); then
      echo "ERROR: Container ${cname} did not become live within 60s." >&2
      docker logs "${cname}" >&2 || true
      return 1
    fi
    sleep 1
  done
}

if [[ -z "${RENDER_GID:-}" && -e "$DEVICE" ]]; then
  RENDER_GID="$(stat -c '%g' "$DEVICE" 2>/dev/null || stat -f '%g' "$DEVICE")"
fi

echo "==> Spike output directory: ${OUT_DIR}"
echo "==> Image: ${IMAGE}"
echo "==> Device: ${DEVICE} (RENDER_GID=${RENDER_GID:-unset})"

if [[ ! -e "$DEVICE" ]]; then
  echo "ERROR: Hardware render device ${DEVICE} does not exist on this host." >&2
  echo "Run this spike on a Linux host with a VA-API/QSV GPU device." >&2
  exit 1
fi

if [[ -z "${RENDER_GID:-}" ]]; then
  echo "ERROR: Could not determine RENDER_GID for ${DEVICE}; pass RENDER_GID explicitly." >&2
  exit 1
fi

echo ""
echo "==> Step 1: Container user & VA-API driver check (vainfo as non-root node)"
docker run --rm \
  --device "${DEVICE}:${DEVICE}" \
  --group-add "${RENDER_GID}" \
  --entrypoint sh \
  "${IMAGE}" -c "id && vainfo --display drm --device '${DEVICE}'" \
  | tee "${OUT_DIR}/01-vainfo.log"

run_probe_mode() {
  local label="$1"
  local mode="$2"
  local fallback="$3"
  local mount_gpu="$4"
  local cname="subcarrier-hw-spike-${label}"
  local host_port="$5"

  remove_container "${cname}"
  register_container "${cname}"

  local args=(
    run -d --name "${cname}"
    -p "127.0.0.1:${host_port}:8080"
    -e "HDHOMERUN_URL=${HDHOMERUN_URL:-http://127.0.0.1:1}"
    -e "TRANSCODE_HW_ACCEL=${mode}"
    -e "TRANSCODE_HW_DEVICE=${DEVICE}"
  )
  if [[ -n "${fallback}" ]]; then
    args+=(-e "TRANSCODE_HW_FALLBACK=${fallback}")
  fi
  if [[ "${mount_gpu}" == "yes" ]]; then
    args+=(--device "${DEVICE}:${DEVICE}" --group-add "${RENDER_GID}")
  fi

  docker "${args[@]}" "${IMAGE}" >/dev/null
  wait_for_live "${cname}" "${host_port}"

  echo "--- [${label}] startup logs ---" | tee -a "${OUT_DIR}/02-probes.log"
  docker logs "${cname}" 2>&1 | tee -a "${OUT_DIR}/02-probes.log"
  echo "--- [${label}] /api/health/live ---" | tee -a "${OUT_DIR}/02-probes.log"
  curl -sS -w "\nHTTP %{http_code}\n" "http://127.0.0.1:${host_port}/api/health/live" | tee -a "${OUT_DIR}/02-probes.log"
  echo "--- [${label}] /api/health/ready ---" | tee -a "${OUT_DIR}/02-probes.log"
  curl -sS -w "\nHTTP %{http_code}\n" "http://127.0.0.1:${host_port}/api/health/ready" | tee -a "${OUT_DIR}/02-probes.log"

  remove_container "${cname}"
}

echo ""
echo "==> Step 2: Startup probe & readiness matrix"
run_probe_mode "vaapi-with-gpu" "vaapi" "" "yes" 18081
run_probe_mode "qsv-with-gpu" "qsv" "" "yes" 18082
run_probe_mode "auto-with-gpu" "auto" "" "yes" 18083
run_probe_mode "vaapi-no-gpu-fail" "vaapi" "fail" "no" 18084
run_probe_mode "vaapi-no-gpu-cpu" "vaapi" "cpu" "no" 18085

if [[ -n "${HDHOMERUN_URL}" && ( -n "${CHANNEL_720P:-}" || -n "${CHANNEL_1080I:-}" ) ]]; then
  echo ""
  echo "==> Step 3: Live OTA channel transcode & resource benchmark (${SAMPLE_SECONDS}s)"
  bench_channels=()
  if [[ -n "${CHANNEL_720P:-}" ]]; then
    bench_channels+=("720p:${CHANNEL_720P}")
  fi
  if [[ -n "${CHANNEL_1080I:-}" ]]; then
    bench_channels+=("1080i:${CHANNEL_1080I}")
  fi

  for mode in cpu vaapi; do
    for entry in "${bench_channels[@]}"; do
      channel_label="${entry%%:*}"
      channel="${entry#*:}"
      run_tag="${mode}/${channel_label} ch=${channel}"
      cname="subcarrier-hw-bench-${mode}-${channel_label}"
      remove_container "${cname}"
      register_container "${cname}"
      bench_args=(
        run -d --name "${cname}"
        -p "127.0.0.1:18086:8080"
        -e "HDHOMERUN_URL=${HDHOMERUN_URL}"
        -e "TRANSCODE_HW_ACCEL=${mode}"
        -e "TRANSCODE_HW_DEVICE=${DEVICE}"
      )
      if [[ "${mode}" != "cpu" ]]; then
        bench_args+=(--device "${DEVICE}:${DEVICE}" --group-add "${RENDER_GID}")
      fi
      docker "${bench_args[@]}" "${IMAGE}" >/dev/null
      wait_for_live "${cname}" 18086

      watch_json="$(curl -fsS -X POST "http://127.0.0.1:18086/api/watch" \
        -H "Content-Type: application/json" \
        -d "{\"channelId\":\"${channel}\",\"quality\":\"720p\"}")"
      echo "[${run_tag}] watch response (credentials redacted):" | tee -a "${OUT_DIR}/03-benchmark.log"
      printf '%s\n' "${watch_json}" \
        | sed -E 's/"(token|leaseId|generation|hlsUrl)":"[^"]+"/"\1":"<REDACTED>"/g' \
        | tee -a "${OUT_DIR}/03-benchmark.log"

      lease_id="$(printf '%s' "${watch_json}" | sed -nE 's/.*"leaseId":"([^"]+)".*/\1/p')"
      viewer_token="$(printf '%s' "${watch_json}" | sed -nE 's/.*"token":"([^"]+)".*/\1/p')"
      if [[ -z "${lease_id}" || -z "${viewer_token}" ]]; then
        echo "ERROR: Could not parse leaseId/token from /api/watch response for ${run_tag}" >&2
        exit 1
      fi

      echo "[${run_tag}] active ffmpeg command (URLs and generation IDs redacted):" | tee -a "${OUT_DIR}/03-benchmark.log"
      docker top "${cname}" -eo pid,args \
        | grep '[f]fmpeg' \
        | sed -E -e 's#[a-zA-Z][a-zA-Z0-9+.-]*://[^[:space:]]+#<REDACTED_URL>#g' -e 's#gen-[A-Za-z0-9_-]+#<REDACTED_GENERATION_ID>#g' \
        | tee -a "${OUT_DIR}/03-benchmark.log"

      end_time=$(( $(date +%s) + SAMPLE_SECONDS ))
      while [[ $(date +%s) -lt ${end_time} ]]; do
        curl -fsS -X POST "http://127.0.0.1:18086/api/watch/${lease_id}/heartbeat" \
          -H "Authorization: Bearer ${viewer_token}" >/dev/null
        stats_line="$(docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}" "${cname}")"
        printf '[%s]\t%s\n' "${run_tag}" "${stats_line}" | tee -a "${OUT_DIR}/03-benchmark.log"
        sleep 5
      done

      curl -fsS -X POST "http://127.0.0.1:18086/api/watch/${lease_id}/leave" \
        -H "Authorization: Bearer ${viewer_token}" >/dev/null || true

      remove_container "${cname}"
    done
  done
else
  echo ""
  echo "==> Step 3 skipped (set HDHOMERUN_URL and CHANNEL_720P/CHANNEL_1080I for live OTA benchmark)."
fi

echo ""
echo "==> Spike complete. Logs saved under ${OUT_DIR}"
