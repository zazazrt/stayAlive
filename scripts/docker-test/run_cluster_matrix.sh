#!/usr/bin/env bash
set -uo pipefail
BASE=${BASE:-/vol1/1000/staytest/stayAlive}
RUN_ID=${RUN_ID:-cluster_matrix_$(date +%Y%m%d_%H%M%S)}
ROOT="$BASE/runs/$RUN_ID"
OWNER=$(stat -c '%u:%g' "$BASE")
mkdir -p "$ROOT/results"
chown -R "$OWNER" "$ROOT"
# Independent encrypted clusters run simultaneously: distinct DB volumes, mailbox roots, identities, container names.
CLUSTER_PROFILES=(
  "alpha:${ALPHA_DOMAINS:-8}:${ALPHA_WORKERS:-3}:${ALPHA_DIRECTIVES:-8}:${ALPHA_ITEMS:-15}"
  "beta:${BETA_DOMAINS:-6}:${BETA_WORKERS:-2}:${BETA_DIRECTIVES:-8}:${BETA_ITEMS:-20}"
  "gamma:${GAMMA_DOMAINS:-5}:${GAMMA_WORKERS:-2}:${GAMMA_DIRECTIVES:-6}:${GAMMA_ITEMS:-15}"
)
declare -a PIDS=()
declare -a NAMES=()
echo "[cluster-matrix] run_id=$RUN_ID start=$(date '+%F %T') profiles=${CLUSTER_PROFILES[*]}"
for profile in "${CLUSTER_PROFILES[@]}"; do
  IFS=: read -r name domains workers directives items <<< "$profile"
  cluster_run="${RUN_ID}_${name}"
  env DOMAINS="$domains" WORKERS="$workers" DIRECTIVES="$directives" ITEMS="$items" \
      AGENT_TIMEOUT_MS=${AGENT_TIMEOUT_MS:-460000} RUN_ID="$cluster_run" \
      bash "$BASE/scripts/run_large_system_simulation.sh" \
      > "$ROOT/results/${name}-launch.log" 2>&1 &
  PIDS+=("$!")
  NAMES+=("$name")
done
FAILURES=0
for idx in "${!PIDS[@]}"; do
  wait "${PIDS[$idx]}"; rc=$?
  name="${NAMES[$idx]}"
  cluster_run="${RUN_ID}_${name}"
  echo "[cluster-matrix] cluster=${name} exit=${rc}"
  cp "$BASE/runs/${cluster_run}/results/large-system-summary.json" "$ROOT/results/${name}-summary.json" 2>/dev/null || true
  cp "$BASE/runs/${cluster_run}/results/large-verify.json" "$ROOT/results/${name}-verify.json" 2>/dev/null || true
  if [ "$rc" -ne 0 ]; then FAILURES=$((FAILURES + 1)); fi
done
{
  printf '{"runId":"%s","clusters":[' "$RUN_ID"
  first=1
  for name in "${NAMES[@]}"; do
    if [ "$first" -eq 0 ]; then printf ','; else first=0; fi
    printf '"%s"' "$name"
  done
  printf '],"failures":%d,"end":"%s"}\n' "$FAILURES" "$(date '+%F %T')"
} > "$ROOT/results/cluster-summary.json"
for name in "${NAMES[@]}"; do chown -R "$OWNER" "$BASE/runs/${RUN_ID}_${name}"; done
chown -R "$OWNER" "$ROOT"
echo "[cluster-matrix] complete failures=$FAILURES end=$(date '+%F %T')"
cat "$ROOT/results/cluster-summary.json"
exit "$FAILURES"
