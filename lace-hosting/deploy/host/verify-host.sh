#!/bin/bash
# Read-only adoption check for the SealDraw V3 host (lace-hosting/deploy/README.md,
# "V3 cutover"). Run as root at the console after installing the templates
# and before the first V3 deploy. It changes nothing, and it never prints the
# contents of a credential: only owners, modes, hashes of unit files and
# variable NAMES. Every line is PASS or FAIL; it exits 1 if any line failed.
# Usage: verify-host.sh [--before-worker-funding]
#   --before-worker-funding  before the worker's funding is confirmed:
#                            requires sealdraw-worker to be stopped.
set -uo pipefail
PRE=0
case "${1:-}" in
  "") ;;
  --before-worker-funding) PRE=1 ;;
  *) echo "usage: $0 [--before-worker-funding]"; exit 2 ;;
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
for u in sealdraw-deploy sealdraw-svc sealdraw-worker; do need "account $u exists" "getent passwd $u >/dev/null"; done
need "deploy account is not in sudo/wheel/admin" '! id -nG sealdraw-deploy | grep -Eqw "sudo|wheel|admin|root"'
need "service and worker do not share a uid" '[[ $(id -u sealdraw-svc) != $(id -u sealdraw-worker) ]]'
VDF=/usr/local/lib/sealdraw/vdf
need "chiavdf venv is root-owned and not group/other-writable" '[[ $(stat -c "%U:%a" $VDF 2>/dev/null) =~ ^root:(755|555)$ && $(stat -c "%U" $VDF/bin/python3 2>/dev/null) == root ]]'
need "the venv imports chiavdf 1.2.4" '[[ $($VDF/bin/python3 -I -c "import importlib.metadata as m, chiavdf; print(m.version(\"chiavdf\"))" 2>/dev/null) == "1.2.4" ]]'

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
  need "credential dir $d root 0700" '[[ $(owner_mode $d) == "root:root 700" ]]'
  for f in "$d"*; do need "credential file $f is root 0600 (not read)" '[[ $(owner_mode "$f") == "root:root 600" ]]'; done
done
for f in /etc/sealdraw/credentials/service/provider.env /etc/sealdraw/credentials/service/route \
         /etc/sealdraw/credentials/worker/provider.env /etc/sealdraw/credentials/worker/mnemonic; do
  need "credential $f is installed (not read)" '[[ -f $f ]]'
done
# Values are checked by name and shape only. The worker refuses to sign unless
# its key derives SD_WORKER_ADDRESS; the service refuses writes unless SD_APPROVE = SD_PIN.
val() { sed -n "s/^$2=//p" "$1" 2>/dev/null; }
need "service.env and worker.env name the same 64-hex pin" \
  '[[ $(val /etc/sealdraw/service.env SD_PIN) =~ ^[0-9a-f]{64}$ && $(val /etc/sealdraw/service.env SD_PIN) == $(val /etc/sealdraw/worker.env SD_PIN) ]]'
need "deploy.json pins the same release" '[[ $("$NODE" -e "console.log(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).pins.current)" $CFG) == $(val /etc/sealdraw/service.env SD_PIN) ]]'
need "the service lists the worker's address" '[[ -n $(val /etc/sealdraw/worker.env SD_WORKER_ADDRESS) && ,$(val /etc/sealdraw/service.env SD_WORKER_ADDRESSES), == *,$(val /etc/sealdraw/worker.env SD_WORKER_ADDRESS),* ]]'
need "both units read the same manifest file" '[[ -f $(val /etc/sealdraw/service.env SD_MANIFEST) && $(val /etc/sealdraw/service.env SD_MANIFEST) == $(val /etc/sealdraw/worker.env SD_MANIFEST) ]]'
if [[ $PRE == 0 ]]; then
  need "worker env names no removed seed settings" \
    '! grep -qE "^SD_WORKER_(SEED_REF|COLLATERAL_REF|SEED_LOVELACE)=" /etc/sealdraw/worker.env'
else
  need "worker is stopped until its funding is confirmed" '[[ $(systemctl is-active sealdraw-worker.service) != active ]]'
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
for u in sealdraw-service sealdraw-worker; do
  need "$u.service is active or inactive (not failed)" '[[ $(systemctl is-active $u.service) =~ ^(active|inactive)$ ]]'
done
# The V1/V2 units are retired: none may still run beside V3.
for u in sealdraw-releases sealdraw-participant-v1 sealdraw-worker-v1 sealdraw-worker-v2; do
  need "retired $u.service is not running" '[[ $(systemctl is-active $u.service) != active ]]'
  need "retired $u.service is not enabled" '[[ $(systemctl is-enabled $u.service 2>/dev/null) != enabled ]]'
done
need "no transient sd94-* unit still runs" '! systemctl list-units --plain --no-legend "sd94-*" | grep -q " running "'
echo "fails=$fails"
[[ $fails -eq 0 ]] || exit 1
exit 0
