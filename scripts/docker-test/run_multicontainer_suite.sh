#!/usr/bin/env bash
set -uo pipefail

BASE=${BASE:-/vol1/1000/staytest/stayAlive}
IMAGE=${IMAGE:-node:22-bookworm-slim}
RUN_ID=${RUN_ID:-$(date +%Y%m%d_%H%M%S)}
MODE=${MODE:-full}
REPO="$BASE/repo"
SCRIPTS="$BASE/scripts"
RUN_ROOT="$BASE/runs/$RUN_ID"
DATA="$RUN_ROOT/data"
RESULTS="$RUN_ROOT/results"
STORE_AGENTS=${STORE_AGENTS:-8}
STORE_WAVES=${STORE_WAVES:-3}
STORE_ROUNDS=${STORE_ROUNDS:-45}
COLLAB_WAVES=${COLLAB_WAVES:-2}
COLLAB_AGENTS=${COLLAB_AGENTS:-8}
RUNTIME_CYCLES=${RUNTIME_CYCLES:-2}
OPENCODE_BIN=${OPENCODE_BIN:-$(dirname "$BASE")/bin/opencode}
OWNER=$(stat -c '%u:%g' "$BASE")
PREFIX="staytest$(printf '%s' "$RUN_ID" | tr -cd 'a-zA-Z0-9' | tail -c 18)"

mkdir -p "$DATA/store" "$DATA/tmp" "$DATA/home" "$RESULTS"
mkdir -p "$RUN_ROOT"
chown -R "$OWNER" "$RUN_ROOT"
OWNER_UID=${OWNER%:*}
OWNER_GID=${OWNER#*:}

run_container() {
  local name="$1"; shift
  local memory="$1"; shift
  local cpus="$1"; shift
  docker run --rm --name "${PREFIX}-${name}" \
    --network none --cap-drop ALL --security-opt no-new-privileges \
    --memory "$memory" --cpus "$cpus" --pids-limit 512 \
    --user "${OWNER_UID}:${OWNER_GID}" \
    -e HOME=/data/home -e TMPDIR=/data/tmp -e STAYALIVE_REPO=/workspace/stayAlive \
    -v "$REPO:/workspace/stayAlive:ro" \
    -v "$SCRIPTS:/scripts:ro" \
    -v "$OPENCODE_BIN:/opt/opencode:ro" \
    -v "$DATA:/data" \
    -v "$RESULTS:/results" \
    "$IMAGE" "$@"
}

FAILURES=0
wait_pids() {
  local label="$1"; shift
  local pid rc
  for pid in "$@"; do
    wait "$pid"; rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "[FAIL] ${label} pid=${pid} exit=${rc}" >&2
      FAILURES=$((FAILURES + 1))
    fi
  done
}

echo "[suite] run_id=$RUN_ID base=$BASE image=$IMAGE mode=$MODE owner=$OWNER"
echo "[suite] data=$DATA results=$RESULTS"

if [ "$MODE" = "full" ] || [ "$MODE" = "unit" ]; then
  echo "[task:unit-isolated-container] typecheck + full node test suite"
  UNIT_START=$(date +%s%3N)
  run_container unit-test 4g 4 \
    sh -eu -c 'cd /workspace/stayAlive && node node_modules/typescript/bin/tsc --noEmit && node --experimental-strip-types --test test/*.test.ts' \
    > "$RESULTS/unit-console.log" 2>&1
  UNIT_RC=$?
  UNIT_END=$(date +%s%3N)
  printf '{"task":"unit","exitCode":%d,"durationMs":%d,"log":"/results/unit-console.log"}\n' "$UNIT_RC" "$((UNIT_END - UNIT_START))" > "$RESULTS/unit-result.json"
  if [ "$UNIT_RC" -ne 0 ]; then echo "[FAIL] unit container exit=$UNIT_RC"; FAILURES=$((FAILURES + 1)); fi
fi

if [ "$MODE" = "full" ] || [ "$MODE" = "store" ]; then
  echo "[task:sqlite-multi-container] agents=$STORE_AGENTS waves=$STORE_WAVES rounds=$STORE_ROUNDS"
  STORE_START=$(date +%s%3N)
  for wave in $(seq 0 $((STORE_WAVES - 1))); do
    pids=()
    for id in $(seq 0 $((STORE_AGENTS - 1))); do
      out="$RESULTS/store-wave${wave}-agent${id}.json"
      args=$(printf '{"mode":"store","db":"/data/store/shared.db","wave":%d,"agentId":%d,"rounds":%d,"timeoutMs":120000}' "$wave" "$id" "$STORE_ROUNDS")
      run_container "store-w${wave}-a${id}" 1200m 1.5 \
        node --experimental-strip-types /scripts/multiagent_child.mjs "$args" \
        > "$out" 2> "${out}.err" &
      pids+=("$!")
    done
    wait_pids "store-wave${wave}" "${pids[@]}"
  done
  STORE_CONTAINERS_END=$(date +%s%3N)
  verify_args=$(printf '{"db":"/data/store/shared.db","resultsDir":"/results","agents":%d,"waves":%d,"rounds":%d}' "$STORE_AGENTS" "$STORE_WAVES" "$STORE_ROUNDS")
  run_container store-verify 2g 2 \
    node --experimental-strip-types /scripts/verify_store.mjs "$verify_args" \
    > "$RESULTS/store-verify.json" 2> "$RESULTS/store-verify.json.err"
  STORE_VERIFY_RC=$?
  STORE_END=$(date +%s%3N)
  if [ "$STORE_VERIFY_RC" -ne 0 ]; then echo "[FAIL] store verify exit=$STORE_VERIFY_RC"; FAILURES=$((FAILURES + 1)); fi
  printf '{"task":"store","agents":%d,"waves":%d,"rounds":%d,"containers":%d,"containersDurationMs":%d,"totalDurationMs":%d,"verifyExitCode":%d}\n' \
    "$STORE_AGENTS" "$STORE_WAVES" "$STORE_ROUNDS" "$((STORE_AGENTS * STORE_WAVES))" "$((STORE_CONTAINERS_END - STORE_START))" "$((STORE_END - STORE_START))" "$STORE_VERIFY_RC" \
    > "$RESULTS/store-summary.json"
fi

if [ "$MODE" = "full" ] || [ "$MODE" = "collab" ]; then
  echo "[task:encrypted-collab-multi-container] waves=$COLLAB_WAVES agents=$COLLAB_AGENTS"
  COLLAB_START=$(date +%s%3N)
  for wave in $(seq 0 $((COLLAB_WAVES - 1))); do
    if [ "$wave" -eq 0 ]; then msgs_per_agent=30; else msgs_per_agent=40; fi
    total_msgs=$((COLLAB_AGENTS * msgs_per_agent))
    wave_dir="$DATA/collab-wave${wave}"
    mkdir -p "$wave_dir"
    setup_file="$RESULTS/collab-wave${wave}-setup.json"
    setup_file_container="/results/collab-wave${wave}-setup.json"
    setup_args=$(printf '{"dbA":"/data/collab-wave%d/nodeA.db","dbB":"/data/collab-wave%d/nodeB.db","mailboxDir":"/data/collab-wave%d/mailbox","label":"w%d","nameA":"Shared Node A w%d","nameB":"Worker Node B w%d","maxMessagesA":80,"maxMessagesB":300,"maxEnvelopeChars":32768,"spamInvalid":20,"spamOversize":4,"pairFile":"%s"}' "$wave" "$wave" "$wave" "$wave" "$wave" "$wave" "$setup_file_container")
    run_container "collab-setup-w${wave}" 2g 2 \
      node --experimental-strip-types /scripts/collab_setup_pair.mjs "$setup_args" \
      > "${setup_file}.stdout.json" 2> "${setup_file}.err"
    SETUP_RC=$?
    if [ "$SETUP_RC" -ne 0 ]; then echo "[FAIL] collab setup wave${wave} exit=$SETUP_RC"; FAILURES=$((FAILURES + 1)); continue; fi
    LINK_ID=$(sed -n 's/.*"linkId": *"\([^"]*\)".*/\1/p' "$setup_file" | head -1)
    if [ -z "$LINK_ID" ]; then echo "[FAIL] collab wave${wave} missing linkId"; FAILURES=$((FAILURES + 1)); continue; fi
    echo "[collab-wave${wave}] link=$LINK_ID messages=$total_msgs agents=$COLLAB_AGENTS"

    receiver_out="$RESULTS/collab-wave${wave}-receiver.json"
    receiver_args=$(printf '{"mode":"receive","db":"/data/collab-wave%d/nodeB.db","mailboxDir":"/data/collab-wave%d/mailbox","nodeName":"Worker Node B w%d","target":%d,"timeoutMs":170000,"maxFiles":50,"batch":25,"perHour":10000,"maxMessages":300,"maxEnvelopeChars":32768}' "$wave" "$wave" "$wave" "$total_msgs")
    pids=()
    run_container "collab-recv-w${wave}" 1500m 2 \
      node --experimental-strip-types /scripts/multiagent_child.mjs "$receiver_args" \
      > "$receiver_out" 2> "${receiver_out}.err" &
    pids+=("$!")

    for id in $(seq 0 $((COLLAB_AGENTS - 1))); do
      sender_out="$RESULTS/collab-wave${wave}-sender${id}.json"
      sender_args=$(printf '{"mode":"send","db":"/data/collab-wave%d/nodeA.db","mailboxDir":"/data/collab-wave%d/mailbox","nodeName":"Shared Node A w%d","linkId":"%s","agentId":"%d","messages":%d,"maxMessages":80,"maxEnvelopeChars":32768,"timeoutMs":170000}' "$wave" "$wave" "$wave" "$LINK_ID" "$id" "$msgs_per_agent")
      run_container "collab-send-w${wave}-a${id}" 1000m 1 \
        node --experimental-strip-types /scripts/multiagent_child.mjs "$sender_args" \
        > "$sender_out" 2> "${sender_out}.err" &
      pids+=("$!")
    done
    wait_pids "collab-wave${wave}" "${pids[@]}"

    verify_args=$(printf '{"setupFile":"%s","receiverFile":"%s","resultsDir":"/results","wave":%d,"agents":%d,"messagesPerAgent":%d,"maxMessagesA":80,"maxMessagesB":300,"maxEnvelopeChars":32768}' "$setup_file_container" "/results/collab-wave${wave}-receiver.json" "$wave" "$COLLAB_AGENTS" "$msgs_per_agent")
    run_container "collab-verify-w${wave}" 2g 2 \
      node --experimental-strip-types /scripts/verify_collab.mjs "$verify_args" \
      > "$RESULTS/collab-wave${wave}-verify.json" 2> "$RESULTS/collab-wave${wave}-verify.json.err"
    VERIFY_RC=$?
    if [ "$VERIFY_RC" -ne 0 ]; then echo "[FAIL] collab verify wave${wave} exit=$VERIFY_RC"; FAILURES=$((FAILURES + 1)); fi
  done
  COLLAB_END=$(date +%s%3N)
  printf '{"task":"collab","waves":%d,"agents":%d,"durationMs":%d}\n' "$COLLAB_WAVES" "$COLLAB_AGENTS" "$((COLLAB_END - COLLAB_START))" \
    > "$RESULTS/collab-summary.json"
fi

if [ "$MODE" = "full" ] || [ "$MODE" = "runtime" ]; then
  echo "[task:real-opencode-container-smoke] cycles=$RUNTIME_CYCLES"
  RUNTIME_START=$(date +%s%3N)
  mkdir -p "$DATA/runtime-smoke"
  pids=()
  for cycle in $(seq 0 $((RUNTIME_CYCLES - 1))); do
    out="$RESULTS/runtime-cycle${cycle}.json"
    runtime_args=$(printf '{"root":"/data/runtime-smoke","runId":"%s-cycle%d","pluginPath":"/workspace/stayAlive","opencodeBin":"/opt/opencode","timeoutMs":75000}' "$RUN_ID" "$cycle")
    run_container "runtime-smoke-c${cycle}" 2g 2 \
      node /scripts/opencode_mock_smoke.mjs "$runtime_args" \
      > "$out" 2> "${out}.err" &
    pids+=("$!")
  done
  wait_pids "runtime-smoke" "${pids[@]}"
  RUNTIME_END=$(date +%s%3N)
  printf '{"task":"runtime","cycles":%d,"durationMs":%d}\n' "$RUNTIME_CYCLES" "$((RUNTIME_END - RUNTIME_START))" \
    > "$RESULTS/runtime-summary.json"
fi

OBJECT_COUNT=$(find "$RESULTS" -maxdepth 1 -type f | wc -l)
printf '{"runId":"%s","base":"%s","data":"%s","results":"%s","failures":%d,"resultFiles":%d}\n' \
  "$RUN_ID" "$BASE" "$DATA" "$RESULTS" "$FAILURES" "$OBJECT_COUNT" > "$RESULTS/suite-summary.json"
chown -R "$OWNER" "$RUN_ROOT"
echo "[suite] complete failures=$FAILURES results=$RESULTS"
cat "$RESULTS/suite-summary.json"
exit "$FAILURES"
