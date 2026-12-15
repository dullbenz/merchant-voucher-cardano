# S0 splitter: one owner transfer, exact funding (Preprod only)

**Status: built and tested offline only.** Nothing here has signed,
submitted or read the chain. Test ADA on Preprod only.

The existing paths are unchanged and remain the default:
- **Two sends (current).** 95 tADA and 5 tADA to the bootstrap key, then
  `setup.mjs --factory-funding-tx <95 hash> --settings-funding-tx <5 hash>`.
- **One multi-output send.** A single owner transaction with exactly two
  bootstrap outputs (larger ≥ 90 tADA, smaller ≥ 5 tADA, total ≤ 100 tADA),
  then `setup.mjs --funding-tx <hash>`. To fund the V2 worker in the same
  transaction, add outputs of exactly 75 tADA and 5 tADA to the worker
  address. If the owner's wallet can do this, it needs no splitter and no
  extra key.

Use the splitter when the owner can only send **one lump amount**, possibly
more than was authorized (for example 500 tADA deposited, 180 tADA
authorized).

## Keys and custody

Each role has its own key. `splitter.mjs` refuses any two roles that share a
payment key.

| Role | Holds | Signs | Where it lives |
| --- | --- | --- | --- |
| intake | the owner's one transfer, then only the S0 surplus (if kept) | S0, and only later the surplus recovery | operator machine, offline backup |
| bootstrap | the factory and Settings seeds, then the setup change | S1–S3, Settings governance | operator machine, offline backup |
| worker | its 75 tADA seed and 5 tADA collateral | worker jobs | worker host only |
| carrier | the draw reference script | **nothing**, while any draw of the release can still exit | offline only, never on any host |
| recovery | the owner's own address for surplus | — (the owner's wallet) | the owner |

Keep `addresses.json` in the keys directory (owner-only, mode 0700) and add
an `intake` address to it. Back up every recovery phrase **offline**, on
paper or another offline medium, before any funds arrive. Never put a phrase
in Git, a chat, a log, a browser wallet used for testing, CI, or the VPS.
Do not share the owner's personal recovery phrase with anyone; no step here
needs it.

**Carrier custody.** The carrier output holds the draw reference script that
every draw of the release spends against. Never spend it, sweep it, or
import its key into a wallet that might select it. Do this only once every
draw of the release has cleared every exit: claims, refunds, closes and
reclaims are done, and no order or receipt is left. Use a carrier key that
is separate from the intake, bootstrap and worker keys, so no routine signer
can ever select it.

## What S0 does

```
node --import tsx src/seal-draw/preprod/splitter.mjs split \
  --env-file <provider.env> --keys <keys dir> \
  --transfer-tx <owner's transfer hash> --authorized-lovelace <n> \
  --carrier-address <carrier addr> [--with-worker] \
  [--recovery-address <owner addr> --approve-recovery <owner addr>] \
  --out <new dir>
```

Read-only against the pinned Preprod provider. It writes
`S0-split.unsigned.json` and never signs or submits. It checks the following:
- The transfer is confirmed at depth ≥ 3 and pays **exactly one** ADA-only,
  unspent output to the intake key.
- Every role uses a different key. The recovery address is the owner's
  explicit choice, typed twice. It is **never** taken from the transfer's
  sender or inputs.
- S0 spends only that output and pays, in order:
  - `#0` factory seed `min(95, authorized − 5 − worker − 0.5)` tADA, at least
    90 tADA;
  - `#1` Settings seed 5 tADA;
  - with `--with-worker`: `#2` 75 tADA and `#3` 5 tADA to the worker;
  - then one plain ADA-only surplus output. It goes to the approved recovery
    address if one is given. Otherwise it goes back to the intake key, where
    nothing else ever spends it.
- The actual fee is at most 0.5 tADA. Principal plus fee never exceed the
  authorization. The rest of the transfer is never spent on SealDraw.
- An independent review decodes the unsigned bytes. It also runs setup's own
  seed check (`pickSeeds`) and the worker's exact 75 + 5 amounts. On any
  mismatch nothing is written.

Example: 500 tADA deposited, 180 authorized, `--with-worker`. The outputs are
94.5 + 5 to bootstrap and 75 + 5 to the worker, with about 0.18 tADA of fee.
The remaining 320.3 tADA or so goes back to the intake key (or to the
approved recovery address). At most 180 tADA of the authorization is used.

After S0 is confirmed at depth ≥ 3:
- run setup unchanged with `--funding-tx <S0 hash>`;
- the worker uses `SD_WORKER_SEED_REF=<S0>#2` and
  `SD_WORKER_COLLATERAL_REF=<S0>#3`.

## Signing S0

There is no signer for S0 in this repository. Signing is a separate,
owner-initiated step, done only after a person has compared
`S0-split.unsigned.json` with the plan above. Check the hash, every output
address and amount, the fee, and that the only input is the transfer.

Preferred: the owner avoids the intake key entirely by sending the exact
outputs themselves from their own wallet, as one multi-output transaction
(see the top of this page). They review every recipient and amount in the
wallet's own confirmation screen before approving. Nobody else ever handles
their recovery phrase.

## Recovering a kept surplus

```
node --import tsx src/seal-draw/preprod/splitter.mjs recover \
  --env-file <provider.env> --keys <keys dir> --s0 <dir>/S0-split.unsigned.json \
  --carrier-address <carrier addr> \
  --recovery-address <owner addr> --approve-recovery <owner addr> --out <new dir>
```

It refuses unless the input is exactly the surplus output S0 recorded. That
output must be confirmed, unspent, at the intake key, plain ADA and the
recorded amount. The transaction pays all of it, less a fee within the cap,
in one plain output to the owner-approved address. It never spends a seed, a
worker output, setup change or the carrier, and it is again unsigned and
reviewed.
