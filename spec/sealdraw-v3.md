# SealDraw V3 — mainnet-ready release (design)

Status: **implemented; not yet deployed.** Supersedes the
pilot (V1) and V2; both are removed from the app, server and worker. The same
code runs on Preprod (staging) and mainnet; the network is a deploy setting.

## 1. What changes from V2

| Area | V2 | V3 |
|---|---|---|
| Ticket price | fixed 5 ADA | creator's choice within bounds (§3) |
| Sale length | fixed 15 min | creator's choice within bounds (§3) |
| Ticket cap | optional, 1 … 2²⁴ | unchanged |
| Seal window | 3 min | **10 min** |
| VDF delay `T` | 1,024 (demo; grindable) | **1,600,000,000** (§5) |
| Refund opens | close + 2 h | seal end + settlement window (§4) |
| Discriminant, challenge prime | LOTBILL/v2 blake2b derivations | **chiavdf 1.2.4** `CreateDiscriminant` / `GetB` (§6) |
| Prover | pure Python, demo-sized `T` | chiavdf native `prove` |
| Domain tags | `SEALDRAW/v1/…` | `SEALDRAW/v3/…` |
| Network | Preprod pinned in code | `Config.magic` + deploy setting |

Every other transition (fill, cancel, contribute, merge, verification steps,
settle, sweep, claim, refund, close, reclaim, discard, burn) keeps the V2/pilot
rules, reading amounts and deadlines from the draw's own `Terms`.

## 2. Scripts and parameters

| Script | Parameters | Size (unapplied) |
|---|---|---|
| `seal_draw` (mint, spend): pots, nodes, orders, receipts, verification states | `Config { factory, settings_policy, settings_name, magic, timing, verifier }` | 12,092 B |
| `seal_draw_factory` (mint once; never spendable) | bootstrap out-ref | 762 B |
| `seal_draw_verifier` (withdraw, publish) | none | 5,954 B |

The VDF arithmetic lives in the verifier, a withdrawal script, so the draw
script stays well under the 16,384-byte transaction limit for its reference
script (with everything in one script it was 15,953 B before parameters).
Every verification step withdraws 0 from the verifier's credential; the
verifier checks that each `Progress(step)` input's Verify state reaches the
phase `advance` computes, and the draw script checks that the verifier ran
and that nothing but the phase changed. The verifier's credential is
registered once at setup (2 ADA deposit); its publish handler accepts only
registration, so it can never be deregistered.

Initialization order (no hash cycle): verifier hash `V` (no parameters);
factory `F` from a bootstrap out-ref; draw `P` from `Config{F, …, V}`; the
factory token's datum names `P`.

`timing = { seal_ms, settle_ms, iterations }`. Production values:
`seal_ms = 600_000`, `settle_ms` per §4, `iterations = 1_600_000_000`. A devnet
test instance applies small values; it has a different hash and is labelled as
a test instance wherever it appears.

## 3. Creator-chosen terms (checked at Create)

| Term | Bound (hard, in the script) | Narrowed by Settings |
|---|---|---|
| Ticket price | 1 ADA ≤ price ≤ 100,000 ADA | ≥ `min_ticket_price` |
| Sale length `close − start` | 10 min ≤ L ≤ 30 days | within [`min_sale_ms`, `max_sale_ms`] |
| Ticket cap | 1 ≤ cap ≤ 2²⁴ | — |

`close` must be slot-aligned (multiple of 1,000 ms). Value bound: node lovelace
≤ node deposit + 2²⁴ × 10¹¹ ≈ 1.7 × 10¹⁸ < 2⁶⁴. Seed, receipt ADA and deposits
stay fixed amounts measured against the ledger minimum.

## 4. Deadlines

`seal_end = close + seal_ms`; `refund_at = seal_end + settle_ms`.
`settle_ms` must cover: proving `T` on the worker, every verification checkpoint
transaction and Settle, with margin. At the measured 200,541 squarings/s
(Apple M2 Pro, chiavdf 1.2.4, `docs/vdf-timing.md`) proving takes 2 h 13 min.
On the production worker host (AMD EPYC VPS, one core) a T = 2 × 10⁷ proof
measured 101,074 squarings/s, so T = 1.6 × 10⁹ takes about 4 h 24 min, plus
about 30–60 min of verification transactions and confirmations. 6 h would
leave under an hour of margin for a restart, a provider outage or a second
draw queued behind the first, so **`settle_ms` = 12 h** (43,200,000 ms). The
full-size benchmark on the same host is recorded in the release notes.

Throughput consequence: one prover core settles one draw per proving time.
Draws closing faster than the worker's cores can prove fall back to refunds.
Verification is permissionless, so any party may run a prover.

## 5. Fairness argument (for review)

The winner is a deterministic function of the frozen transcript, through a
Wesolowski VDF with delay `T`. A party that can choose the final transcript
entry and evaluate the VDF on candidates before the transcript freezes could
choose the winner. V3's claim is conditional:

> If at least one contribution that the attacker cannot predict is included in
> the seal window, and nobody can evaluate `T` squarings within `seal_ms`, the
> attacker cannot predict the outcome of any transcript they can still
> influence before it freezes.

- `T = 1.6 × 10⁹` takes 615 s at 2.6 M squarings/s, twice the specialised
  hardware model in `docs/vdf-timing.md` (sources there). Revisit if hardware
  estimates change.
- Honest contributions: the operator's worker contributes a fresh random nonce
  at seal opening; every ticket holder can contribute from the app.
- Not covered: a party that can censor every honest contribution for the whole
  window (would require producing every block for 10 minutes), and collusion
  of every contributor.

## 6. VDF verification compatible with chiavdf 1.2.4

The worker runs `chiavdf.prove(root, x, 1024, T)` with `x` the generator form
(BQFC `0x08 ‖ 0⁹⁹`). On chain:

- `D = −HashPrime(root, 1024, {0, 1, 2, 1023})`.
- `ℓ = HashPrime(BQFC(x) ‖ BQFC(y), 264, {263})`.
- `HashPrime(seed, n, mask)`: treat `seed` as a big-endian counter of its own
  width; for each candidate, increment and take SHA-256 until `n` bits are
  collected (big-endian), set the mask bits and bit 0, accept the first prime.
  Skipped candidates are proven composite by hints (factor or Miller–Rabin
  witness); the accepted one passes hash-derived Miller–Rabin rounds.
- `BQFC(y)`: chiavdf's compressed serialization (partial extended GCD to
  `⌊√a⌋`, then `g`, `a/g`, `t/g`, `b0`, little-endian fields, 100 bytes),
  computed on chain from `(a, b)` in the first verification phase (`Encode`)
  so the encoding is canonical. chiavdf's three special encodings (identity,
  generator, `b = a`) are not produced: a VDF output is one of those only with
  negligible probability, and it is fixed by the transcript, not chosen; such
  a draw cannot verify and refunds.
- Accept iff `π^ℓ · x^(2^T mod ℓ) = y`, in checkpoints as before.
- `winner = int(H("SEALDRAW/v3/winner" ‖ root ‖ BQFC(y))) mod sold`.

Cross-check (reference Python, `off-chain/vdf/`): discriminants match chiavdf
5/5; BQFC serialization 12/12; proofs from `chiavdf.prove` accepted with the
derived `ℓ` 6/6 and rejected for a wrong `T` 6/6.

## 7. Removed with V1 and V2

Counted factory and admissions, presets 1 and 2, `remainingCreates`, legacy
releases (`drain`, `recovery`), the V1 participant and worker, the pilot
archive, release pins for V1/V2 and the hackathon reviewer link.

## 8. Deployment (setup)

One release is deployed by five setup transactions, built by
`off-chain/src/seal-draw/host/setup.mjs`, signed one at a time by
`sign.mjs`, and read back by `verify.mjs`. Only `verify.mjs` writes the
deployment record (`sealdraw/deployment/v3`, template
`off-chain/deployments/sealdraw.template.json`). The same commands deploy
Preprod (staging) and mainnet; `--network` selects the network and must
equal the provider env file's `CARDANO_NETWORK`. Every address must belong
to that network.

**Nothing is signed unless every check passes.** `sign.mjs` checks, in
order:

1. the pinned identity of the network;
2. the artifact's bytes against its declarations (hash, fee, inputs,
   outputs, datums, reference scripts only at the reference address, the
   verifier registration only in S5, no validity bound, change only to the
   bootstrap key);
3. that the previous step is confirmed at depth ≥ 3;
4. that every input is live at the bootstrap address;
5. that the bootstrap key is the only key the body needs.

After signing it checks that the body and hash are unchanged and that the
only witness is the bootstrap key's. It never submits. `setup.mjs` never
signs or submits.

### Roles

All three keys are made by `setup.mjs keygen --role <role>` into one owner-only keys directory (0700). Each mnemonic is written to `<keys>/<role>.mnemonic` (0600) and never printed; `<keys>/addresses.json` (0600) holds `bootstrap`, `reference` and `worker` for one network. keygen refuses to replace a key, and refuses a key equal to another role's.

| Role | Holds |
|---|---|
| Bootstrap | The setup funding, then the reserve. It is also the Settings propose/apply key: back the keys directory up offline. |
| Reference | Only the draw and verifier reference scripts. Never spend these two outputs: every draw uses them. Its payment key must differ from the bootstrap and worker keys; the runtime refuses it as a participant. |
| Worker | The operating seed and collateral (§ funding below). |

`setup.mjs`, `sign.mjs` and `verify.mjs` take the bootstrap and reference addresses from `addresses.json`; there is no address flag to get wrong.

### Steps

The owner funds setup with **one transfer**: one transaction paying exactly one ADA-only output, of any amount, to the bootstrap address. Every step spends a single bootstrap-key UTxO and returns its ADA-only change to the bootstrap key; the next step spends that change.

| Step | Spends | Does |
|---|---|---|
| S1 Settings launch | The transfer (the Settings seed) | Mints the ContractsLibrary Settings NFT. The datum is: not paused, `min_sale_ms` 600,000, `max_sale_ms` 2,592,000,000, `min_ticket_price` 1,000,000. The apply delay is 1 day on mainnet and 0 on Preprod. |
| S2 Factory bootstrap | S1's change (the bootstrap out-ref) | Mints `SEALDRAW/v3/factory`; datum `Factory{draw policy, 3}`. The output is never spendable. |
| S3 Draw reference | S2's change | Places the draw script as a reference script at the reference address. |
| S4 Verifier reference | S3's change | Places the verifier script at the same address. |
| S5 Verifier registration | S4's change | Registers the verifier's script credential (Conway registration, 2 ADA key deposit), witnessed by its `publish` handler. It can never be deregistered. |

- **Ordering.** The factory is parameterized by its bootstrap out-ref: (S1's transaction hash, S1's change index). Both are fixed by S1's *unsigned* body, so the factory hash, the draw policy and the whole release identity are known, and reviewed, before anything is signed. `verify.mjs` refuses a record whose bootstrap out-ref is not S1's change (`setup-funding.test.ts`).
- **Collateral.** S1, S2 and S5 run scripts. Their collateral is the same bootstrap UTxO the step spends, with the collateral return to the bootstrap key; the owner never sends a separate collateral output.
- Each step is signed only after the one before it is confirmed at depth ≥ 3. The transfer must itself be at depth ≥ 3 before `build`.
- No step has a validity bound, so signed bytes stay valid until their inputs are spent.
- Mainnet always uses the production timing (§ 4). `--seal-ms`, `--settle-ms` and `--iterations` are accepted on Preprod only.

### Funding

There is no cap: setup spends only what S1–S5 need, and everything else stays with the bootstrap key as its reserve, which must be at least **20 ADA**. A transfer below the minimum is refused with the exact shortfall in lovelace. `setup.mjs estimate` prints the exact minimum without any funding; `build` recomputes it at the real out-ref.

Figures are from `setup.mjs estimate`, with Mesh's default Conway parameters. They equal Preprod's and mainnet's live values: 44 lovelace/byte + 155,381, 4,310 lovelace per UTxO byte, 15 per reference-script byte, prices 0.0577 / 0.0000721, 2 ADA key deposit. Scripts are evaluated locally.

| Item | Lovelace | Recoverable |
|---|---|---|
| Draw reference output (12,219-byte script) | 53,689,670 | By the reference key, only once the release is retired: every draw needs it |
| Verifier reference output (5,954-byte script) | 26,687,520 | By the reference key, only once the release is retired |
| Verifier registration deposit | 2,000,000 | Never: the verifier refuses deregistration |
| Factory output | 2,000,000 | Never: the factory refuses every spend |
| Settings output | 1,500,000 | Only by closing Settings (burns its NFT; no new draws for the release), by the bootstrap key |
| Fees S1–S5 (310,941 + 223,677 + 706,349 + 430,689 + 437,966) | 2,109,622 | — |
| **Spent by setup** | **87,986,812** | |
| Reserve floor, kept by the bootstrap key | 20,000,000 | Any time, by the bootstrap key |
| **Minimum transfer, Preprod** | **107,986,812** | |

- **Preprod: send 108 tADA** in one output. After setup, **20.013188 tADA** remain with the bootstrap key.
- **Mainnet:** the minimum is 108,004,404 lovelace (different hashes change S2 and S5's fees slightly). Send **109 ADA**; about 20.996 ADA remain.
- The real minimum differs from the estimate by at most a few hundred lovelace, because the real out-ref changes the hashes. `build` prints it, and refuses below it.
- Collateral is at risk only in S1, S2 and S5 (about 0.47, 0.34 and 0.66 ADA), and only if a script failed after local evaluation had accepted it.

The worker is funded separately with two sends to the worker address:

- exactly **75 ADA** (the seed);
- exactly **5 ADA** (the collateral).

### Runbook

Run from `off-chain/` with the pinned tools on `PATH`, after `just build`, which writes `blueprint/plutus.json`. `NET` is `preprod` or `mainnet`; `ENV` is the owner-only provider env file; `<keys>` is the owner-only keys directory on the host.

1. **Keys.** Make whichever key the directory does not have yet:

   ```
   node --import tsx src/seal-draw/host/setup.mjs keygen --network $NET --role bootstrap --keys <keys>
   node --import tsx src/seal-draw/host/setup.mjs keygen --network $NET --role reference --keys <keys>
   ```

   Each prints only the role and address. Back up `<keys>` offline.
2. **Amount.**

   ```
   node --import tsx src/seal-draw/host/setup.mjs estimate --network $NET --keys <keys>
   ```

   It prints `sendWholeAda` (the minimum, rounded up to whole ADA), what remains afterwards and what is recoverable.
3. **Fund.** Send that amount, or more, to the bootstrap address as **one output in one transaction**. Wait for depth ≥ 3.
4. **Build.**

   ```
   node --import tsx src/seal-draw/host/setup.mjs build --network $NET --env-file $ENV --keys <keys> --funding-tx <hash> --out <setup dir>
   ```

   On a short transfer it refuses with `short by <n> lovelace`. Setup spends one output only, so a second send cannot top the first up: send one new transfer of the full amount and build from its hash. The short one stays with the bootstrap key. Review `<setup dir>/summary.json`: the report, fees, locked amounts, reserve, sizes and expected outputs.
5. **For each of S1 … S5, in order:**
   1. Sign:

      ```
      node --import tsx src/seal-draw/host/sign.mjs --network $NET --env-file $ENV --keys <keys> --dir <setup dir> --step S<n> --out <setup dir>/S<n>.signed.json
      ```

   2. Submit the exact signed bytes:

      ```
      node --import tsx src/seal-draw/host/submit.mjs --network $NET --env-file $ENV --signed <setup dir>/S<n>.signed.json
      ```

      A response is not confirmation. If the outcome is `unknown`, do not re-sign; follow the hash.
   3. Wait, then run:

      ```
      node --import tsx src/seal-draw/host/verify.mjs --network $NET --env-file $ENV --keys <keys> --dir <setup dir> --step S<n>
      ```

      Continue only on exit code 0 (confirmed at depth ≥ 3); exit code 3 means pending.
6. **Record.**

   ```
   node --import tsx src/seal-draw/host/verify.mjs --network $NET --env-file $ENV --keys <keys> --dir <setup dir> --write-manifest deployments/sealdraw-$NET.json
   ```

   It refuses unless:
   - all five steps are confirmed;
   - every protocol output is unspent;
   - the bootstrap out-ref is S1's change and S2's only input;
   - the S5 registration is the verifier's;
   - a fresh application of the blueprint reproduces every hash, address and datum.

   It prints the release id and `manifestDigest`, which is the pin the service and worker are configured with.

## 9. Operator worker and transaction limits

The worker (`off-chain/src/seal-draw/host/worker-service.mjs`) holds its own
key and is funded separately from setup (75 ADA seed + 5 ADA collateral). It
never creates draws or places orders. Per draw it: fills orders while the sale
is open; contributes one fresh random 32-byte nonce in the seal window; merges
at seal end; proves; runs every verification step; settles and sweeps. If
proving or verification cannot finish before `refund_at`, the draw refunds:
that is the contract's timeout path, not an operator decision.

**Proving survives a restart.** Every push to `main` restarts the worker. The
prover (`worker/prover.mjs`) runs chiavdf in a detached child that writes its
answer to a file and records its PID in a lock file; the next worker adopts a
live child or reads the answer of one that ended, and retries a child that
died without one (once). The systemd unit uses `KillMode=process` so a stop
kills the worker and leaves the provers running.

**Execution budgets.** Before evaluation each redeemer declares an equal share
of the ledger's per-transaction limit (16.5 M memory, 10 B steps) so the
provisional transaction always builds. After evaluation each redeemer declares
its measured units × 1.1 (× 1.04 for a verification step). The declared total
must stay within the project ceiling of 8.25 M memory and 5 B steps, about half
the ledger limit, so a change of protocol parameters cannot strand a draw. A
verification step must also stay within the worker's guard: 7.9 M memory,
4.8 B steps and 15,400 bytes; the step scheduler sizes each checkpoint to fit.

**Fee caps.** A participant transaction is refused above 2 ADA. The worker
refuses above 2.5 ADA for a settlement step and above 1.5 ADA for a
contribution. The worst case is a verification step at the guard limits,
about 1.94 ADA at mainnet parameters.
