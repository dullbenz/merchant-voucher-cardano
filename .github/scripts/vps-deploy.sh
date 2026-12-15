#!/bin/bash
# Ship the reviewed commit's VPS files to the adopted host (lace-hosting/deploy).
# The key can only run the host's forced command; the host re-checks everything.
set -euo pipefail
test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?}"
: "${RUNNER_TEMP:?}" "${SEALDRAW_VPS_DEPLOY_KEY:?Missing deploy key}"
dir="$RUNNER_TEMP/vps"
mkdir -m 700 "$dir"
trap 'rm -rf "$dir"' EXIT
# Action, commit and pins come only from the plan job's outputs (PLAN_*); the
# connection settings only from sealdraw-vps. Both are re-validated here first.
action="$(node lace-hosting/deploy/plan.mjs vps-action)"
node lace-hosting/deploy/plan.mjs known-hosts > "$dir/known_hosts"
( umask 077; printf '%s\n' "$SEALDRAW_VPS_DEPLOY_KEY" > "$dir/key" )
unset SEALDRAW_VPS_DEPLOY_KEY
ssh_host() {
  ssh -F /dev/null -i "$dir/key" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null \
    -o UpdateHostKeys=no -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o RequestTTY=no \
    -o ConnectTimeout=20 -o ServerAliveInterval=15 \
    -l "$SEALDRAW_VPS_USER" "$SEALDRAW_VPS_HOST" "$@"
}
if [[ $action == rollback ]]; then
  ssh_host "$(node lace-hosting/deploy/plan.mjs command)" < /dev/null
  exit 0
fi
mapfile -t paths < <(node lace-hosting/deploy/plan.mjs paths)
# The tree, not the commit: no pax header entry, only files and directories.
git archive --format=tar -o "$dir/release.tar" "$GITHUB_SHA^{tree}" -- "${paths[@]}"
# The blueprint is a build artifact, not in Git: add the one built and pin-checked in this job.
node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json
tar --append --owner=0 --group=0 --mode=0644 -f "$dir/release.tar" blueprint/plutus.json
digest="$(sha256sum "$dir/release.tar" | cut -d' ' -f1)"
ssh_host status < /dev/null
ssh_host "$(node lace-hosting/deploy/plan.mjs command "$digest")" < "$dir/release.tar"
