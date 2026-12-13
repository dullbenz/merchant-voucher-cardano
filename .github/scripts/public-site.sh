#!/bin/bash
# Build only public files in a new directory outside the checkout.
set -euo pipefail
test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?}"
out="${RUNNER_TEMP:?}/site"
case "$1" in
  reviewer)
    mkdir "$out"
    git archive "$GITHUB_SHA:off-chain" \
      api/review.mjs deployments/preprod-demo.json package.json package-lock.json \
      scripts/build-hosted-review.mjs scripts/bundle-blueprint.mjs \
      src/lottery.ts src/review.ts tsconfig.json vercel.json \
      web/review-{barlow.woff2,fonts.txt,inter.woff2} web/review.{css,html,js} |
      tar -xf - -C "$out"
    ;;
  app)
    # Never use the previous pilot digest or a test fixture as a default.
    if [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]]; then
      if [[ ! ${REVIEWED_PIN:-} =~ ^[0-9a-f]{64}$ || $REVIEWED_PIN != "${SEALDRAW_PUBLIC_PIN:-}" ]]; then
        echo "App requires the independently verified deployment pin" >&2
        exit 1
      fi
      export VITE_SEALDRAW_MANIFEST_SHA256="$REVIEWED_PIN"
    elif [[ ${GITHUB_EVENT_NAME:-} == push ]]; then
      unset VITE_SEALDRAW_MANIFEST_SHA256
    else
      exit 1
    fi
    npm --prefix seal-draw-web ci --no-audit --no-fund
    node --test lace-hosting/routes.test.mjs
    npm --prefix seal-draw-web test
    # Interactive controls require live capabilities, a verified pin and explicit Lace approval.
    unset VITE_SEALDRAW_ONBOARDING_ONLY
    npm --prefix seal-draw-web run build
    node lace-hosting/package.mjs "$out" --routed "$RUNNER_TEMP/private-api"
    test -f "$out/api/relay.mjs"
    test -f "$out/public/index.html"
    test -z "$(find "$out" ! -type d ! -path "$out/public/assets/*" \
      ! -path "$out/public/index.html" ! -path "$out/api/relay.mjs" \
      ! -path "$out/package.json" ! -path "$out/vercel.json" -print)"
    ;;
  *) exit 1 ;;
esac
