#!/usr/bin/env bash
# Everything that can be checked without the owner's Mac, in the order in
# which it fails fastest. .githooks/pre-push runs it on every push of code.
#   scripts/check.sh          lint, unit tests, overlay smoke test (about 3 minutes)
#   scripts/check.sh --lint   lint only (seconds)
#   scripts/check.sh --all    also the overlay, extension and Vimium suites
set -uo pipefail
cd "$(dirname "$0")/.."
RUFF=ruff@0.17.8
export UV_PYTHON=3.12   # the daemon's (daemon/.python-version); a shell may name another
LOGS=$(mktemp -d "${TMPDIR:-/tmp}/pdfv-check.XXXXXX")
failed=()

# start NAME COMMAND…: beside the others, output kept until it ends.
names=() pids=()
start() {
    local name=$1; shift
    ("$@") >"$LOGS/$name.log" 2>&1 &
    names+=("$name") pids+=($!)
}
finish() {
    local i
    for i in "${!pids[@]}"; do
        if wait "${pids[$i]}"; then echo "ok    ${names[$i]}"
        else
            echo "FAIL  ${names[$i]}"; failed+=("${names[$i]}")
            grep -E '^(FAIL|ERROR|AssertionError)|error' "$LOGS/${names[$i]}.log" | head -30 || true
            tail -15 "$LOGS/${names[$i]}.log"
        fi
    done
    names=() pids=()
}
done_with() {
    if [[ ${#failed[@]} -gt 0 ]]; then echo "failed: ${failed[*]} (logs in $LOGS)"; exit 1; fi
}

case "${1:-}" in ''|--lint|--all) ;; *) echo "check.sh: unknown option $1; see the top of the file" >&2; exit 2 ;; esac

# Whoever checks here also pushes from here.
[[ -n "$(git config core.hooksPath)" ]] || git config core.hooksPath .githooks

source scripts/lib/playwright.sh
resolve_playwright || exit 2

start ruff uvx "$RUFF" check
start eslint node_modules/.bin/eslint .
finish; done_with
[[ "${1:-}" != --lint ]] || exit 0

# Once, before the parts below would each wait for the same installation.
start sync uv sync --directory daemon
finish; done_with

# Each quarter of the test files beside the others, the largest spread out. Its
# default cache is a scratch one, never the owner's, and a test has no business
# there: one that wrote to it would have written to the owner's library.
# httpx: the tests of the HTTP routes skip without it.
# 256 open files is what macOS gives a program; Linux gives more and would hide
# a test that leaves its workers running.
unit_tests() {
    ulimit -n 256
    local cache="$LOGS/cache-$1" status=0
    local tests; tests=$(cd daemon/tests && ls -S test_*.py | awk -v part="$1" 'NR % 4 == part { sub(/\.py$/, ""); print }')
    # shellcheck disable=SC2086
    PDF_VIEWER_CACHE_DIR="$cache" PDFV_STATE_DB="$cache/state.db" PYTHONPATH=tests \
        uv run --no-sync --directory daemon --with httpx python -m unittest $tests || status=1
    if [[ -d "$cache" && -n "$(find "$cache" -type f)" ]]; then
        echo "FAIL: a test used the default cache:"; find "$cache" -type f; status=1
    fi
    return $status
}
for part in 0 1 2 3; do start "unit-$part" unit_tests "$part"; done
start setup uv run --no-project python -B scripts/tests/test_setup.py
start push-check uv run --no-project python -B scripts/tests/test_push_check.py
start docs uv run --no-project python -B scripts/tests/test_docs.py
for test in scripts/tests/test_*.cjs; do
    name=$(basename "$test" .cjs)
    [[ $name == test_state_sync ]] || start "$name" node "$test"
done
for seed in 1 51 101; do start "test_state_sync-$seed" node scripts/tests/test_state_sync.cjs --runs 50 --seed "$seed"; done
start smoke scripts/smoke-viewer.sh
finish; done_with
[[ "${1:-}" == --all ]] || exit 0

start overlay scripts/verify-overlay.sh
start local-reload scripts/verify-local-reload.sh
start vimium scripts/verify-vimium.sh
start extension env PDFV_VERIFY_PORT=7450 node scripts/verify-extension.cjs
start extension-legacy env PDFV_VERIFY_PORT=7460 node scripts/verify-extension.cjs --legacy
finish; done_with
