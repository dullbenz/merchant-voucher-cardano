# SealDraw V2: one-time Cardano activation (owner procedure, never CI)

Routine CI ([`sealdraw-deploy.yml`](../.github/workflows/sealdraw-deploy.yml))
ships code and nothing else. Every on-chain step of bringing V2 to life
happens **once**, by hand, with offline signing and a separate submission.
`lace-hosting/deploy/deploy.test.mjs` fails if the workflow or its deploy
script ever names the splitter, the S0 signer, setup, a mnemonic or a worker
setting.

| Step | Status | Who |
| --- | --- | --- |
| V2 Settings, factory and draw reference carrier | Done on Preprod | — |
| V2 worker funding (S0 `worker-all`) | This document | LotBill sends; Dot builds, reviews, signs offline and submits |
| V2 worker start | This document | Dot, on the host |
| Service `open` with both pins | Separate owner approval | Dot |

## Funding decision (LotBill)

The whole test-ADA transfer to the V2 intake address goes to the dedicated
Preprod V2 worker, less only the network fee:
- `#0`: 5 tADA collateral;
- `#1`: the rest, as operating funds.

There is no quota: the scheduled worker has per-job guards only:
- fee ≤ 2 tADA (contribute ≤ 1.5);
- collateral ≤ 5 tADA;
- exact net spend, with change back to the worker.

It uses confirmed funds only. Later top-ups to the worker address count once
they reach depth ≥ 3.

The earlier default `worker` and `split` records were never signed or
submitted. **Do not use them.** The S0 journal refuses any second body for
the same input once one is signed.

## 1. Transfer (LotBill)

Send the authorized amount, in one transaction, to the intake address in
`addresses.json`. Today that amount is exactly 2,000 tADA. That is this
transfer's amount, not a ceiling: the code has no 2,000 tADA cap. Use the
confirmed amount actually received:
- it must be at least 80.5 tADA;
- the authorization must equal it exactly;
- a transfer larger or smaller than the authorization is refused, and
  nothing above the authorization ever goes to the worker;
- the only upper bound is the ledger's total lovelace supply.

Wait for depth ≥ 3.

## 2. Build and review (Dot, read-only, unsigned)

From `off-chain/` of the reviewed release, with the owner-only keys
directory. `--authorized-lovelace` is the exact received amount:

```sh
node --import tsx src/seal-draw/preprod/splitter.mjs worker-all \
  --env-file <provider.env> --keys <keys dir> \
  --transfer-tx <transfer hash> --authorized-lovelace <exact lovelace received, e.g. 2000000000> \
  --carrier-address <V2 carrier address> \
  --peer-worker-addresses <V1 worker address> \
  --approve-all-to-worker <V2 worker address> --out <new dir>
```

Check `S0-worker-all.unsigned.json` by eye:
- one input, the transfer;
- exactly two outputs, both to the V2 worker;
- `#0` = 5000000;
- `#1` = the transfer minus 5000000 minus the fee;
- the fee is ≤ 500000;
- no collateral, mint, signer or validity bound;
- `next.worker` names `#1` as the seed and `#0` as the collateral, with
  `SD_WORKER_SEED_LOVELACE` equal to `#1`.

## 3. Sign offline (Dot, intake key, no network)

```sh
node --import tsx src/seal-draw/preprod/s0-sign.mjs --keys <keys dir> \
  --record <new dir>/S0-worker-all.unsigned.json \
  --carrier-address <V2 carrier address> --authorized-lovelace <same exact amount> \
  --peer-worker-addresses <V1 worker address> \
  --approve-all-to-worker <V2 worker address> --out <new file>
```

The signer rebuilds the plan from the keys and the re-typed flags. It
refuses on any difference in:
- the approval or the amount;
- the peers or a key;
- any output byte, or the fee;
- the worker settings.

## 4. Submit (Dot, separately) and confirm

- Re-check that the transfer is unspent.
- Submit once.
- Wait until both outputs are at depth ≥ 3. A submit response is not
  confirmation.

## 5. Start the V2 worker (Dot, host)

1. Install its credentials, root 0600:
   - `/etc/sealdraw/credentials/worker-v2/mnemonic`: the new V2 worker key,
     never V1's;
   - `provider.env` in the same directory.
2. Fill `/etc/sealdraw/worker-v2.env` from `lace-hosting/deploy/host/env.example`:

   ```
   SD_WORKER_SEED_REF=<S0>#1
   SD_WORKER_COLLATERAL_REF=<S0>#0
   SD_WORKER_SEED_LOVELACE=<#1 lovelace>
   ```

3. `bash …/verify-host.sh` must show every line PASS.
4. Run a first pass in observe mode, as a one-shot with **no** mnemonic and
   no `run` argument. It reads, prints `confirmedFunding:true` and exits:

   ```sh
   systemd-run --wait --pipe --uid=sealdraw-w2 --gid=sealdraw-w2 \
     -p SupplementaryGroups="sealdraw-code sealdraw-workers" \
     -p WorkingDirectory=/srv/sealdraw/current/off-chain \
     -p EnvironmentFile=/etc/sealdraw/worker-v2.env \
     -p LoadCredential=provider.env:/etc/sealdraw/credentials/worker-v2/provider.env \
     -p StateDirectory=sealdraw/worker-v2 -p StateDirectoryMode=0700 -p UMask=0077 \
     --setenv=SD_STATE=/var/lib/sealdraw/worker-v2 \
     --setenv=SD_WORKER_LOCKS=/run/sealdraw-locks \
     --unit=sealdraw-worker-v2-observe \
     sh -c 'SD_PROVIDER="$CREDENTIALS_DIRECTORY/provider.env" exec node src/seal-draw/preprod/judge-worker.mjs'
   ```
5. `systemctl enable --now sealdraw-worker-v2`.
6. Check `/run/sealdraw-worker-v2/heartbeat.json`. It must show `pin` = `P2`,
   `running` and `funded`, with `following` null.
7. V2 Create opens by itself once this heartbeat is strictly `online`, and
   only if the service runs `open` with both pins approved (separate step).

**To stop V2 Create:** run `systemctl stop sealdraw-worker-v2`. Within 90 s
its heartbeat is stale and Create closes. No other flow changes.

## After activation

Routine CI deploys restart the V2 worker together with the others; a stopped
worker stays stopped. Topping up the worker means sending tADA to its
address. The worker counts it after depth ≥ 3, and no CI or quota change is
involved.
