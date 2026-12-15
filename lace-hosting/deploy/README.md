# Automatic deployment after validated `main` (opt-in)

[`sealdraw-deploy.yml`](../../.github/workflows/sealdraw-deploy.yml) deploys
the VPS services and workers and the interactive app
after every push to `main` passes the offline checks. It stays off until the
repository variable `SEALDRAW_DEPLOY` is `enabled`. The manual
[`SealDraw public sites`](../../.github/workflows/seal-preview.yml) release
works the same either way. Both workflows share one concurrency group, so
they never deploy at the same time.

A routine push ships code and restarts what is already running. It never runs
release setup, funding or any signing, and it never changes pins, keys,
Caddy, unit files, or which units run. Pins change only when the owner edits
both the host configuration and the environment variables. Release setup and
worker funding are owner procedures ([spec/sealdraw-v3.md](../../spec/sealdraw-v3.md),
"Deployment (setup)").

## Order and gates

1. **validate**: builds `blueprint/plutus.json` with the pinned Aiken 1.1.24.
   It is a gitignored artifact, so a clean checkout has none, and the
   off-chain `pretest` bundles it. The build must reproduce the deployed
   SealDraw validator hashes ([`blueprint-pins.mjs`](blueprint-pins.mjs)).
   Then: off-chain unit tests (offline), web tests, hosting and deploy tests,
   shell syntax.
2. **plan** ([`plan.mjs`](plan.mjs)): requires `main` with an unchanged tip.
   Surfaces always run in the fixed order `vps` → `app`. Pins come
   only from `SEALDRAW_PUBLIC_PIN` and `SEALDRAW_PUBLIC_LEGACY_PINS` (empty
   while V3 is the only release).
3. **vps** ([`vps-deploy.sh`](../../.github/scripts/vps-deploy.sh) →
   [`host.mjs`](host.mjs)): sends a `git archive` of `blueprint`,
   `lace-hosting`, `off-chain` and `release-pins.mjs` over SSH to the host's
   forced command. The archive also carries the `blueprint/plutus.json` built
   and pin-checked in the same job. The host:
   - Refuses unless every one of these holds:
     - the archive holds exactly one built blueprint and the off-chain lockfile;
     - `current` is a release this deployer installed or that the owner adopted;
     - every adopted unit file matches its recorded SHA-256 and runs from `current/`;
     - the pins sent equal the host's pins;
     - no unit is `failed`;
     - every running worker has a fresh heartbeat and is not following an
       unconfirmed transaction.
   - Installs the release next to the others and runs the owner's `prepare`
     commands.
   - Switches `current` atomically. It then stops the running workers (each
     finishes its tick), restarts the services, and starts again only the
     workers that were running. A proof in progress is not lost: the worker
     unit uses `KillMode=process`, so its detached chiavdf children keep
     running and the restarted worker adopts them.
   - Requires within `healthSeconds`:
     - each service's loopback health `/api/v1/context` (port 18794; the deployer
       holds no route key) serves exactly the configured
       current and legacy pins (V3 digests recomputed: id, network, policy,
       script and factory hex, factory unit, verifier hash, script refs,
       preset), with no legacy Create;
     - each restarted worker has a fresh, running heartbeat, and is funded if
       it was funded before.
   - Otherwise it switches back, restarts the same units and deletes the
     failed release.
4. **app**: the same packaging, target and published checks as
   the manual release, built for `SEALDRAW_NETWORK` and checked at
   `SEALDRAW_ORIGIN`.
   - The app job first smoke-tests the live service through the current app,
     requiring the planned pins. Nothing is uploaded unless that passes.
   - If the published check fails, the job runs `vercel rollback` to the
     deployment `check-target.mjs` recorded.

A manual `workflow_dispatch` with `action: rollback` and `release_sha` set to
the VPS release being replaced switches the host back to its previous
deployed release, with the same health checks.

## Staged adoption (`SEALDRAW_DEPLOY_MODE`)

| Mode | A push to `main` | `workflow_dispatch` |
| --- | --- | --- |
| unset or `dry-run` | `check` | `check` (a `deploy` request is downgraded; `rollback` refused) |
| `manual` | `check` | `check`, `deploy`, `rollback` |
| `live` | `deploy` | `check`, `deploy`, `rollback` |

`check <sha> <tar sha256> <pin> <legacy>` is the host's dry run. It takes
the deploy lock and runs every refusal a deploy would:
- adoption and pins;
- unit hashes and failed units;
- worker heartbeats, and workers following a transaction;
- the archive size, digest and entries.

It then stops. It extracts, switches, prepares and restarts nothing, and it
reports `wouldRestart`. A check plan skips the app job.

Enable `live` only after both of these:
- a passing `check` in `dry-run`;
- a rehearsed `deploy` and `rollback` in `manual`.

The current host (hubserver) already runs in `live`.

## Host templates (`host/`)

Reviewed templates for the owner to fill and install at the console. CI
never installs them.

| File | Purpose |
| --- | --- |
| `sealdraw-service.service` | The participant service on 18793 (route-authenticated, behind [`sealdraw.caddy`](../sealdraw.caddy)), plus an unauthenticated loopback health listener on 18794 that answers only `GET /api/v1/context` for the deployer. Runs as `sealdraw-svc`, with no wallet key. |
| `sealdraw-worker.service` | The operator worker. Runs as `sealdraw-worker`, with its own key, state, proofs and heartbeat. Uses `KillMode=process` so a running proof survives a deploy restart. |
| `sysusers-sealdraw.conf` | Accounts. |
| `tmpfiles-sealdraw.conf` | Directories, including the key-lock directory. |
| `sudoers-sealdraw-deploy` | Exactly `restart` for services and `stop`/`start` for workers, on adopted units only. |
| `authorized_keys-sealdraw-deploy` | One key, `restrict,command=` the installed `host.mjs`. |
| `deploy.example.json` | Host configuration. |
| `env.example` | Public settings: names and placeholders only. |
| `verify-host.sh` | Read-only PASS/FAIL check of the host: accounts, the chiavdf venv, credentials (by mode only), env names, units, retired units. Prints no secret. |

Secrets reach each unit only as systemd credentials. The sources are
root 0600 under `/etc/sealdraw/credentials/<role>/`, and systemd exposes
them read-only to that unit's user. The service and the worker never share
a user, a key or a state directory. `deploy.test.mjs` checks that:
- the templates, sudoers and `deploy.json` agree;
- the deploy key is forced-command only;
- no template carries a secret.

## GitHub configuration (least privilege)

| Where | Name | Value |
| --- | --- | --- |
| Repository variable | `SEALDRAW_DEPLOY` | `enabled` to turn it on; anything else is off |
| Repository variable | `SEALDRAW_DEPLOY_MODE` | Unset or `dry-run` (check only), `manual` (dispatch may deploy and roll back), `live` (pushes deploy) |
| Repository variable | `SEALDRAW_DEPLOY_SURFACES` | Comma list of `vps`, `app` |
| Repository variable | `SEALDRAW_SMOKE_MODE` | `disabled` (default) or `open`: the write mode the smoke requires |
| Repository variable | `SEALDRAW_NETWORK` | `preprod` (default, staging) or `mainnet`: the network the app is built for and the smoke checks |
| Repository variable | `SEALDRAW_ORIGIN` | Optional; the product origin (default `https://sealdraw.vercel.app`). Set the same value on Vercel and in `service.env`. |
| Environment `sealdraw-deploy-plan` | `SEALDRAW_PUBLIC_PIN`, `SEALDRAW_PUBLIC_LEGACY_PINS` | The verified pins (same values as `sealdraw-app`) |
| Environment `sealdraw-vps` | `SEALDRAW_VPS_HOST`, `SEALDRAW_VPS_USER` | DNS name; a dedicated non-root account |
| Environment `sealdraw-vps` | `SEALDRAW_VPS_KNOWN_HOSTS` | The host's ed25519 or ECDSA key line, read at the console (`ssh-keygen -lf`), never by `ssh-keyscan` |
| Environment `sealdraw-vps` (secret) | `SEALDRAW_VPS_DEPLOY_KEY` | A new ed25519 key used for nothing else |
| `sealdraw-app` | As for the manual release | Unchanged |

Which job reads what. Each value has exactly one source:

| Job (environment) | Reads | Gets from earlier jobs |
| --- | --- | --- |
| `plan` (`sealdraw-deploy-plan`) | The repository variables, and the two pins | — |
| `vps` (`sealdraw-vps`) | `SEALDRAW_VPS_HOST`, `_USER`, `_KNOWN_HOSTS`, and the secret `SEALDRAW_VPS_DEPLOY_KEY` | `action`, `sha`, `pin`, `legacy`, `expected` (`PLAN_*`) |
| `app` (`sealdraw-app`) | Its own `SEALDRAW_PUBLIC_PIN` and `_LEGACY_PINS` | `pin`, `legacy` (the reviewed pins) |

How each job checks what it receives:
- The `vps` job re-validates the plan outputs and its own settings
  (`plan.mjs vps-action` and `command`). It refuses if `main` moved after the
  plan. It never reads the pin variables.
- The host then compares the pins with `deploy.json`.
- The `app` job keeps its independent integrity check. `public-site.sh`
  refuses unless the plan's pins equal `sealdraw-app`'s own. So the pins
  must be set to the same values in `sealdraw-deploy-plan` and
  `sealdraw-app`.
- The deploy key exists only in `sealdraw-vps`.

The workflow token is `contents: read`. Restrict each environment to `main`
and add required reviewers if a person should approve each run. The CI side
never holds a wallet, mnemonic, provider key, route secret or Vercel admin
credential beyond the existing deploy tokens.

## V3 cutover on the existing host (owner, once, before the merge)

The host (hubserver) already runs the deployer from the V1/V2 adoption: the
`sealdraw-deploy` account, its forced-command key, `/srv/sealdraw/current`
and Caddy on 18793. Those stay. What changes is the set of units, their
users and settings, and `host.mjs` itself, whose `digestOf` now covers the V3
manifest fields. CI never updates `host.mjs`, so the owner reinstalls it here.

**Old V1/V2 draws lose their service at this cutover.** Their units are
stopped and nothing serves or settles them afterwards. They hold test ADA
only.

Prerequisites, done first:
- V3 is deployed on chain and its record verified
  ([spec/sealdraw-v3.md](../../spec/sealdraw-v3.md), "Deployment (setup)");
- you have its pin (`manifestDigest`) and its deployment record.

Run the steps below at the console with sudo, from a checkout of the reviewed
`sealdraw-v3` commit with the pinned Aiken 1.1.24 and `just` on `PATH`.
- `$PIN` is the V3 pin.
- `$NET` is `preprod` or `mainnet`.
- `$sha` is `git rev-parse HEAD`.

Copy every secret with `install`, never with `cat` or an editor. The order
matters:
- the V3 code goes live only after V1/V2 have stopped (step 10);
- a deploy refuses to run until an adopted unit is running (step 11).

1. **Deployer.** Reinstall `host.mjs`:

   ```sh
   sudo install -o root -g root -m 0644 lace-hosting/deploy/host.mjs /usr/local/lib/sealdraw/host.mjs
   ```

2. **Accounts and directories.**

   ```sh
   sudo install -o root -g root -m 0644 lace-hosting/deploy/host/sysusers-sealdraw.conf /etc/sysusers.d/sealdraw.conf
   sudo systemd-sysusers /etc/sysusers.d/sealdraw.conf      # adds sealdraw-worker
   sudo install -o root -g root -m 0644 lace-hosting/deploy/host/tmpfiles-sealdraw.conf /etc/tmpfiles.d/sealdraw.conf
   sudo systemd-tmpfiles --create /etc/tmpfiles.d/sealdraw.conf
   ```

3. **Prover.** Create a root-owned chiavdf 1.2.4 venv:

   ```sh
   sudo python3 -m venv /usr/local/lib/sealdraw/vdf
   sudo /usr/local/lib/sealdraw/vdf/bin/pip install --no-cache-dir chiavdf==1.2.4
   ```

   Then time one proof at the production T before opening writes, with
   `off-chain/vdf/prove_v3.py`. Draws closing faster than the host's cores
   can prove them fall back to refunds. `SD_PROVER_CONCURRENCY` sets how many
   proofs run at once.
4. **Stage the V3 code.** Do not switch `current` yet: the old units still
   run from it. This is what a CI deploy would do; the commands run as the
   deploy account:

   ```sh
   just -f on-chain/Justfile build && node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json
   d=/srv/sealdraw/releases/$sha
   sudo -u sealdraw-deploy mkdir -m 0750 "$d"
   git archive --format=tar "$sha^{tree}" -- blueprint lace-hosting off-chain seal-draw-web/scripts/release-pins.mjs | sudo -u sealdraw-deploy tar -x -C "$d"
   sudo -u sealdraw-deploy install -m 0640 blueprint/plutus.json "$d/blueprint/plutus.json"
   ( cd "$d" && sudo -u sealdraw-deploy npm ci --ignore-scripts --no-audit --no-fund --prefix off-chain )
   ```

5. **Manifest.** Install the verified deployment record:

   ```sh
   sudo install -d -o root -g root -m 0755 /etc/sealdraw/manifests
   sudo install -o root -g root -m 0644 <verified record>.json /etc/sealdraw/manifests/sealdraw.json
   ```

6. **Worker key and credentials.** Create the key on the host, without ever
   printing it, or reuse a worker key already funded for this purpose. Fund
   its address (printed by `keygen`) with one transfer of any amount; the
   worker splits its own collateral and can be topped up later. Then install
   the credentials, reusing the existing provider and route credentials:

   ```sh
   ( cd "$d/off-chain" && sudo node --import tsx src/seal-draw/host/setup.mjs keygen --network $NET --role worker --keys /root/sealdraw-worker-keys )
   sudo install -d -o root -g root -m 0700 /etc/sealdraw/credentials/worker /etc/sealdraw/credentials/service
   sudo install -o root -g root -m 0600 /root/sealdraw-worker-keys/worker.mnemonic /etc/sealdraw/credentials/worker/mnemonic
   sudo install -o root -g root -m 0600 /etc/sealdraw/credentials/releases/provider.env /etc/sealdraw/credentials/worker/provider.env
   sudo install -o root -g root -m 0600 /etc/sealdraw/credentials/releases/provider.env /etc/sealdraw/credentials/service/provider.env
   sudo install -o root -g root -m 0600 /etc/sealdraw/credentials/releases/route /etc/sealdraw/credentials/service/route
   ```

   - The route secret is reused, so Vercel's `SEALDRAW_ROUTE_SECRET` stays as
     it is.
   - The provider file must be for `$NET`: both units check its chain
     identity at start-up.
   - Back up `/root/sealdraw-worker-keys` offline.
7. **Settings.** Fill and install the two env files, root-owned 0644 in
   `/etc/sealdraw/`. Use the names in [`host/env.example`](host/env.example):
   - `service.env`: `SD_PIN`, `SD_MANIFEST`, `SD_APPROVE`,
     `SD_WORKER_ADDRESSES`, and optionally `SEALDRAW_ORIGIN`;
   - `worker.env`: `SD_PIN`, `SD_MANIFEST`, `SD_WORKER_ADDRESS`, and
     optionally `SD_PROVER_CONCURRENCY`, `SD_PEER_WORKER_ADDRESSES`.
8. **Units.**
   1. Fill `@NODE@` (the absolute node path) in both unit templates, and
      `@MODE@` (`disabled` first) in the service template.
   2. Install both root-owned 0644 in `/etc/systemd/system/`.
   3. Write `/etc/sealdraw/deploy.json` from
      [`host/deploy.example.json`](host/deploy.example.json): `pins.current`
      is `$PIN`, `legacy` is `[]`, and each unit's `sha256` is the output of
      `sha256sum /etc/systemd/system/<unit>`.
   4. Run `sudo systemctl daemon-reload`.
9. **Sudoers.** The new file names only the two V3 units:

   ```sh
   sudo visudo -cf lace-hosting/deploy/host/sudoers-sealdraw-deploy
   sudo install -o root -g root -m 0440 lace-hosting/deploy/host/sudoers-sealdraw-deploy /etc/sudoers.d/sealdraw-deploy
   ```

10. **Retire V1/V2, then switch and adopt.**

    ```sh
    sudo systemctl disable --now sealdraw-releases.service sealdraw-worker-v1.service sealdraw-worker-v2.service
    sudo systemctl disable --now sealdraw-participant-v1.service   # harmless if it was never installed
    sudo -u sealdraw-deploy ln -sfn "releases/$sha" /srv/sealdraw/current.next
    sudo -u sealdraw-deploy mv -T /srv/sealdraw/current.next /srv/sealdraw/current
    sudo node /usr/local/lib/sealdraw/host.mjs adopt "$sha"
    ```

11. **Start V3.** Run
    `sudo systemctl enable --now sealdraw-service.service`. Once the
    worker's funding is confirmed at depth 3 or more, also run
    `sudo systemctl enable --now sealdraw-worker.service`. Caddy is
    unchanged: [`sealdraw.caddy`](../sealdraw.caddy) is the same site, on
    the same port 18793, as the old `releases.caddy`.
12. **Check.** Run
    `sudo bash lace-hosting/deploy/host/verify-host.sh`; add
    `--before-worker-funding` while the worker is still stopped. Then run
    `node /usr/local/lib/sealdraw/host.mjs status`. Finally, check
    `curl -s http://127.0.0.1:18794/api/v1/context`: it must report
    `identity.ok`, the network, and `deployment.manifestDigest = $PIN`.
13. **GitHub.** Set these, then merge to `main`; the push deploys:
    - `SEALDRAW_PUBLIC_PIN` = `$PIN` in both `sealdraw-deploy-plan` and
      `sealdraw-app`;
    - `SEALDRAW_PUBLIC_LEGACY_PINS` empty in both;
    - repository variables `SEALDRAW_DEPLOY_SURFACES=vps,app` and
      `SEALDRAW_NETWORK` (`preprod` for staging);
    - `SEALDRAW_ORIGIN` only if it is not the default.

The `sealdraw-deploy` account, its forced-command key and the GitHub
`sealdraw-vps` environment are unchanged.

To open writes, edit `@MODE@` in the service unit to `open`, record its new
sha256 in `deploy.json`, restart it, and set `SEALDRAW_SMOKE_MODE=open`.

## First-time host setup (a new host)

1. Apply the sysusers and tmpfiles templates.
2. Install `host.mjs` root-owned at `/usr/local/lib/sealdraw/host.mjs`,
   outside every release directory. CI never updates it.
3. Install the forced-command key from
   [`host/authorized_keys-sealdraw-deploy`](host/authorized_keys-sealdraw-deploy)
   for `sealdraw-deploy`, and the sudoers file.
4. Do cutover steps 3 to 8, then the switch, `adopt` and start of steps
   10 and 11. Adoption is refused over SSH.
5. Run `verify-host.sh`. Then enable `SEALDRAW_DEPLOY` in `dry-run`, then
   `manual`, then `live` (see "Staged adoption").

Keys, ledgers, proofs, heartbeats, provider files and journals stay in the
units' own state directories, never in a release directory. A leftover
`deploy.lock` after a crash blocks every deploy until the owner removes it.

**Not verified offline.** These have not been run:
- the real `tar` listing format on the host;
- `sudo`, `systemctl` and the forced command on a real VPS;
- the `vercel rollback` command of Vercel CLI 69.1.0.

Rehearse each one on the host before enabling the workflow.
