#!/usr/bin/env bash
# A local PDF that changes while a tab shows it, in headless Chromium against
# a scratch daemon (verify-local-reload.cjs).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib/playwright.sh
resolve_playwright || exit 2
exec node scripts/verify-local-reload.cjs "$@"
