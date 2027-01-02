#!/usr/bin/env bash
# Sourced by the browser checks. Makes sure the Playwright and the Chromium
# that pnpm-lock.yaml pins are installed; node finds them in node_modules.
# Runs under macOS system bash 3.2 (no bash 4 features).

resolve_playwright() {
    local repo wanted installed
    repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
    PW_NODE_PATH="$repo/node_modules"
    wanted=$(node -p "require('$repo/package.json').devDependencies.playwright")
    installed=$(node -p "require('$PW_NODE_PATH/playwright/package.json').version" 2>/dev/null || true)
    if [[ "$installed" != "$wanted" ]]; then
        echo "installing the pinned Playwright $wanted" >&2
        # Through npm: pnpm 10 cannot start the pnpm 12 that package.json names.
        (cd "$repo" && npm exec --yes --package="$(node -p "require('./package.json').packageManager")" -- \
            pnpm install --frozen-lockfile >&2) || return 2
    fi
    if [[ -z "${PDFV_CHROMIUM:-}" ]] && ! node -e "
        process.exit(require('fs').existsSync(require('$PW_NODE_PATH/playwright').chromium.executablePath()) ? 0 : 1)"; then
        echo "installing its Chromium" >&2
        node "$PW_NODE_PATH/playwright/cli.js" install chromium >&2 || return 2
    fi
    # For drivers outside the repository.
    export NODE_PATH="$PW_NODE_PATH"
}

# Run directly, it only installs.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then resolve_playwright; fi
