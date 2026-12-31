#!/usr/bin/env bash
set -uo pipefail

BASE=${BASE:-/vol1/1000/staytest/stayAlive}
IMAGE=${IMAGE:-node:22-bookworm-slim}
RUN_ID=${RUN_ID:-large_$(date +%Y%m%d_%H%M%S)}
DOMAINS=${DOMAINS:-6}
WORKERS=${WORKERS:-3}
DIRECTIVES=${DIRECTIVES:-8}
ITEMS=${ITEMS:-15}
AGENT_TIMEOUT_MS=${AGENT_TIMEOUT_MS:-240000}
REPO="$BASE/repo"
SCRIPTS="$BASE/scripts"
RUN_ROOT="$BASE/runs/$RUN_ID"
DATA="$RUN_ROOT/data"
RESULTS="$RUN_ROOT/results"
OWNER=$(stat -c '%u:%g' "$BASE")
OWNER_UID=${OWNER%:*}
OWNER_GID=${OWNER#*:}
PREFIX="staylarge$(printf '%s' "$RUN_ID" | tr -cd 'a-zA-Z0-9' | tail -c 16)"
MANAGERS=$DOMAINS
WORKER_TOTAL=$((DOMAINS * WORKERS))
TOTAL_CONTAINERS=$((1 + MANAGERS + WORKER_TOTAL))

mkdir -p "$DATA/sim/nodes" "$DATA/sim/mailbox" "$DATA/tmp" "$DATA/home" "$RESULTS"
chown -R "$OWNER" "$RUN_ROOT"

run_container() {
  local name="$1"; shift
  local memory="$1"; shift
  local cpus="$1"; shift
  docker run --rm --name "${PREFIX}-${name}" \
    --network none --cap-drop ALL --security-opt no-new-privileges \
    --memory "$memory" --cpus "$cpus" --pids-limit 256 \
    --user "${OWNER_UID}:${OWNER_GID}" \
    -e HOME=/data/home -e TMPDIR=/data/tmp -e STAYALIVE_REPO=/workspace/stayAlive \
    -v "$REPO:/workspace/stayAlive:ro" \
    -v "$SCRIPTS:/scripts:ro" \
    -v "$DATA:/data" \
    -v "$RESULTS:/results" \
    "$IMAGE" "$@"
}

echo "[large-system] run_id=$RUN_ID project=Aurora-Hyperscale-Control-Plane"
echo "[large-system] scale domains=$DOMAINS managers=$MANAGERS workers=$WORKER_TOTAL directives/domain=$DIRECTIVES items/directive=$ITEMS totalContainers=$TOTAL_CONTAINERS"
echo "[large-system] data=$DATA results=$RESULTS"
START_MS=$(date +%s%3N)
FAILURES=0

setup_args=$(printf '{"simRoot":"/data/sim","topologyFile":"/data/sim/topology.json","specFile":"/data/sim/system_spec.json","domains":%d,"workersPerDomain":%d,"directivesPerDomain":%d,"itemsPerDirective":%d,"maxDepth":4,"maxMessages":320,"maxEnvelopeChars":65536,"project":"Aurora Hyperscale Cloud Control Plane"}' "$DOMAINS" "$WORKERS" "$DIRECTIVES" "$ITEMS")
run_container large-setup 1g 2 \
  node --experimental-strip-types /scripts/large_system_setup.mjs "$setup_args" \
  > "$RESULTS/large-setup.json" 2> "$RESULTS/large-setup.json.err"
SETUP_RC=$?
if [ "$SETUP_RC" -ne 0 ]; then
  echo "[FAIL] topology setup exit=$SETUP_RC" >&2
  chown -R "$OWNER" "$RUN_ROOT"
  exit "$SETUP_RC"
fi

declare -a PIDS=("${@}")
declare -a LABELS=("${@}")
wait_large_pids() {
  local idx rc label
  for idx in "${!PIDS[@]}"; do
    wait "${PIDS[$idx]}"; rc=$?
    label="${LABELS[$idx]}"
    if [ "$rc" -ne 0 ]; then
      echo "[FAIL] agent container ${label} exit=${rc}" >&2
      FAILURES=$((FAILURES + 1))
    fi
  done
}
start_agent() {
  local label="$1"; local outfile="$2"; local name="$3"; local args="$4"
  run_container "$name" 768m 1 \
    node --experimental-strip-types /scripts/large_system_agent.mjs "$args" \
    > "$outfile" 2> "${outfile}.err" &
  PIDS+=("$!")
  LABELS+=("$label")
}

echo "[large-system] launching root architect + $MANAGERS domain managers + $WORKER_TOTAL autonomous workers..."
root_args=$(printf '{"mode":"root","topologyFile":"/data/sim/topology.json","timeoutMs":%d}' "$AGENT_TIMEOUT_MS")
start_agent "root" "$RESULTS/large-root.json" "root-agent" "$root_args"

for d in $(seq 0 $((DOMAINS - 1))); do
  manager_args=$(printf '{"mode":"manager","topologyFile":"/data/sim/topology.json","domainIndex":%d,"timeoutMs":%d}' "$d" "$AGENT_TIMEOUT_MS")
  start_agent "manager-$d" "$RESULTS/large-manager-$d.json" "manager-$d" "$manager_args"
done

for d in $(seq 0 $((DOMAINS - 1))); do
  quotient=$((DIRECTIVES / WORKERS))
  remainder=$((DIRECTIVES % WORKERS))
  for w in $(seq 0 $((WORKERS - 1))); do
    expected=$quotient
    if [ "$w" -lt "$remainder" ]; then expected=$((expected + 1)); fi
    worker_args=$(printf '{"mode":"worker","topologyFile":"/data/sim/topology.json","domainIndex":%d,"workerIndex":%d,"expectedDirectives":%d,"workerMemories":10,"timeoutMs":%d}' "$d" "$w" "$expected" "$AGENT_TIMEOUT_MS")
    start_agent "worker-$d-$w" "$RESULTS/large-worker-$d-$w.json" "worker-$d-$w" "$worker_args"
  done
done

wait_large_pids
CONTAINERS_END_MS=$(date +%s%3N)

verify_args=$(printf '{"topologyFile":"/data/sim/topology.json","resultsDir":"/results"}')
run_container large-verify 2g 2 \
  node --experimental-strip-types /scripts/verify_large_system.mjs "$verify_args" \
  > "$RESULTS/large-verify.json" 2> "$RESULTS/large-verify.json.err"
VERIFY_RC=$?
if [ "$VERIFY_RC" -ne 0 ]; then
  echo "[FAIL] aggregate verification exit=$VERIFY_RC" >&2
  FAILURES=$((FAILURES + 1))
fi
END_MS=$(date +%s%3N)
printf '{"runId":"%s","project":"Aurora Hyperscale Cloud Control Plane","domains":%d,"managers":%d,"workers":%d,"containers":%d,"directivesTotal":%d,"itemsTotal":%d,"containersDurationMs":%d,"totalDurationMs":%d,"failures":%d,"verifyExitCode":%d}\n' \
  "$RUN_ID" "$DOMAINS" "$MANAGERS" "$WORKER_TOTAL" "$TOTAL_CONTAINERS" "$((DOMAINS * DIRECTIVES))" "$((DOMAINS * DIRECTIVES * ITEMS))" "$((CONTAINERS_END_MS - START_MS))" "$((END_MS - START_MS))" "$FAILURES" "$VERIFY_RC" \
  > "$RESULTS/large-system-summary.json"
chown -R "$OWNER" "$RUN_ROOT"
echo "[large-system] complete failures=$FAILURES results=$RESULTS"
cat "$RESULTS/large-system-summary.json"
exit "$FAILURES"
