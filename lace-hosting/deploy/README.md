# Automatic deployment after validated `main` (opt-in)

[`sealdraw-deploy.yml`](../../.github/workflows/sealdraw-deploy.yml) deploys
the VPS services and workers, the historical reviewer and the interactive app
after every push to `main` passes the offline checks. It stays off until the
repository variable `SEALDRAW_DEPLOY` is `enabled`. The manual
[`SealDraw public sites`](../../.github/workflows/seal-preview.yml) release
works the same either way. Both workflows share one concurrency group, so
they never deploy at the same time.

A routine push ships code and restarts what is already running. It never runs
setup, funding, a splitter or any signing, and it never changes pins, keys,
Caddy, unit files, or which units run. Pins change only when the owner edits
both the host configuration and the environment variables.

## Order and gates

1. **validate**: builds `blueprint/plutus.json` with the pinned Aiken 1.1.24.
   It is a gitignored artifact, so a clean checkout has none, and the
   off-chain `pretest` bundles it. The build must reproduce the deployed
   SealDraw validator hashes ([`blueprint-pins.mjs`](blueprint-pins.mjs)).
   Then: off-chain unit tests (offline), web tests, hosting and deploy tests,
   shell syntax.
2. **plan** ([`plan.mjs`](plan.mjs)): requires `main` with an unchanged tip.
   Surfaces always run in the fixed order `vps` → `reviewer` → `app`. Pins come
   only from `SEALDRAW_PUBLIC_PIN` and `SEALDRAW_PUBLIC_LEGACY_PINS`. A retained
   release (the pilot) can never be dropped.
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
     workers that were running.
   - Requires within `healthSeconds`:
     - each service's loopback `/api/v1/context` serves exactly the configured
       current and legacy pins (digests recomputed), with no legacy Create;
     - each restarted worker has a fresh, running heartbeat, and is funded if
       it was funded before.
   - Otherwise it switches back, restarts the same units and deletes the
     failed release.
4. **reviewer** and **app**: the same packaging, target and published checks as
   the manual release.
   - The app job first smoke-tests the live service through the current app,
     requiring the planned pins. Nothing is uploaded unless that passes.
   - If the published check fails, the job runs `vercel rollback` to the
     deployment `check-target.mjs` recorded.

A manual `workflow_dispatch` with `action: rollback` and `release_sha` set to
the VPS release being replaced switches the host back to its previous
deployed release, with the same health checks.

## GitHub configuration (least privilege)

| Where | Name | Value |
| --- | --- | --- |
| Repository variable | `SEALDRAW_DEPLOY` | `enabled` to turn it on; anything else is off |
| Repository variable | `SEALDRAW_DEPLOY_SURFACES` | Comma list of `vps`, `reviewer`, `app` |
| Repository variable | `SEALDRAW_SMOKE_MODE` | `disabled` (default) or `open`: the write mode the smoke requires |
| Environment `sealdraw-deploy-plan` | `SEALDRAW_PUBLIC_PIN`, `SEALDRAW_PUBLIC_LEGACY_PINS` | The verified pins (same values as `sealdraw-app`) |
| Environment `sealdraw-vps` | `SEALDRAW_VPS_HOST`, `SEALDRAW_VPS_USER` | DNS name; a dedicated non-root account |
| Environment `sealdraw-vps` | `SEALDRAW_VPS_KNOWN_HOSTS` | The host's ed25519 or ECDSA key line, read at the console (`ssh-keygen -lf`), never by `ssh-keyscan` |
| Environment `sealdraw-vps` (secret) | `SEALDRAW_VPS_DEPLOY_KEY` | A new ed25519 key used for nothing else |
| `sealdraw-reviewer`, `sealdraw-app` | As for the manual release | Unchanged |

The workflow token is `contents: read`. Restrict each environment to `main`
and add required reviewers if a person should approve each run. The CI side
never holds a wallet, mnemonic, provider key, route secret or Vercel admin
credential beyond the existing deploy tokens.

## The live VPS today, and the operational guard

The repository does **not** record how the live VPS runs its processes. What
it does document is:
- the read-only fallback `private.mjs` on `127.0.0.1:18789`, optionally in a
  container published only on host loopback (`SEALDRAW_CONTAINER=1`);
- the pilot service `judge.mjs` behind `judge.caddy` on 18791;
- the dual-release `releases-service.mjs` behind `releases.caddy` on 18793;
- the restricted pilot worker, with its own state directory and heartbeat.

There are no unit files, container definitions or paths in Git. Treat the
live layout as unknown until the owner inspects the host.

The deployer is built so that this unknown can only fail closed:
- It manages nothing until the owner, **at the console**:
  - writes `deploy.json`;
  - moves each process to a systemd unit that runs from
    `/srv/sealdraw/current/…`;
  - records each unit's SHA-256;
  - runs `adopt`.
- A process still running from another directory, in a container, or under
  another manager is not adopted. Every deploy is then refused at
  "current is not a deployer symlink" or "unit file changed". Nothing is
  migrated, stopped or replaced automatically.
- The read-only `private.mjs` fallback and Caddy are never managed. Switching
  Caddy between `judge.caddy` and `releases.caddy` remains the manual cutover
  in `spec/seal-draw-v2.md`.
- Keep `SEALDRAW_DEPLOY` unset until the adoption, a `status` call over the
  forced command, and one rehearsed deploy and rollback on the host have all
  succeeded.

Each worker unit must set `WorkingDirectory=/srv/sealdraw/current/off-chain`,
because the worker loads `../blueprint/plutus.json`. It must also keep its
`SD_STATE`, ledger, heartbeat and key files outside `/srv/sealdraw`.

## Host setup (owner, once)

1. Create the deploy account with no password and no shell sudo.
2. Install `host.mjs` root-owned, for example at
   `/usr/local/lib/sealdraw/host.mjs`, and keep it outside every release
   directory. CI never updates it.
3. Add an `authorized_keys` entry for the deploy account:

   ```
   restrict,command="/usr/bin/node /usr/local/lib/sealdraw/host.mjs" ssh-ed25519 AAAA… sealdraw-ci
   ```

4. Add `/etc/sudoers.d/sealdraw-deploy`, with one `stop`, `restart` and
   `start` line for each adopted unit and nothing else:

   ```
   sealdraw-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart sealdraw-releases.service, /usr/bin/systemctl stop sealdraw-worker-pilot.service, /usr/bin/systemctl start sealdraw-worker-pilot.service
   ```

5. Write `/etc/sealdraw/deploy.json` (root-owned, mode 0644):

   ```json
   { "root": "/srv/sealdraw", "unitDir": "/etc/systemd/system",
     "pins": { "current": "<pin>", "legacy": ["<pilot pin>"] },
     "units": [
       { "name": "sealdraw-releases.service", "kind": "service", "sha256": "<sha256 of the unit file>",
         "context": "http://127.0.0.1:18793/api/v1/context" },
       { "name": "sealdraw-worker-pilot.service", "kind": "worker", "sha256": "<…>",
         "pin": "<pilot pin>", "heartbeat": "/var/lib/sealdraw/pilot/heartbeat.json" } ],
     "prepare": [["/usr/bin/npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", "off-chain"],
                 ["/usr/bin/node", "off-chain/scripts/bundle-blueprint.mjs"]],
     "healthSeconds": 180, "keep": 3 }
   ```

6. Put the currently running code at `/srv/sealdraw/releases/<sha>`. Point
   `/srv/sealdraw/current` at `releases/<sha>`, and point the unit files at
   `/srv/sealdraw/current/…`. Then, at the console, run
   `node /usr/local/lib/sealdraw/host.mjs adopt <sha>`. Adoption is refused
   over SSH.

Keys, ledgers, heartbeats, provider files and journals stay in the units'
own state directories, never in a release directory. A leftover
`deploy.lock` after a crash blocks every deploy until the owner removes it.

**Not verified offline.** These have not been run:
- the real `tar` listing format on the host;
- `sudo`, `systemctl` and the forced command on a real VPS;
- the `vercel rollback` command of Vercel CLI 69.1.0.

Rehearse each one on the host before enabling the workflow.
