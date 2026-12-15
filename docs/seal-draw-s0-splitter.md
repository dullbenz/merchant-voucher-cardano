# S0 splitter: one owner transfer, exact funding (Preprod only)

**Status: built and tested offline only.** Nothing here has signed a real
transaction, submitted, or read the chain. Test ADA on Preprod only.

The existing paths are unchanged:
- **Two sends.** 95 tADA and 5 tADA to the bootstrap key, then
  `setup.mjs --factory-funding-tx <95 hash> --settings-funding-tx <5 hash>`.
- **One multi-output send.** One owner transaction with exactly two bootstrap
  outputs (larger ≥ 90 tADA, smaller ≥ 5 tADA, total ≤ 100 tADA), then
  `setup.mjs --funding-tx <hash>`. For the worker, outputs of exactly 75 tADA
  and 5 tADA to the worker address.

If the owner's wallet can send those exact outputs directly, that is still
the simplest path. It needs no intake key and no signer. Use the splitter
when the owner can send only **one lump amount**, possibly more than was
authorized.

## Modes and the smallest single transfer

| Mode | Use | Outputs, in order | Smallest transfer |
| --- | --- | --- | --- |
| `worker` | V2 Settings, factory and carrier are already on chain; fund only the V2 worker | `#0` 75 tADA, `#1` 5 tADA → worker | **81.5 tADA** (82 as a round number) |
| `split` | a new setup | `#0` factory seed, `#1` 5 tADA → bootstrap | 101.5 tADA |
| `split --with-worker` | a new setup plus its worker | as above, then `#2` 75 tADA, `#3` 5 tADA → worker | 181.5 tADA |

In every mode S0 ends with **one plain surplus output**. It goes to the
owner-approved recovery address, or else back to the intake key, where
nothing else ever spends it.

How the minimum is made up:
- the principal;
- the 0.5 tADA fee cap (the actual fee is about 0.17–0.18 tADA);
- 1 tADA of room for the surplus output. That covers the ledger minimum for
  any ADA-only key-address output, about 0.98 tADA.

**81 tADA cannot work.** 75 + 5 leaves 1 tADA, which cannot cover both a fee
and a valid surplus output. Neither the worker amounts nor the fee cap may
change.

Authorization: principal plus the actual fee must stay within
`--authorized-lovelace`. Worker mode needs at least 80,500,000 lovelace.
Anything deposited above that is never spent on SealDraw.

Worker mode never needs Settings, the factory or the bootstrap seeds. It
cannot touch deployed outputs: it spends only the one intake output. It
refuses any output to the carrier or the bootstrap key. Its intake, worker,
recovery and peer workers must all use different keys from each other and
from the bootstrap and carrier keys.

## Keys and custody

| Role | Holds | Signs | Where it lives |
| --- | --- | --- | --- |
| intake | the owner's one transfer, then only the S0 surplus (if kept) | S0, and later only the surplus recovery | operator machine; phrase backed up offline |
| bootstrap | setup seeds and setup change | S1–S3, Settings governance | operator machine; phrase backed up offline |
| worker (V2) | its 75 tADA seed and 5 tADA collateral | worker jobs | worker host only; a new key, never the pilot worker's |
| carrier | the draw reference script | **nothing**, while any draw of the release can still exit | offline only |
| recovery | surplus | — (the owner's wallet) | the owner |

- Add `intake` to `addresses.json` in the owner-only (0700) keys directory,
  and put its phrase in `intake.mnemonic` (0600).
- Back up every phrase **offline** before funds arrive. Never put one in Git,
  a chat, a log, CI, the VPS or a test browser wallet.
- No step needs the owner's personal phrase. Never share it.
- **Carrier custody.** Never spend, sweep or import the carrier output until
  every draw of the release has cleared every exit: claims, refunds, closes
  and reclaims, with no order or receipt left. The carrier key is separate
  from intake, bootstrap and worker, so no routine signer can select it.

## Commands for the V2 worker (Dot)

1. **The owner sends one transfer of 82 tADA** to the intake address. The
   lowest accepted amount is 81.5 tADA. Wait for depth ≥ 3.
2. **Build and review, read-only, unsigned.** From `off-chain/`:

   ```sh
   node --import tsx src/seal-draw/preprod/splitter.mjs worker \
     --env-file <provider.env> --keys <keys dir> \
     --transfer-tx <owner transfer hash> --authorized-lovelace 81000000 \
     --carrier-address <V2 carrier address> \
     --peer-worker-addresses <pilot worker address> \
     --out <new dir>
   ```

   To return the surplus straight to the owner, add
   `--recovery-address <owner addr> --approve-recovery <owner addr>`. That
   address comes from the owner, never from the transfer's sender.

   The command writes `S0-worker.unsigned.json`. Before going on, compare it
   by eye:
   - the only input is the transfer;
   - `#0` is 75000000 to the worker and `#1` is 5000000 to the worker;
   - the last output is the surplus;
   - the fee is at most 500000;
   - `spentOfAuthorization` is at most 81000000.
3. **Sign offline** with the intake key. This needs no provider or network,
   and never submits:

   ```sh
   node --import tsx src/seal-draw/preprod/s0-sign.mjs --keys <keys dir> \
     --record <new dir>/S0-worker.unsigned.json \
     --carrier-address <V2 carrier address> --authorized-lovelace 81000000 \
     --peer-worker-addresses <pilot worker address> \
     [--approve-recovery <owner addr>] --out <new file>
   ```

   The signer refuses if any of these holds:
   - an address is not testnet, or the keys are not Preprod;
   - the bytes do not re-review against a plan rebuilt from the keys
     directory and these re-typed flags;
   - the input is not the recorded plain intake transfer;
   - the phrase does not derive the intake address;
   - another key is needed;
   - signing changes the body or adds any witness but the intake key's.

   It journals each input in `<keys>/s0-journal/`. A second, different body
   for the same input is refused forever.
4. **Submit separately** (Dot). First re-check that the input is unspent at
   depth ≥ 3. A submit response alone is not confirmation: wait for the exact
   outputs at depth ≥ 3.
5. **Configure the V2 worker** with these settings:
   - `SD_WORKER_PIN=<P2>`;
   - `SD_WORKER_SEED_REF=<S0>#0` and `SD_WORKER_COLLATERAL_REF=<S0>#1`;
   - `SD_WORKER_ADDRESS=<worker>`;
   - `SD_PEER_WORKER_ADDRESSES=<pilot worker>`;
   - its own state directory and an absolute `SD_WORKER_HEARTBEAT`.

   See `spec/seal-draw-v2.md`.

## Everything to the worker (`worker-all`, opt-in)

This mode is for when the owner has authorized the **whole** intake transfer
for the V2 worker. Today's transfer is 2,000 tADA. That is its amount, not
a ceiling: worker-all has no 2,000 tADA cap. The earlier `worker` record
(75 + 5 + surplus) was never signed or submitted. Do not use it. Build a new
`worker-all` record instead.

The rules:
- **Exact authorization.** `--authorized-lovelace` must equal the transfer
  exactly. A larger transfer is refused (anything above the authorization
  never goes to the worker). A smaller one is refused too; authorize the exact
  amount received. The minimum is 80.5 tADA. There is no policy maximum;
  the only upper bound is the ledger's total lovelace supply.
- **Explicit opt-in.** You must pass `--approve-all-to-worker <worker address>`,
  typed exactly as the worker address in `addresses.json`.
- **Exactly two outputs, both to the worker:**
  - `#0` collateral, 5 tADA;
  - `#1` operating seed: the whole transfer less 5 tADA and the actual fee.
- **Fee** at most 0.5 tADA.
- **No other destination.** No surplus, recovery address or bootstrap output.
- **Key separation.** The worker, intake, bootstrap, carrier and peer workers
  must all use different keys.

For 2,000 tADA with a fee of about 0.18 tADA, the seed is about 1,994.82 tADA.
The exact figure is in the record's `next.worker.SD_WORKER_SEED_LOVELACE`.

```sh
node --import tsx src/seal-draw/preprod/splitter.mjs worker-all \
  --env-file <provider.env> --keys <keys dir> \
  --transfer-tx <owner transfer hash> --authorized-lovelace 2000000000 \
  --carrier-address <V2 carrier address> \
  --peer-worker-addresses <pilot worker address> \
  --approve-all-to-worker <V2 worker address> --out <new dir>

node --import tsx src/seal-draw/preprod/s0-sign.mjs --keys <keys dir> \
  --record <new dir>/S0-worker-all.unsigned.json \
  --carrier-address <V2 carrier address> --authorized-lovelace 2000000000 \
  --peer-worker-addresses <pilot worker address> \
  --approve-all-to-worker <V2 worker address> --out <new file>
```

The signer re-derives everything from the keys directory and the re-typed
flags. It refuses if any of these is wrong:
- the worker approval;
- the exact amount;
- the peers;
- any byte of the two outputs or the fee;
- the worker settings in the record (they must match the bytes).

The per-input journal still applies. Once any body is signed for the intake
transfer, a different one, such as the old `worker` record, is refused
forever.

After S0 is confirmed at depth ≥ 3, run the V2 worker with these settings:
- `SD_WORKER_SEED_REF=<S0>#1`;
- `SD_WORKER_COLLATERAL_REF=<S0>#0`;
- `SD_WORKER_SEED_LOVELACE=<seed from the record>`.

The runtime accepts the seed only at exactly that amount:
- at least 75 tADA;
- no 2,000 tADA ceiling, only the ledger's total supply;
- valid and at depth ≥ 3.

Without the variable it still requires exactly 75 tADA, so the old path is
unchanged. After the first confirmed job, the worker spends its own
confirmed change. It also uses plain ADA top-ups to its address of any
size, once they are valid and at depth ≥ 3. The per-job guards are unchanged: fee at most 2 tADA,
collateral at most 5 tADA, and an exact net spend.

## Recovering a kept surplus

```sh
node --import tsx src/seal-draw/preprod/splitter.mjs recover \
  --env-file <provider.env> --keys <keys dir> --s0 <dir>/S0-worker.unsigned.json \
  --carrier-address <carrier addr> \
  --recovery-address <owner addr> --approve-recovery <owner addr> --out <new dir>
```

The input must be exactly the surplus output S0 recorded: confirmed,
unspent, at the intake key, plain ADA, at the recorded amount. All of it,
less a fee within the cap, goes in one plain output to the approved address.
It never spends a seed, a worker output, setup change or the carrier. Sign
it with `s0-sign.mjs --keys <keys dir> --record <dir>/S0-recover.unsigned.json
--carrier-address <carrier addr> --approve-recovery <owner addr> --out <new file>`.
It is journaled like S0.
