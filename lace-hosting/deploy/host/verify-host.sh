#!/bin/bash
# Read-only adoption check for the SealDraw host (lace-hosting/deploy/README.md,
# "Host adoption"). Run as root at the console after installing the templates
# and before `host.mjs adopt`. It changes nothing, and it never prints the
# contents of a credential: only owners, modes, hashes of unit files and
# variable NAMES. Every line is PASS or FAIL; it exits 1 if any line failed.
# Usage: verify-host.sh [--before-v2-activation]
#   --before-v2-activation  at adoption time, before the V2 worker is funded:
#                           skips its key, address and seed checks and instead
#                           requires sealdraw-worker-v2 to be stopped.
set -uo pipefail
PRE=0
case "${1:-}" in
  "") ;;
  --before-v2-activation) PRE=1 ;;
  *) echo "usage: $0 [--before-v2-activation]"; exit 2 ;;
esac
fails=0
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }
need() { if eval "$2"; then pass "$1"; else fail "$1"; fi }

[[ $EUID -eq 0 ]] || { echo "run as root (read-only)"; exit 1; }
CFG=/etc/sealdraw/deploy.json
HOST=/usr/local/lib/sealdraw/host.mjs
NODE=$(command -v node || true)

need "node is 22.17.0 or a later 22.x" '[[ -n $NODE && $("$NODE" --version) =~ ^v22\.([0-9]+)\.[0-9]+$ && ${BASH_REMATCH[1]} -ge 17 ]]'
need "pinned aiken v1.1.24 is root-owned at /usr/local/lib/sealdraw/bin" '[[ $(stat -c "%U:%a" /usr/local/lib/sealdraw/bin/aiken 2>/dev/null) =~ ^root:(755|555)$ && $(/usr/local/lib/sealdraw/bin/aiken --version) == "aiken v1.1.24"* ]]'
need "systemd supports LoadCredential (version 250 or later)" '[[ $(systemctl --version | awk "NR==1{print \$2}") -ge 250 ]]'
for u in sealdraw-deploy sealdraw-svc sealdraw-w1 sealdraw-w2; do need "account $u exists" "getent passwd $u >/dev/null"; done
need "deploy account is not in sudo/wheel/admin" '! id -nG sealdraw-deploy | grep -Eqw "sudo|wheel|admin|root"'
need "workers do not share a uid" '[[ $(id -u sealdraw-w1) != $(id -u sealdraw-w2) ]]'

owner_mode() { stat -c '%U:%G %a' "$1" 2>/dev/null; }
need "host.mjs root-owned, not group/other-writable" '[[ $(owner_mode $HOST) =~ ^root:root\ (644|444|755|555)$ ]]'
need "deploy.json root-owned 0644" '[[ $(owner_mode $CFG) == "root:root 644" ]]'
need "sudoers file root 0440 and valid" '[[ $(owner_mode /etc/sudoers.d/sealdraw-deploy) == "root:root 440" ]] && visudo -cf /etc/sudoers.d/sealdraw-deploy >/dev/null'
allowed='^(Defaults:sealdraw-deploy .*|Cmnd_Alias SEALDRAW_UNITS = \\|  /usr/bin/systemctl (restart|stop|start) sealdraw-[a-z0-9-]+\.service(, \\)?|sealdraw-deploy ALL=\(root\) NOPASSWD: SEALDRAW_UNITS)$'
extra=$(grep -Ev '^\s*(#.*)?$' /etc/sudoers.d/sealdraw-deploy 2>/dev/null | grep -Ev "$allowed" || true)
need "sudoers grants only the deployer's unit verbs on sealdraw units" '[[ -z $extra ]]'
AK=~sealdraw-deploy/.ssh/authorized_keys
need "authorized_keys root-owned, one forced-command restricted key" \
  '[[ $(owner_mode $AK) =~ ^root:root\ 644$ ]] && [[ $(grep -cv "^\s*\(#\|$\)" $AK) == 1 ]] && grep -Eq "^restrict,command=\"$NODE $HOST\" ssh-ed25519 " $AK'

for d in /etc/sealdraw/credentials/*/; do
  [[ $PRE == 1 && $d == */worker-v2/ ]] && continue
  need "credential dir $d root 0700" '[[ $(owner_mode $d) == "root:root 700" ]]'
  for f in "$d"*; do need "credential file $f is root 0600 (not read)" '[[ $(owner_mode "$f") == "root:root 600" ]]'; done
done
# Key separation is checked on the public addresses, never on key bytes: each
# worker refuses to sign unless its key derives its SD_WORKER_ADDRESS, and the
# V2 worker refuses to start if a peer address shares its key.
addr() { sed -n 's/^SD_WORKER_ADDRESS=//p' "$1" 2>/dev/null; }
need "V1 worker has an address" '[[ -n $(addr /etc/sealdraw/worker-v1.env) ]]'
if [[ $PRE == 0 ]]; then
  need "V1 and V2 worker credentials are separate files" '[[ -f /etc/sealdraw/credentials/worker-v2/mnemonic ]] && ! [[ /etc/sealdraw/credentials/worker-v1/mnemonic -ef /etc/sealdraw/credentials/worker-v2/mnemonic ]]'
  need "V1 and V2 workers have different addresses" '[[ -n $(addr /etc/sealdraw/worker-v2.env) && $(addr /etc/sealdraw/worker-v1.env) != $(addr /etc/sealdraw/worker-v2.env) ]]'
  need "V2 worker env names a seed amount and the V1 worker as peer" \
    'grep -q "^SD_WORKER_SEED_LOVELACE=[1-9][0-9]*$" /etc/sealdraw/worker-v2.env && grep -q "^SD_PEER_WORKER_ADDRESSES=$(addr /etc/sealdraw/worker-v1.env)$" /etc/sealdraw/worker-v2.env'
else
  need "V2 worker is stopped until activation" '[[ $(systemctl is-active sealdraw-worker-v2.service) != active ]]'
fi
for f in /etc/sealdraw/*.env; do
  need "$f holds no secret-looking variable" '! grep -Eiq "^\s*[A-Z_]*(MNEMONIC|API_KEY|SECRET|TOKEN|PASSWORD)[A-Z_]*\s*=" "$f"'
  need "$f sets no path the unit owns (SD_STATE, SD_PROVIDER, heartbeat, locks, route)" \
    '! grep -Eq "^\s*(SD_STATE|SD_PROVIDER|SD_WORKER_MNEMONIC_FILE|SD_WORKER_HEARTBEAT|SD_WORKER_LOCKS|SEALDRAW_ROUTE_FILE)\s*=" "$f"'
done

need "current is a symlink to releases/SHA (40 hex)" '[[ $(readlink /srv/sealdraw/current) =~ ^releases/[0-9a-f]{40}$ ]]'
need "release tree owned by sealdraw-deploy:sealdraw-code, not other-readable" \
  '[[ $(owner_mode /srv/sealdraw/releases) == "sealdraw-deploy:sealdraw-code 750" ]]'
need "built blueprint present in current" '[[ -f /srv/sealdraw/current/blueprint/plutus.json ]]'
need "blueprint reproduces the pinned validators" '"$NODE" /srv/sealdraw/current/lace-hosting/deploy/blueprint-pins.mjs /srv/sealdraw/current/blueprint/plutus.json >/dev/null'
need "no state, key or ledger inside the release tree" '! find /srv/sealdraw/releases -name "*.mnemonic" -o -name "*-worker.json" -o -name "provider.env" | grep -q .'
need "key-lock dir is 1770 root:sealdraw-workers" '[[ $(owner_mode /run/sealdraw-locks) == "root:sealdraw-workers 1770" ]]'

# Units: content hash equals deploy.json, they run from current/, and systemd accepts them.
while IFS=$'\t' read -r name sha; do
  f=/etc/systemd/system/$name
  need "$name hash matches deploy.json" '[[ $(sha256sum "$f" | cut -d" " -f1) == "$sha" ]]'
  need "$name runs from /srv/sealdraw/current/" 'grep -q "^WorkingDirectory=/srv/sealdraw/current/off-chain$" "$f"'
  need "$name has no inline secret" '! grep -Eiq "mnemonic=|api_key|secret=" "$f"'
  need "$name passes systemd-analyze verify" 'systemd-analyze verify "$f" >/dev/null 2>&1'
done < <("$NODE" -e 'for (const u of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).units) console.log(u.name+"\t"+u.sha256)' "$CFG")
need "host.mjs accepts deploy.json" '"$NODE" --input-type=module -e "import(\"$HOST\").then(function (m) { return m.loadConfig() })" >/dev/null'
for u in sealdraw-releases sealdraw-worker-v1 sealdraw-worker-v2; do
  need "$u.service is active or inactive (not failed)" '[[ $(systemctl is-active $u.service) =~ ^(active|inactive)$ ]]'
done
need "no transient sd94-* unit still runs alongside an adopted one" '! systemctl list-units --plain --no-legend "sd94-*" | grep -q " running "'
echo "fails=$fails"
[[ $fails -eq 0 ]] || exit 1
exit 0
