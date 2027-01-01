#!/usr/bin/env bash
set -uo pipefail
BASE=${BASE:-/vol1/1000/staytest/stayAlive}
RUN_ID=${RUN_ID:-intensity_concurrent_$(date +%Y%m%d_%H%M%S)}
ROOT="$BASE/runs/$RUN_ID"
OWNER=$(stat -c '%u:%g' "$BASE")
mkdir -p "$ROOT/results"
chown -R "$OWNER" "$ROOT"
echo "[concurrent-intensity] run_id=$RUN_ID start=$(date '+%F %T')"
env DOMAINS=${SIM_DOMAINS:-8} WORKERS=${SIM_WORKERS:-3} DIRECTIVES=${SIM_DIRECTIVES:-10} ITEMS=${SIM_ITEMS:-20} \
    AGENT_TIMEOUT_MS=420000 RUN_ID="${RUN_ID}_sim" \
    bash "$BASE/scripts/run_large_system_simulation.sh" \
    > "$ROOT/results/sim-launch.log" 2>&1 &
PID_SIM=$!
env MODE=${FULL_MODE:-full} STORE_AGENTS=${FULL_STORE_AGENTS:-8} STORE_WAVES=${FULL_STORE_WAVES:-2} STORE_ROUNDS=${FULL_STORE_ROUNDS:-30} \
    COLLAB_WAVES=${FULL_COLLAB_WAVES:-2} COLLAB_AGENTS=${FULL_COLLAB_AGENTS:-8} RUNTIME_CYCLES=${FULL_RUNTIME_CYCLES:-2} \
    RUN_ID="${RUN_ID}_full" \
    bash "$BASE/scripts/run_multicontainer_suite.sh" \
    > "$ROOT/results/full-launch.log" 2>&1 &
PID_FULL=$!
FAILURES=0
wait "$PID_SIM"; SIM_RC=$?
wait "$PID_FULL"; FULL_RC=$?
if [ "$SIM_RC" -ne 0 ]; then FAILURES=$((FAILURES + 1)); fi
if [ "$FULL_RC" -ne 0 ]; then FAILURES=$((FAILURES + 1)); fi
cp "$BASE/runs/${RUN_ID}_sim/results/large-system-summary.json" "$ROOT/results/sim-summary.json" 2>/dev/null || true
cp "$BASE/runs/${RUN_ID}_sim/results/large-verify.json" "$ROOT/results/sim-verify.json" 2>/dev/null || true
cp "$BASE/runs/${RUN_ID}_full/results/suite-summary.json" "$ROOT/results/full-summary.json" 2>/dev/null || true
cp "$BASE/runs/${RUN_ID}_full/results/store-summary.json" "$ROOT/results/full-store-summary.json" 2>/dev/null || true
cp "$BASE/runs/${RUN_ID}_full/results/collab-summary.json" "$ROOT/results/full-collab-summary.json" 2>/dev/null || true
cp "$BASE/runs/${RUN_ID}_full/results/runtime-summary.json" "$ROOT/results/full-runtime-summary.json" 2>/dev/null || true
printf '{"runId":"%s","simRunId":"%s_sim","fullRunId":"%s_full","simExitCode":%d,"fullExitCode":%d,"failures":%d,"end":"%s"}\n' \
    "$RUN_ID" "$RUN_ID" "$RUN_ID" "$SIM_RC" "$FULL_RC" "$FAILURES" "$(date '+%F %T')" \
    > "$ROOT/results/concurrent-summary.json"
chown -R "$OWNER" "$BASE/runs/${RUN_ID}_sim" "$BASE/runs/${RUN_ID}_full" "$ROOT"
echo "[concurrent-intensity] complete failures=$FAILURES simExit=$SIM_RC fullExit=$FULL_RC end=$(date '+%F %T')"
cat "$ROOT/results/concurrent-summary.json"
exit "$FAILURES"
