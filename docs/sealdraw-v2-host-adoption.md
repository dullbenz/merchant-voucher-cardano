# SealDraw V2: V1 worker recovery, host adoption and routine deployment (Dot)

This is the owner procedure for moving the VPS from hand-started transient
units to the least-privilege deployer in
[`lace-hosting/deploy`](../lace-hosting/deploy/README.md) without downtime,
while V1 claims, refunds and worker operations keep running. Nothing here
funds, signs or submits on chain. The one-time V2 activation (worker funding)
is a separate procedure: [`sealdraw-v2-activation.md`](sealdraw-v2-activation.md).

Every step has a check and a way back. Stop at the first failed check.

Conventions:
- `P1` = `243baca2e6c5ea261d584a32afdd81b4072efbf809211616cb155bfd64c16b0d`
  (V1 pilot). `P2` = the verified V2 manifest digest.
- `<SHA>` = the reviewed `main` commit that contains this document and the
  worker retry fix.
- Never `cat`, `echo` or paste a mnemonic, provider key or route secret. Copy
  secret files with `install`, and check them with `stat`, never by reading.

## 0. V1 worker recovery (now, before anything else)

**What happened.** At 04:28:32 UTC the V1 worker stopped at stage
`read_tip`. A provider request got no HTTP response, and
`@meshsdk/provider`'s `parseHttpError` references the browser-only
`XMLHttpRequest`, so in Node it throws
`ReferenceError: XMLHttpRequest is not defined`. The worker treats any throw
as fatal and the transient unit has no restart policy, so it stayed down.
No transaction was in flight at `read_tip`, and the stage only reads.

**The fix in `<SHA>`:**
- `preprod/connect.mjs` `transientProviderError` classifies three kinds of
  failure as transient:
  - no HTTP response, including that `ReferenceError`;
  - network codes;
  - 408, 425, 429 and 5xx.

  The provider wrapper marks the error `transient`, and `chain-reader`
  keeps the mark.
- `preprod/judge-worker.mjs` `retryingTick` retries a transient failure only
  in the read stages (`read_tip`, `scan`, `reconcile`, `choose`,
  `select_inputs`), with backoff from 2 s to 60 s. Each retry logs
  `worker_provider_retry` and writes a not-ready heartbeat, which closes V2
  Create. A failure in `execute` stays fatal, because it may follow a
  submission. It is reconciled from the ledger on restart.
- `XMLHttpRequest` is **not** shimmed globally: axios chooses its adapter
  from it.
- Tests: `off-chain/src/seal-draw/preprod/worker-retry.test.ts`.

**0a. Immediate recovery with the code it already runs** (minutes; restores
V1 operations before the code change is deployed):

```sh
# 1. Record exactly how it ran, BEFORE reset-failed discards it. Do not print Environment.
systemctl show sd94-worker -p ExecStart -p WorkingDirectory -p User -p Group \
  -p Result -p ExecMainStatus -p ActiveEnterTimestamp > /root/sd94-worker.show
systemctl show sd94-worker -p Environment | tr ' ' '\n' | sed 's/=.*//' > /root/sd94-worker.env-names
systemctl show sd94-participant -p ExecStart -p WorkingDirectory -p User > /root/sd94-participant.show
journalctl -u sd94-worker --since "04:20" --until "04:35" -o cat > /root/sd94-worker.crash.log
# 2. Its state: the ledger's last record must be confirmed, and no live lock may remain.
#    SD_STATE comes from the recorded environment (read the one variable, not the file).
STATE=<SD_STATE of sd94-worker>
ls -l "$STATE"                       # worker.lock must be absent (the exit handler removes it)
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));const l=r.at(-1);console.log(r.length,l?.hash,l?.confirmed?.depth??"UNCONFIRMED")' \
  "$STATE/$P1-worker.json"
```

- If `worker.lock` exists, check that its PID is not running
  (`ps -p $(cat …lock)`) before removing it. A live PID means another worker
  runs on that key: stop and investigate.
- If the last record is `UNCONFIRMED`, that is fine. On start the worker
  follows that hash and does nothing else until it confirms or expires.

```sh
# 3. Start the SAME transient unit again. Do NOT reset-failed first: a failed
#    transient unit keeps its definition (/run/systemd/transient/sd94-worker.service)
#    until reset, so no environment value has to be handled or retyped.
test -f /run/systemd/transient/sd94-worker.service
#    A runtime drop-in adds a restart policy for the next transient failure (lost at reboot).
mkdir -p /run/systemd/system/sd94-worker.service.d
printf '[Service]\nRestart=on-failure\nRestartSec=30\n' > /run/systemd/system/sd94-worker.service.d/restart.conf
systemctl daemon-reload
systemctl show sd94-worker -p Restart -p ExecStart        # Restart=on-failure, ExecStart as recorded
systemctl start sd94-worker
# 4. Check.
systemctl is-active sd94-worker                       # active
journalctl -u sd94-worker -n 20 -o cat                # no worker_stopped
stat -c '%y' <its heartbeat path>                     # updated within 90 s
```

If the definition is gone (someone already ran `reset-failed`), then:
- rebuild the command with `systemd-run` from `/root/sd94-worker.show`;
- feed the environment through an owner-only `EnvironmentFile`, never on
  the command line;
- or go straight to step 3, the unit form.

**Way back.** `systemctl stop sd94-worker`. The worker holds no unsubmitted
state. V1 holders can still claim and refund through the participant service
and the app whether the worker runs or not. The worker fills orders and
settles; it holds no participant's funds.

**0b. Durable recovery** happens in step 2 below. The V1 worker moves to
`sealdraw-worker-v1.service` running `<SHA>`, which has the retry guard and
`Restart=on-failure`.

## 1. Verify the release before it touches the host

On a clean checkout of `<SHA>` (any machine):

```sh
git -C <checkout> rev-parse HEAD                                 # == <SHA>
npm install --prefix "$T" --save-exact @aiken-lang/aiken@1.1.24 rust-just@1.59.0
PATH="$T/node_modules/.bin:$PATH" just -f on-chain/Justfile build
node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json   # pinned validators, else stop
INDEXER_URL= npm --prefix off-chain test
node --test lace-hosting/routes.test.mjs
```

Pins checked by `blueprint-pins.mjs`:

| Validator | Hash |
| --- | --- |
| `seal_draw` | `aa46f5f2…5b` |
| `seal_draw_factory` | `9de8650a…ed` |
| `seal_draw_v2` | `f92b4c91…c2` |
| `seal_draw_factory_v2` | `a876b147…8b` |

`P1` and `P2` are the manifest digests the app pins. Recompute `P2` from the
V2 manifest with `seal-draw-web/scripts/release-pins.mjs`, and compare it
with the value in the `sealdraw-app` environment before using it anywhere.

## 2. Install the host side (console, as root; nothing restarts)

Templates: [`lace-hosting/deploy/host/`](../lace-hosting/deploy/host/).
Review each one, fill every `@PLACEHOLDER@`, then:

1. Install the accounts and directories:
   - `install -m 0644 sysusers-sealdraw.conf /etc/sysusers.d/sealdraw.conf`,
     then `systemd-sysusers`;
   - `install -m 0644 tmpfiles-sealdraw.conf /etc/tmpfiles.d/sealdraw.conf`,
     then `systemd-tmpfiles --create /etc/tmpfiles.d/sealdraw.conf`.
2. Put the code in place.
   - Run `git archive <SHA> blueprint lace-hosting off-chain seal-draw-web/scripts/release-pins.mjs`
     and extract it into `/srv/sealdraw/releases/<SHA>` as `sealdraw-deploy`.
   - Add the `blueprint/plutus.json` built in step 1.
   - Run the two `prepare` commands of `deploy.example.json` as
     `sealdraw-deploy`.
   - Run `ln -sfn releases/<SHA> /srv/sealdraw/current`.
3. Install the deployer itself:
   - `install -o root -g root -m 0644 lace-hosting/deploy/host.mjs /usr/local/lib/sealdraw/host.mjs`;
   - CI never updates this copy.
4. Write the configuration:
   - `/etc/sealdraw/manifests/v1.json` and `/etc/sealdraw/manifests/v2.json`:
     copies of the manifests the services use today, root 0644;
   - `/etc/sealdraw/{worker-v1,worker-v2,releases,participant-v1}.env` from
     `env.example`, root 0644. These hold names and public values only. The
     V1 values come from `/root/sd94-worker.show` and the running process.
5. Install the credentials, each root 0600 in a root 0700 directory, copied
   and never read:

   ```sh
   install -d -m 0700 /etc/sealdraw/credentials/{worker-v1,worker-v2,releases}
   install -m 0600 <V1 worker's provider file> /etc/sealdraw/credentials/worker-v1/provider.env
   install -m 0600 <V1 worker's mnemonic file> /etc/sealdraw/credentials/worker-v1/mnemonic
   install -m 0600 <service provider file>     /etc/sealdraw/credentials/releases/provider.env
   install -m 0600 <route secret file>         /etc/sealdraw/credentials/releases/route
   # worker-v2: its NEW key and provider file only (never V1's), during activation.
   ```

6. Move the V1 worker's state:

   ```sh
   install -d -o sealdraw-w1 -g sealdraw-w1 -m 0700 /var/lib/sealdraw/worker-v1
   cp -a "$STATE/." /var/lib/sealdraw/worker-v1/
   chown -R sealdraw-w1:sealdraw-w1 /var/lib/sealdraw/worker-v1
   ```

   The ledger `<P1>-worker.json` must keep `nlink == 1`, mode 0600.
7. Install the unit files:
   - install the three units root 0644 in `/etc/systemd/system`, then run
     `systemctl daemon-reload`;
   - do **not** enable or start them yet;
   - install `sudoers-sealdraw-deploy` with `visudo -cf` first, then the
     `authorized_keys`, with a new ed25519 key made for nothing else;
   - record each unit's `sha256sum` in `/etc/sealdraw/deploy.json`.

**Way back.** Remove the files. Nothing running has changed.

## 3. Migrate the V1 worker to its unit (no participant downtime)

The participant API does not depend on the worker for claims and refunds. The
worker is down for one stop and start.

```sh
systemctl stop sd94-worker                      # finishes its tick; lock released
test ! -e "$STATE/worker.lock"
cp -a "$STATE/." /var/lib/sealdraw/worker-v1/   # the latest ledger, taken after the stop
chown -R sealdraw-w1:sealdraw-w1 /var/lib/sealdraw/worker-v1
cmp "$STATE/$P1-worker.json" /var/lib/sealdraw/worker-v1/$P1-worker.json
systemctl enable --now sealdraw-worker-v1.service
journalctl -u sealdraw-worker-v1 -n 30 -o cat   # no worker_stopped; any worker_provider_retry recovers
jq '.v,.pin,.running,.funded,.following' /run/sealdraw-worker-v1/heartbeat.json   # 2, P1, true, true, null
```

**Way back.** `systemctl disable --now sealdraw-worker-v1`, copy the ledger
back to `$STATE`, and start `sd94-worker` as in 0a. Never run both at once:
the shared key lock (`/run/sealdraw-locks`) only covers the new unit, so the
order above is what protects the old one.

## 4. Participant cutover to the releases service (spec/seal-draw-v2.md, "Least-risk cutover recipe")

The steps are those of the spec. Here they use the units:

1. Set `ExecStart=… releases-service.mjs disabled` in the unit, record the
   new sha256, then `systemctl enable --now sealdraw-releases`.
   - It listens on 18793 next to `sd94-participant` on 18791.
   - Stop unless its startup line shows both releases `served: true`, and
     `curl -s 127.0.0.1:18793/api/v1/context` shows `P2` current and `P1`
     legacy with no Create.
2. Restart `sd94-participant` in `disabled`. Wait more than 3 minutes, then
   reconcile every pending hash of `<P1>.jsonl`.
3. Validate Caddy with `releases.caddy`, then reload it. A Caddy reload is
   graceful: open connections finish and there is no listener gap. Run the
   routed smoke with `SEALDRAW_EXPECT_PIN=P2 SEALDRAW_EXPECT_LEGACY_PINS=P1`.
   Then `systemctl stop sd94-participant`.
4. Optional, to hide the few seconds of a routine service restart:
   - add `lb_try_duration 30s` and `lb_try_interval 250ms` inside the
     `reverse_proxy` block of the live Caddyfile;
   - Caddy retries a request only when it cannot connect, so a write is
     never sent twice;
   - check this against the installed Caddy version before relying on it.

**Way back,** before any V2 draw exists:
- Caddy back to `judge.caddy`.
- Start `sd94-participant`, or `sealdraw-participant-v1.service` as the
  unit form.

V1 claims and refunds work on both paths: `releases-service` serves `P1` as
`drain`, with every exit.

## 5. Adopt (console only) and verify

```sh
bash /srv/sealdraw/current/lace-hosting/deploy/host/verify-host.sh --before-v2-activation   # every line PASS, fails=0
sudo -u sealdraw-deploy node /usr/local/lib/sealdraw/host.mjs adopt <SHA>   # refused over SSH
```

From Dot's machine, with the new key:

```sh
ssh -i <deploy key> -o IdentitiesOnly=yes sealdraw-deploy@<host> status
ssh … sealdraw-deploy@<host> 'sh -c id'
```

- `status` returns `current: <SHA>`, the pins, and units active or inactive.
- `sh -c id` is refused with "command refused". Expect the same refusal for
  any other command or for a PTY.

`sealdraw-worker-v2.service` stays inactive until activation. A deploy never
starts a stopped worker.

## 6. GitHub (Dot; `sealdraw-app` and `sealdraw-reviewer` are untouched)

```sh
R=dullbenz/merchant-voucher-cardano
# Environments, main only.
for E in sealdraw-deploy-plan sealdraw-vps; do
  gh api -X PUT repos/$R/environments/$E --input - <<'JSON'
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON
  gh api -X POST repos/$R/environments/$E/deployment-branch-policies -f name=main -f type=branch
done
# Optional: required reviewer on sealdraw-vps (add "reviewers":[{"type":"User","id":<id>}] above).
gh variable set SEALDRAW_PUBLIC_PIN         --env sealdraw-deploy-plan --repo $R --body "$P2"
gh variable set SEALDRAW_PUBLIC_LEGACY_PINS --env sealdraw-deploy-plan --repo $R --body "$P1"
gh variable set SEALDRAW_VPS_HOST       --env sealdraw-vps --repo $R --body <dns name>
gh variable set SEALDRAW_VPS_USER       --env sealdraw-vps --repo $R --body sealdraw-deploy
gh variable set SEALDRAW_VPS_KNOWN_HOSTS --env sealdraw-vps --repo $R --body "<dns name> ssh-ed25519 <host key read at the console>"
gh secret set SEALDRAW_VPS_DEPLOY_KEY   --env sealdraw-vps --repo $R < <deploy private key file>   # stdin; never on the command line
gh variable set SEALDRAW_DEPLOY_SURFACES --repo $R --body vps,reviewer,app
# SEALDRAW_DEPLOY_MODE stays unset (= dry-run) for now.
gh variable set SEALDRAW_DEPLOY --repo $R --body enabled
```

- Read the host key line at the console with
  `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, then copy the `.pub`
  line. Never use `ssh-keyscan`.
- Check that `gh api repos/$R/environments` lists four environments, and that
  `sealdraw-app` and `sealdraw-reviewer` are unchanged.
- Each value is set in exactly one place: the table in
  `lace-hosting/deploy/README.md`, "Which job reads what".
  - Do **not** add the VPS settings to `sealdraw-deploy-plan`, or the pins to
    `sealdraw-vps`. The `vps` job takes the pins and the action only from the
    plan job's outputs.
  - The two pin variables must hold the same values in
    `sealdraw-deploy-plan` and `sealdraw-app`. The app job refuses otherwise.
    Compare the variable names and values, which are not secret:

  ```sh
  for E in sealdraw-deploy-plan sealdraw-app; do gh variable list --env $E --repo $R | grep SEALDRAW_PUBLIC_; done
  gh variable list --env sealdraw-vps --repo $R      # only SEALDRAW_VPS_HOST, _USER, _KNOWN_HOSTS
  gh secret list --env sealdraw-vps --repo $R        # only SEALDRAW_VPS_DEPLOY_KEY (names only)
  ```

## 7. Staged enable: dry run, rehearsed deploy and rollback, then live

| Stage | `SEALDRAW_DEPLOY_MODE` | A push to `main` | `workflow_dispatch` |
| --- | --- | --- | --- |
| A | unset (`dry-run`) | `check` on the host only | `check` only; rollback refused |
| B | `manual` | `check` only | `deploy`, `rollback`, `check` |
| C | `live` | deploys VPS → reviewer → app | `deploy`, `rollback`, `check` |

A `check` runs every refusal a deploy would. It covers:
- adoption and pins;
- unit hashes and failed units;
- worker heartbeats, and workers following a transaction;
- the archive digest and entries.

It then stops. Nothing is extracted, switched or restarted, and the reviewer
and app jobs are skipped.

**Stage A.**
- Dispatch the workflow with `action=check` and `release_sha=<main tip>`.
- **Pass when** the `vps` job logs `{"result":"checked",…,"changed":false}`
  and the host's `history.jsonl` gains one `check` line.
- `readlink /srv/sealdraw/current` must be unchanged.

**Stage B.** Set `SEALDRAW_DEPLOY_MODE=manual`. Then:
1. Merge a reviewed no-op commit, for example a docs change, to `main`. The
   push only checks.
2. Dispatch `action=deploy` with `release_sha=<new tip>`.
   - **Pass when:** `deployed` with `previous: <SHA>`, the services serve
     `P2` + `P1` with no legacy Create, the V1 worker's heartbeat is fresh,
     running and funded, and the public app smoke passes.
3. Dispatch `action=rollback` with `release_sha=<new tip>`.
   - **Pass when:** `rolled-back` to `<SHA>`, and the same health holds.
4. Dispatch `action=deploy` again to return to the tip.

**Stage C.** Only after B passes, set `SEALDRAW_DEPLOY_MODE=live`.

**Turning it off** at any stage. Either one works:
- `gh variable set SEALDRAW_DEPLOY --repo $R --body off`;
- delete the variable.

The manual `SealDraw public sites` workflow keeps working as before.

## What routine CI can and cannot do

- **It can:** ship a reviewed `main` tree, restart the services and the
  workers that were running, and roll back.
- **It cannot:**
  - change pins, unit files, sudoers, Caddy, credentials or which units run;
  - start a stopped worker;
  - read a key;
  - run setup, the S0 splitter, signing, submission or Settings changes.

`deploy.test.mjs` checks that the workflow never names any of these.

## Found on the first host run (fixed in the templates and code)

- The sources import `.ts` modules, so every unit runs
  `node --import tsx …`. Without it the units crash at startup.
- The runtime applies validator parameters with the Aiken CLI. Install the
  pinned `aiken v1.1.24` root-owned at `/usr/local/lib/sealdraw/bin/aiken`.
  The units put that directory first on `PATH`, and `verify-host.sh` checks
  the version.
- systemd hands credentials over as `root:root 0440`, with an ACL for the
  unit's user. `ownerOnly` accepts exactly that case: a file directly in this
  process's `$CREDENTIALS_DIRECTORY`. Every other secret path stays
  owner-only.
- The routed API on 18793 needs a signed route header. The deployer holds no
  route key, so the releases service also answers `GET /api/v1/context`,
  and nothing else, on loopback port 18794. `deploy.json` points the health
  check there.
- `sealdraw-deploy`'s primary group is `sealdraw-code`, so its home
  directory in `tmpfiles` uses that group.
- Any Node 22 from 22.17 on is accepted. CI pins 22.17.0.

## Not verified offline

These were written and statically tested, not run on a host:
- the systemd units: credentials need systemd ≥ 250, and
  `verify-host.sh` checks the version;
- the sysusers `-:group` form;
- the sudoers file under `visudo`;
- the real `tar -tvf` listing format;
- Caddy `lb_try_duration` behaviour;
- the `gh api` environment calls.

Rehearse each in stages A and B.
