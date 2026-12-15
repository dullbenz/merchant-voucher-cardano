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
    # The opt-in automatic deploy (sealdraw-deploy.yml) signs for the approved pins on push too.
    if [[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch || ( ${GITHUB_EVENT_NAME:-} == push && ${SEALDRAW_DEPLOY_AUTO:-} == 1 ) ]]; then
      if [[ ! ${REVIEWED_PIN:-} =~ ^[0-9a-f]{64}$ || $REVIEWED_PIN != "${SEALDRAW_PUBLIC_PIN:-}" ]]; then
        echo "App requires the independently verified deployment pin" >&2
        exit 1
      fi
      export VITE_SEALDRAW_MANIFEST_SHA256="$REVIEWED_PIN"
      # Older releases the app still signs for: the reviewed input must equal
      # the approved environment variable, and a retained release (the pilot)
      # can never be dropped while another release is current.
      legacy="$(node seal-draw-web/scripts/release-pins.mjs config)"
      export VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S="$legacy"
    elif [[ ${GITHUB_EVENT_NAME:-} == push ]]; then
      unset VITE_SEALDRAW_MANIFEST_SHA256 VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S REVIEWED_LEGACY_PINS SEALDRAW_PUBLIC_LEGACY_PINS
    else
      exit 1
    fi
    npm --prefix seal-draw-web ci --no-audit --no-fund
    node --test lace-hosting/routes.test.mjs
    npm --prefix seal-draw-web test
    # Interactive controls require live capabilities, a verified pin and explicit Lace approval.
    unset VITE_SEALDRAW_ONBOARDING_ONLY
    npm --prefix seal-draw-web run build
    # The uploaded bundle must embed exactly the pins that were checked.
    node seal-draw-web/scripts/release-pins.mjs dist seal-draw-web/dist
    node lace-hosting/package.mjs "$out" --routed "$RUNNER_TEMP/private-api"
    test -f "$out/api/relay.mjs"
    test -f "$out/public/index.html"
    test -z "$(find "$out" ! -type d ! -path "$out/public/assets/*" \
      ! -path "$out/public/index.html" ! -path "$out/api/relay.mjs" \
      ! -path "$out/package.json" ! -path "$out/vercel.json" -print)"
    ;;
  *) exit 1 ;;
esac
