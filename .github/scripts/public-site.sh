#!/bin/bash
# Build only public files in a new directory outside the checkout.
set -euo pipefail
test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?}"
out="${RUNNER_TEMP:?}/site"
case "$1" in
  app)
    # The network the app is built for (repository variable SEALDRAW_NETWORK);
    # it must equal the network the service reports, or the app signs nothing.
    network="${SEALDRAW_NETWORK:-}"
    network="${network:-preprod}"
    if [[ $network != mainnet && $network != preprod ]]; then
      echo "SEALDRAW_NETWORK must be mainnet or preprod" >&2
      exit 1
    fi
    export VITE_SEALDRAW_NETWORK="$network"
    # Never use a test fixture as a default pin.
    # The opt-in automatic deploy (sealdraw-deploy.yml) signs for the approved pin on push too.
    if [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch || ( ${GITHUB_EVENT_NAME:-} == push && ${SEALDRAW_DEPLOY_AUTO:-} == 1 ) ]]; then
      if [[ ! ${REVIEWED_PIN:-} =~ ^[0-9a-f]{64}$ || $REVIEWED_PIN != "${SEALDRAW_PUBLIC_PIN:-}" ]]; then
        echo "App requires the independently verified deployment pin" >&2
        exit 1
      fi
      export VITE_SEALDRAW_MANIFEST_SHA256="$REVIEWED_PIN"
      # Legacy pins are checked, not built in: the reviewed input must equal
      # the approved variable (empty while V3 is the only release).
      node seal-draw-web/scripts/release-pins.mjs config >/dev/null
    elif [[ ${GITHUB_EVENT_NAME:-} == push ]]; then
      unset VITE_SEALDRAW_MANIFEST_SHA256 REVIEWED_LEGACY_PINS SEALDRAW_PUBLIC_LEGACY_PINS
    else
      exit 1
    fi
    npm --prefix seal-draw-web ci --no-audit --no-fund
    node --test lace-hosting/routes.test.mjs
    npm --prefix seal-draw-web test
    # Interactive controls require live capabilities, a verified pin and explicit Lace approval.
    unset VITE_SEALDRAW_ONBOARDING_ONLY
    npm --prefix seal-draw-web run build
    # The uploaded bundle must embed exactly the pin that was checked.
    node seal-draw-web/scripts/release-pins.mjs dist seal-draw-web/dist
    node lace-hosting/package.mjs "$out"
    test -f "$out/api/relay.mjs"
    test -f "$out/public/index.html"
    test -z "$(find "$out" ! -type d ! -path "$out/public/assets/*" \
      ! -path "$out/public/index.html" ! -path "$out/api/relay.mjs" \
      ! -path "$out/package.json" ! -path "$out/vercel.json" -print)"
    ;;
  *) exit 1 ;;
esac
