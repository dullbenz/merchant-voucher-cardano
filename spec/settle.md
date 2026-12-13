# Steel Draw test-only settlement and payout

The original `lotbill_settle` script runs only on the local test network.
Section 12 describes the separate closed Preprod demonstration. Section 13
covers the local `lotbill_seal` variant with voluntary contributions.
None of these scripts changes the refund-only `lottery` contract or allows
one of its draws to settle.

Randomness is a class-group Wesolowski VDF. There is no oracle, no
committee and no operator. Its fairness is an argument under stated
assumptions (section 9), not a guarantee.

## 1. Pieces and owners

| Piece | Files (owner writes only these) |
|---|---|
| A. Certified group operations | `on-chain/lib/lotbill2/classgroup.ak`, `off-chain/vdf/hints.py` |
| B. Canonical D and ℓ | `on-chain/lib/lotbill2/canonical.ak`, `off-chain/vdf/canonical.py` |
| C+D. Contract | `on-chain/lib/lotbill2/types.ak`, `rules.ak`, `on-chain/validators/lotbill_settle.ak` |
| E. Tree arithmetic | `on-chain/lib/lotbill2/tree.ak` |
| F. Off-chain and timing | `off-chain/src/settle/*`, `off-chain/vdf/timing.py` |

Shared, fixed here: this file, `on-chain/lib/lotbill2/encoding2.ak` (names
and digests), and the stub signatures in each module. A piece may add
functions. It changes a published signature only through the integrator.

## 2. Constants

```
MAX_LEVEL      = 9          -- levels 0..9; 1023 nodes; heap index h in [1, 1023]
level(h)       = floor(log2 h); children 2h, 2h+1; parent h / 2
DISC_BITS      = 1024       -- discriminant size
ELL_BITS       = 264        -- challenge prime size (chiavdf)
MR_ROUNDS      = 32         -- Miller-Rabin rounds for D (soundness 4^-32 per candidate, bases from hash)
```

## 3. Tokens (one policy = the script hash; class by name length)

| Token | Name | Bytes |
|---|---|---|
| Pot (status) | `draw_id` | 24 |
| Verify state | `draw_id ‖ "V" ‖ be4(instance)` where instance = first 4 bytes of blake2b_256(start tx out-ref) | 29 |
| Node `h` | `draw_id ‖ be2(h)` | 26 |
| Receipt | `draw_id ‖ be2(h) ‖ be3(start) ‖ be3(qty)` | 32 |

`draw_id` is as in v1: the first 24 bytes of blake2b_256(seed_tx ‖ be4(seed_ix)).
The node and receipt fields are range-checked: start + qty ≤ 2^24 − 1 and
qty ≤ 10,000.

## 4. Datums

```
Terms2 { draw_id, creator: Address, ticket_price, close_time, seed,
         pot_deposit, node_deposit, split_reward, vdf_iterations (T) }

PotDatum2 { terms, status: Status, node_count: Option<Int>, closed: Int }
Status = Open
       | Settled { winner: Int, total: Int, root: ByteArray, y: ByteArray }
       | Claimed { winner_address: Address, total: Int }

NodeDatum { terms, node: Int, sold: Int, refunded: Int, acc: ByteArray,
            split: Bool, merged: Option<Merged> }
Merged { left: Int, right: Int, nodes: Int, digest: ByteArray }
    -- left/right: ticket counts of the child subtrees (0 when not split)
    -- nodes: number of nodes in this subtree; digest: subtree digest (section 6)

OrderDatum2 = v1 OrderDatum with terms: Terms2 (unchanged rules)

VerifyDatum { terms, root: ByteArray, total: Int, y: Form, proof: Form,
              disc: Int, ell: Int, phase: Phase }
Phase = DiscCheck { next_counter: Int, mr_done: Int }
      | EllCheck  { next_counter: Int }
      | Exp       { acc: Form, bit: Int }
      | Done
Form { a: Int, b: Int }            -- c = (b^2 - D) / 4a; always reduced
```

## 5. Value invariants (exact lovelace)

```
pool(l)   = (2^(10-l) - 2) * node_deposit + (2^(9-l) - 1) * split_reward   for l < 9;  pool(9) = 0
node      = node_deposit + (if split then 0 else pool(level)) + ticket_price * (sold - refunded)
pot       = pot_deposit + seed           while Open or Settled
pot       = pot_deposit                  once Claimed (seed paid to the winner)
```

Split of an unsplit node at level l: the node keeps its value minus pool(l)
and sets split = True. Each child gets node_deposit + pool(l + 1). The
submitter gets split_reward. These amounts sum exactly (checked in tree.ak).

**A node splits at most once.** A split spends the node. It accepts only an
input with split = False. It requires the recreated node (same token, same
h) to carry split = True, with every other field unchanged except what the
same fill adds (sold, acc). No action may produce a node with split = False
from an input with split = True. So once the recreated node confirms,
splitting it again fails on chain. Two splits racing on the same unsplit
node spend the same UTxO, so at most one confirms. The node token is unique
(minted once at its parent's split, or at CreateDraw for node 1), so
children 2h and 2h+1 can never be minted twice.

Tests (C+D): a split of a node whose input has split = True; a recreated
node with split = False; a recreated node whose h, token or terms change;
a second mint of an existing child token.

## 6. Actions

| Action | When | Spends | Effect |
|---|---|---|---|
| CreateDraw | before close | seed UTxO | mints pot and node 1; root holds node_deposit + pool(0); reads Settings as in v1 |
| PlaceOrder | any time | — | as v1 |
| Fill | latest < close | order, node h, plus the nodes it splits | receipt for (h, sold, qty); if node h is unsplit, level < 9 and qty ≥ 2, the fill must split h; up to ⌊qty/2⌋ splits in total, each on an unsplit node spent in the same transaction; acc as v1 with be2(h) |
| Cancel | any time | order | as v1 |
| Merge | earliest ≥ close | node h (merged = None) | if split, both children must be reference inputs with merged = Some; writes Merged; value unchanged |
| VerifyStart | earliest ≥ close; pot Open | — | reads node 1 (merged) as reference; mints a Verify token; datum with root, total, y, proof, disc, ell, phase DiscCheck{0,0} |
| VerifyStep | pot Open, before T_r | Verify UTxO | advances phase by one chunk (sections 7–8); unlimited parallel instances |
| Settle | earliest ≥ close, latest < T_r; pot Open | Verify (phase Done), pot | pot → Settled{winner = w, total, root, y}; burns the Verify token; node_count := root.merged.nodes |
| Claim | pot Settled | receipt (key input, signer), pot | receipt range contains w (path proof: section 6.1); burns the receipt; pot → Claimed{holder address}; seed → holder |
| Sweep | pot Claimed | pot, node(s) | each node: ticket_price × (sold − refunded) → winner_address; node_deposit + leftover pool → creator; node token burned; closed += k |
| Refund | earliest ≥ T_r; pot Open (as reference) | receipt, node | as v1 |
| CloseNode | earliest ≥ T_r; pot Open; sold = refunded | pot, node(s) | node_deposit + pool → creator; burned; closed += k |
| RecordCount | pot Open, node 1 merged | pot | node_count := root.merged.nodes (lets the refund path finish) |
| ReclaimPot | node_count = Some(closed) | pot | pot value → creator; burns the pot token |
| BurnLosing | pot Claimed (reference) | receipt | burns a losing receipt; its ADA stays with the holder |

T_r = close + refund_delay (script parameter; 7 days canonical, short and
labelled on the devnet test instance).

**Mutual exclusion.** Settle requires latest < T_r. Refund and CloseNode
require pot Open and earliest ≥ T_r. Once settled, a draw never refunds. A
draw still Open at T_r can never settle.

**Selective abort.** VerifyStart takes no lock and verifications run in
parallel. A stuck or bogus instance blocks nobody. Whoever settles cannot
choose: D, ℓ and y are unique for the transcript.

### 6.1 Ticket order and the winner path

Global order is pre-order: a node's own tickets, then its left subtree, then
its right subtree. The winner is w = int(blake2b_256("LOTBILL/v2/winner" ‖ root
‖ y_bytes)) mod total.

Claim gives the path root → h as reference inputs (merged nodes, at most
10). The script computes the offset of node h:
- going left from p adds p.sold;
- going right adds p.sold + p.merged.left.

It then checks offset + start ≤ w < offset + start + qty.

### 6.2 Subtree digest (merge)

```
child(c)  = c.merged.digest ‖ be4(c.sold + c.merged.left + c.merged.right)   if c exists
          = 32 zero bytes ‖ be4(0)                                         otherwise
digest(h) = blake2b_256("LOTBILL/v2/node" ‖ be2(h) ‖ acc_h ‖ be4(sold_h) ‖ child(2h) ‖ child(2h+1))
root      = blake2b_256("LOTBILL/v2/transcript" ‖ be4(network_magic) ‖ policy ‖ draw_id ‖ digest(1) ‖ be4(total))
acc0(h)   = blake2b_256("LOTBILL/v2/node0" ‖ be4(network_magic) ‖ policy ‖ draw_id ‖ be2(h))
```

## 7. Canonical D and ℓ (piece B)

- **D = −p**, where p is the first prime p ≡ 7 (mod 8) in the sequence
  `cand(i) = int(blake2b-expanded("LOTBILL/v2/disc" ‖ root ‖ be4(i)), DISC_BITS bits, top bit set, three low bits set to 111)`.
- **Earlier counters.** Each i < counter is shown composite with a witness:
  a small factor (checked by `mod`), or a Miller–Rabin witness base.
- **D itself.** MR_ROUNDS rounds with bases from blake2b("LOTBILL/v2/mr" ‖
  p ‖ be4(k)), spread over VerifySteps.
- **ℓ.** The first prime in `blake2b-expanded("LOTBILL/v2/ell" ‖ ser(x) ‖ ser(y) ‖ be4(j))` of ELL_BITS bits, with the same witness rule and the same MR rounds. ser(f) is a fixed-width signed encoding of (a, b).
- **x** is the fixed generator form for D: (a, b) = (2, 1), with c = (1 − D)/8. Every odd square is 1 mod 8, so the candidate sequence must enforce D ≡ 1 (mod 8).
- **Compatibility.** If chiavdf's own derivation can be matched byte for
  byte, piece B documents it and may adopt it, so that chiavdf proofs work
  unchanged. Otherwise our prover computes y with chiavdf and π with our
  own ℓ.

## 8. Certified exponentiation (piece A)

Check π^ℓ · x^r = y, where r = 2^T mod ℓ, by square-and-multiply over the
bits of ℓ and r together (ELL_BITS steps). Each VerifyStep processes a chunk
of bits. Each group operation is supplied with its result and a
**certificate**, so the script never runs an extended GCD. The script checks:

1. the result is a reduced form of discriminant D;
2. the certificate proves result = op(inputs), for example Bezout
   coefficients plus a reduction transform, verified with multiplications
   only.

Each step must keep its whole transaction under 3.0 B CPU, 4.95 M memory
and 16,384 bytes. Memory was the binding limit in the earlier spike (about
2.3 M per textbook operation).

## 9. Fairness assumptions (stated, not proven)

- The VDF is sequential (Wesolowski, J. Cryptology 2020).
- No attacker evaluates faster than the bound behind T (fastest known
  evaluator × 2).
- Cardano consensus has an honest majority (no rollback deep enough to grind
  for S/v).
- A short draw still requires an independent paying ticket nonce to be
  bound to the eligible state. Its first visibility (including off-chain
  order sharing or mempool observation) to the last possible change of
  that state, allowing for confirmation, must be shorter than the assumed
  evaluation delay. The opening timestamp alone cannot establish this.
- A pot funded entirely by the attacker's own tickets offers no net ticket
  revenue to that attacker. A third-party seed or subsidy creates a separate
  incentive even without an independent ticket.
- Long draws have no freshness argument in this demo.

## 10. Gates

- **A:** certified operations accept real chiavdf forms and reject tampered
  ones. Measured per operation: CPU, memory, bytes. Go if the full
  verification fits in at most 25 transactions.
- **B:** D and ℓ derivations match their known-answer vectors; a skipped
  counter or a wrong witness is rejected; MR cost measured.
- **E:** tree pool sums, split amounts, digest and path offsets match
  vectors; randomized pre-order checks.
- **C+D:** every action has passing and failing tests, in the style of v1.
- **F:** timing evidence: chiavdf at several T, a linear fit, one chain not
  sped up by threads; builders for every action.
- **Integration:** a devnet end-to-end run with a short draw and small T:
  create, fills with splits, merge, verify in steps, settle, claim, sweep,
  plus a refund-path draw.

**Gate status.** The formal 25-transaction verification gate (A) **failed**
and stays failed; it is reported separately from any local result. The
bounded replay below uses a separate local-demo ceiling of 50 transactions
(at most 40 VerifySteps), which is not a project gate.

## 11. Bounded devnet replay (TEST-ONLY, devnet only)

`on-chain/validators/lotbill_settle.ak` (logic in `lib/lotbill2/settle.ak`,
exponent step in `lib/lotbill2/signed.ak`) is a bounded implementation of this
design for local test ADA only. It is a separate script with its own hash; the
refund-only `lottery` validator is unchanged and never involved.

**Bounds.** Fixed terms (ticket 5 test ADA, seed 3, pot deposit 8, node
deposit 3, split reward 2); T = 1024; network magic 42 is part of every
accumulator and transcript root, so it cannot settle on another network; no
Settings read. Node 1 may split once (a two-ticket fill) into nodes 2 and 3,
which never split. Node reserves still follow the depth-9 pool of section 5
(4,091 test ADA in an unsplit root). Labelled test deadlines: 900 s for a
settle draw, 30 s for a refund draw; a sale lasts at most 180 s.

**Differences from sections 4–8**, all deliberate:

- *Verify identity.* The Verify token name is
  `blake2b_224("LOTBILL/v2/verify" ‖ policy ‖ draw_id ‖ anchor_tx_id ‖ be4(anchor_ix))`
  (28 bytes; roles are told apart by length: pot 24, node 26, verify 28,
  receipt 32). The anchor is a key-address input that Begin spends, so it
  existed before Begin's transaction, can be spent once, and the name never
  depends on the transaction that mints it. The datum keeps the full
  `anchor` and the `starter` (the anchor's address); every step, Settle and
  Discard recompute the name from the datum and require exactly the
  12 test-ADA deposit plus that one token. Two instances can share a name
  only through a blake2b-224 collision of distinct anchors; even then each
  state's datum and value are checked on their own, and the outcome is fixed
  by the transcript (D, ℓ and y are unique for it), not by the instance.
- *Checkpoint immutability.* A step may change only `phase`; address,
  value, terms, transcript, proof forms, anchor and starter are fixed.
- *Deposit return.* Settle pays the deposit of the instance it consumes to
  that instance's starter. **Discard** (permissionless) burns a Verify token
  and pays its exact deposit to its starter, either from the refund deadline
  on (whether or not the pot still exists) or earlier when the authentic pot
  of the same draw is no longer Open.
- *Winning position.* Settle records, next to the winner index, the node
  holding it and the position within that node's own tickets, computed from
  the merged root (pre-order: node 1, then 2, then 3). Claim checks the
  receipt against these and needs no node.
- *Sweep before Claim.* Sweep requires a Settled pot, burns exactly node
  tokens 1..count (count from the merged root, recorded at Settle), with
  distinct inputs whose sold counts sum to the total, pays only the node
  reserves to the creator and moves exactly `total × price` into the pot.
  Claim then pays seed + proceeds to the winning receipt's holder, once.
  Reclaim refuses a Settled pot: an unclaimed prize, and with it the pot
  deposit, stays in the pot; there is no expiry and no other recipient.

**Money, exactly.**

| Amount | Leaves by | To |
|---|---|---|
| Unfilled order | Cancel (owner signs) | order owner |
| Ticket price × qty | Refund (pot Open, from the deadline) | receipt holder |
| Ticket proceeds | Sweep into the pot, then Claim | winning receipt's holder |
| Seed | Claim (settled) or Reclaim (never settled) | winner, or creator |
| Node reserves | Sweep (settled) or Close (refunded) | creator |
| Pot deposit | Reclaim (after Claim, or never settled) | creator |
| Verify deposit | Settle or Discard | that instance's starter |
| Split reward | Fill that splits | the filler's transaction |

**Time.** VerifyStep, Begin and Settle require `latest < close + delay`;
Refund and Close require `earliest ≥ close + delay` and an Open pot. A draw
Open at its deadline can never settle; a settled draw can never refund.

**Command.** `just -f devnet/Justfile settle-replay` starts a throwaway Yaci
devnet, runs `off-chain/src/settle.e2e.test.ts` (E13–E20) and tears it down;
the same tests run in the devnet phase of
`CARDANO_INIT_REQUIRE_DEVNET=1 just test`. The client refuses non-local
endpoints and any chain that is not a Yaci testnet with magic 42. Each run
writes its evidence to `off-chain/build/settle-replay-*.json` (not committed).

**Observed on the devnet** (evidence class: Devnet-observed; full numbers,
transaction hashes and the 32 dry-evaluated rejections per draw in
`spec/vectors/settle-replay.json`). Three fresh draws, each a new devnet and
new random root; compiled script 15,454 bytes, policy `6c6fb5f1…`; signed
reference-script transaction 15,761 of 16,384 bytes (623 bytes, 3.8 %, of
room). Ticket 2 of 4 won each time (recomputed independently from root and
y); the winner received 23 test ADA (seed 3 + proceeds 20), the creator's
node reserves 4,089 test ADA returned by Sweep.

| Draw | Earlier D candidates (factor / MR) | VerifySteps | VerifyStart→Settle | through payout | merge→Reclaim | Fees: verification / through payout / merge→Reclaim (test ADA) |
|---|---|---|---|---|---|---|
| run3 (pre-commit replay) | 491 / 41 | 24 (11 D, 1 ℓ, 12 exp) | 26 | 28 | 34 | 25.26 / 28.70 / 33.12 |
| strict2 (fresh clone `d13b693`) | 69 / 9 | 18 (5, 1, 12) | 20 | 22 | 28 | 20.59 / 24.03 / 28.45 |
| strict3 (fresh clone `0ce779d`, strict gate exit 0) | 40 / 5 | 18 (5, 1, 12) | 20 | 22 | 28 | 20.39 / 23.82 / 28.24 |

"Through payout" adds Sweep and Claim; "merge→Reclaim" adds the three merges,
two losing-receipt burns and Reclaim. Outside these counts each draw also had
two competing Verify instances begun and discarded on purpose (4
transactions, 3.19 test ADA) and the refund draw (6 transactions). Peak per
transaction over all three draws: memory 4,687,584 (94.7 % of the
section 8 ceiling of 4.95 M; 99.3 % of the replay's own stricter guard of
4,720,000), CPU 2,816,063,668 (93.9 % of the 3.0 B ceiling), 15,761 bytes
(the reference transaction; 13,577 for the largest step). The exponent
steps carry the memory peak and a D step the CPU peak: the headroom is
small, and any added datum field or check must be re-measured. The D search length depends on the root: the count is not a
property of the protocol and varies draw to draw.

These are ledger fees on a local devnet, not benchmarks. They are not
comparable one-for-one with the packed prototype's 27.13 test ADA (which
covered VerifyStart through Sweep without references, merges, burns or
reclaim): its count and fee were for one root. The formal 25-transaction
gate is unchanged: failed (run3 needed 26 VerifyStart→Settle). The 50
local-demo ceiling held in all three.

**Opt-in factor witnesses (off-chain only).** With `LOTBILL_FACTOR_HELPER`
set to the absolute path of a reviewed local build of
`off-chain/vdf/factor_helper.cc` (Pollard p−1 and Montgomery ECM, GMP),
`prove_settle.py` replaces Miller–Rabin witnesses of earlier candidates
by proper divisors where the helper finds and the prover re-checks one.
Unset, the prover's output is byte-identical to before. D, ℓ, y, π, the
canonical candidate sequence, the 32 rounds of each selected prime and
every exponent chunk never change, nor does the validator: a divisor is
one of the two witness forms it already accepts. Any helper error,
timeout (45 s) or bad reply keeps the original hints. Build it outside
the repository, for example
`clang++ -std=c++17 -O3 -I$GMP/include factor_helper.cc -L$GMP/lib -lgmpxx -lgmp`;
no binary is committed and `just build`/`just test` never use it. Its
tests: `python3 -B off-chain/vdf/test_factor_helper.py`.

One accelerated devnet draw, `accel1` (root `8e4309ee…`, one run, not
selected; E13–E20 passed), switched 19 of 31 D witnesses and 3 of 3 ℓ
witnesses; the prover took 10.0 s (1.4 s without the helper).

| accel1 root | VerifySteps (D, ℓ, exp) | VerifyStart→Settle | through payout | merge→Reclaim |
|---|---|---|---|---|
| Ledger, accelerated (Devnet-observed) | 21 (8, 1, 12) | 23 | 25 | 31 |
| Offline model, default prover (Estimate) | 23 (10, 1, 12) | 25 | 27 | 33 |
| Offline model, accelerated (Estimate) | 21 (8, 1, 12) | 23 | 25 | 31 |

Ledger fees of accel1: verification 23.16, VerifyStart→Settle 24.86,
through payout 26.60, merge→Reclaim 31.02 test ADA. Peaks: memory
4,659,284 (94.1 % of 4.95 M), CPU 2,814,797,309 (93.8 % of 3.0 B), 15,761
bytes (reference transaction; 13,436 for the largest step). The offline
model is the compiled script evaluated by `aiken uplc eval` in synthetic
contexts with the replay's packing loop; it reproduced strict3's 18 ledger
steps exactly. The saving is two D transactions on this root (one
modelled on strict3, three on run3); it depends on the root and is no
bound. The formal 25-transaction gate is unaffected: it was set for the
default prover and stays failed.

**Not shown.** Production fairness, delay calibration or economics; trees
deeper than one split; Settings integration; any public network. All wallets
in a run belong to one local process. Primes are probable primes (32
hash-derived Miller–Rabin rounds), not certificates. T = 1024 is a
functional test only.


## Piece A measurement — no-go for this schedule

The pinned Aiken 1.1.24 evaluator accepted certified multiplication and
squaring on seed 1's Chia 1.2.4 proof and output forms at T=1024. Each
operation measured 30,654,132 CPU, 76,735 memory and 352 serialized Plutus
Data bytes (result plus certificate). Mutating the witness, replacing the
result with a different canonical form, or translating the result to a
noncanonical representative each failed. Multiplication by the inverse
also exercised a non-unit ideal scale.

The product witness checks ideal inclusion and equal index. Reduction
checks that the raw form evaluated at (u,v) gives the proposed leading
coefficient and that the two entries of the determinant-one second column
are integers. Inputs at an exponent boundary must be reduced. A chunk
consumes exactly the operations required for its public exponent bits.
The checkpoint authentication and transaction validator are still pending.

For the complete pinned Chia exponent, 17 chunks of at most 16 bits
matched the reference output. Their encoded lists totaled 166,568 bytes
(maximum 11,866). One chunk needed 5,093,463 memory, above the 4,950,000
per-step ceiling before the transaction validator.

A separate cost experiment fixed a 32-byte all-zero root and T=1024
before searching for primes. This is a budget input with no eligible
tickets. For reproducibility the candidate expansion in
`off-chain/vdf/budget_candidates.py` appends a one-byte block index to the
tag, input and four-byte candidate counter. Form coordinates use signed
65-byte big endian. The experiment expands the MR base to the full
candidate width. These are experimental encoding choices. No canonical
on-chain derivation or protocol compatibility is asserted.

| Measured component | Fixed root result |
|---|---|
| Exponent with 14 bits per chunk | 19 chunks, 26,457,496,637 CPU and 73,259,186 memory summed |
| Largest per-chunk usage | 1,606,711,150 CPU, 4,444,102 memory, 10,367 witness bytes |
| Serialized witness lists | 169,063 bytes summed, checked with Plutus serialiseData |
| Earlier D candidates | 760 with factors up to 65,535 and 78 with MR witnesses |
| Earlier challenge candidates | 73 with factors up to 65,535 and 6 with MR witnesses |
| D modular powers | 110 including 32 for the chosen candidate, 30,560,097,770 CPU |
| Challenge modular powers | 38 including 32 for the chosen candidate, 503,750,682 CPU |

**Projection for this schedule:** 19 exponent steps + at least 11 CPU
budgets for prime modular powers + VerifyStart + Settle = **32 transactions
before claim** (33 including Claim, plus Sweep to pay ticket proceeds).
This grants ideal packing of the two prime phases. Rehashing candidates,
factor checks, remaining MR arithmetic, authenticated inputs and outputs,
datum decoding, fees, transaction envelopes, root merge and payout can
only add work. Those costs have no measured full-transaction upper bound.
The prime-work figures are Aiken unit-test costs including a small
comparison in each test. They are estimates for transaction planning.

A bounded alternative raised trial division to 1,048,575. The counters
and outputs stayed fixed. The remaining MR witnesses fell to 67 for D and
3 for the challenge. At the measured modular-power costs the prime work
still exceeds nine 3-billion-CPU budgets, requiring ten. With the same
exponent schedule the projection is 31 transactions through settlement.
These experiments reject both tested schedules under the 25-transaction
gate. They do not establish a lower bound for a different verifier.
The counter search has no 25-transaction worst-case bound in the spec.

To reproduce the two benchmark modules, redirect
`python3 -B off-chain/vdf/checkpoint_tests.py --canonical --bits 14`
and `python3 -B off-chain/vdf/budget_candidates.py` to fresh
`on-chain/lib/lotbill2/checkpoint_bench.ak` and
`on-chain/lib/lotbill2/candidate_bench.ak` respectively. Run
`just -f on-chain/Justfile test` and read `on-chain/build/check.json`.
Omitting `--canonical` and using `--bits 16` reproduces the Chia
checkpoint benchmark. Generated benchmark source is intentionally omitted.

## Joint schedule benchmark

The fixed transcript projects to **28 transactions from VerifyStart through
Settle**. This misses the 25-transaction gate in section 10 by three.
The projection is acceptable for planning further work within a budget of
30 transactions. Payout remains blocked. Claim and Sweep follow settlement.

Each chunk verifies the product of x and π, then uses that product when
both exponent bits are set. The 35-operation cap includes this table
entry. Both T=1024 runs check the final form, every checkpoint and the
serialized witness lengths. Each run also tests a missing entry, a
substituted result and a changed witness.

| Input | Exponent steps | Peak CPU | Peak memory | Largest witness list |
|---|---:|---:|---:|---:|
| Chia 1.2.4 seed 1 | 14 | 1,742,869,707 | 4,806,728 | 11,901 bytes |
| 32 zero bytes | 14 | 1,729,754,063 | 4,786,953 | 11,745 bytes |

These are Aiken unit measurements. The smallest observed memory margin
is 143,272 units before validator overhead. Witness sizes exclude the
transaction envelope. Other roots can require more checkpoints.

For the zero root, trial division through 1,048,575 found factors for
771 earlier D candidates and 76 earlier ℓ candidates. The remaining 67
and 3 respectively each required a composite witness. The benchmark
includes 32 modular powers for each selected candidate. It measures
hash expansion and factor checks separately from modular powers.
Candidate equality checks bind the test inputs to the expected integers.
The on-chain Miller–Rabin logic, base derivation, authenticated datum
transitions and full transaction costs still need measurement.

The measured prime work totals 35,542,662,811 CPU. Ideal packing gives
12 prime checkpoints at 3 billion CPU each. VerifyStart, 12 prime
checkpoints, 14 exponent checkpoints and Settle sum to **28**.
Rounding the prime phases separately takes 12 for D and 1 for ℓ,
giving **29**. Both estimates exclude the earlier tree merge and
subsequent payout. Neither is a worst-case bound or a devnet observation.

From the repository root with Python 3, Node, just 1.59.0 and Aiken
1.1.24+bacbeb3 on PATH, run

```sh
python3 -B spec/benchmarks/joint.py
```

The runner generates Aiken modules in a temporary copy, runs the on-chain
test recipe and exits with an error if the results differ from
[`vectors/vdf-joint.json`](vectors/vdf-joint.json). It reuses cached
Aiken dependencies when present. The inputs use the pinned Chia
vector and the experimental candidate encoding described above.

**Exponent steps over the guard (devnet test replays only).** The prover packs the signed exponent greedily into chunks of at most 34
group operations; on every transcript recorded so far that packing reached
98.5–98.8 % of the 4.72 M memory guard. In one devnet run (strict run of
`cd52d72`) the chunk for bits 220..197 went over: measured offline with the
real `signed_step` it costs 4,843,210 memory in an Aiken test, which is
4.722–4.731 M on chain after the 112,484–121,362 offset observed on the two
chunks of that transcript that did confirm. The replay stopped with "no
feasible chunk". The validator accepts any chunk of at least one digit that
continues the checkpoint, so no validator change is needed.

The settle replay and the demo replay on devnet now keep the greedy packing
when it fits. A chunk whose evaluated budget exceeds the guard is halved by
digit count (`off-chain/src/exp-steps.mjs`, `prove_settle.py --split`); the
halves must start at its start, end at its end and carry exactly its digits
in order, and each is evaluated before it is submitted. A one-digit chunk
over the guard fails with its bit range, units and reason; evaluation errors
are not retried; the guard, the 40-step ceiling and the funding are
unchanged. Each split is recorded in the evidence as `expSplits`. The
halves of 220..197 measure 2,503,609 and 2,483,894 memory in the same Aiken
test (about 2.38–2.39 M on chain), so a split costs one more step. A split
run is not evidence for the 25-transaction gate, which stays failed. The
Preprod runner does not split: there an over-budget chunk still fails
closed, now with the same diagnostic.

## 12. Closed demo identity (TEST-ADA only: `lotbill_demo` + `demo_gate`)

A separate, parameterized copy of the settle validator for one closed
demonstration with designated test actors. It is not a public sale and makes no
claim of production fairness. Its scripts are new hashes; `lotbill_settle` and
`lottery` are unchanged.

### 12.1 Identities, pinned without a cycle

| Applied first: `demo_gate` (minting policy) | Applied second: `lotbill_demo` (policy = spend script) |
|---|---|
| `fixtures`: the list `[(seed out-ref, delay)]`, here two entries (refund, settle) | `Config.gate`: the hash of the applied gate |
| `creator`: the creator's key hash | `Config.magic`: network magic in every transcript hash |
| `buyers`: the designated buyer key hashes | `Config.sale`: longest sale window (ms) |
| Settings policy id and asset name | `Config.refund_delay`, `Config.settle_delay` |

The gate never names `lotbill_demo`, so there is no circular hash. The gate
reads the pot as output 0 of its own transaction and checks its terms; the
main script requires the exact mint `{pot, node 1, gate: draw_id}` and nothing
else under either policy. Gate checks, all in one transaction: the seed is a
listed fixture and is spent; the creator signs; exactly one gate token named
`draw_id(seed)`; the Settings reference input holds the Settings NFT strictly,
sits at `Script(settings_policy)`, decodes as typed `SettingsDatum`, is not
paused, and `price ≥ min_ticket_price`; `terms.draw_id = draw_id(seed)`,
`terms.creator` is the creator's key, `terms.buyers = buyers`,
`terms.delay = fixture.delay`. Each seed can be spent once, so each fixture can
be created at most once and no replay or other mint authorizes another draw.
One identity therefore supports exactly two draws, one per seed. Terms, buyer
set and deadlines are fixed in the pot and node datums at creation; Settings
changes afterwards cannot alter them.

### 12.2 Ticket provenance (Buy)

Buy replaces Order/Fill. Redeemer `Buy{node_ref, funding_ref, holder, qty}`:
`holder` is a key address whose key `k` is in `terms.buyers` and signs; the
only script input is the node; every other input sits at `VerificationKey(k)`;
`funding_ref ≠ node_ref` and is an input at `VerificationKey(k)`. The node's
accumulator binds `funding_ref`. Outsider money, a pre-existing script UTxO
or another buyer's UTxO cannot enter a counted ticket: any such input makes
the transaction fail. This is provenance by input address and signature, not
only by signer. Receipts go to `holder` exactly. Claim pays only a holder
whose key is in `buyers`; Refund pays the receipt's current holder, so a
genuine refund is never blocked by the buyer set.

### 12.3 Exits and stray funds

Refund, Close, Reclaim, Begin, Verify, Settle, Sweep, Claim and Discard read no
Settings reference: a Settings pause blocks creation only. Begin, Verify,
Settle, Sweep and Discard remain permissionless (keys outside the buyer set
run them in the replay). A UTxO sent to the script with an Order-shaped datum
whose owner signs is returned whole by Cancel; it can never hold a protocol
token. Funds sent without such a datum stay locked: a disclosed limitation.

### 12.4 Reserve: at most one split

`reserve(h, split) = 3 × node_deposit + split_reward` for an unsplit root,
`node_deposit` otherwise. With the replay terms: 11 tADA unsplit root, 3 tADA
per other node. Only the root may split (qty 2), into nodes 2 and 3.
Conservation at a split: `11 + 2p = 3 + 2p + 2 × 3 + 2`.

### 12.5 Timing values

| | Devnet (replay) | Preprod (proposed) |
|---|---|---|
| sale window ≤ | 180,000 ms | 1,200,000 ms |
| refund fixture delay | 30,000 ms | 1,200,000 ms |
| settle fixture delay | 900,000 ms | 7,200,000 ms |

### 12.6 Parameters are applied by Aiken

MeshJS 2.0.1 cannot decode these scripts (`expModInteger`, builtin 87). The
off-chain runner applies parameters with the pinned `aiken blueprint apply` to
a temporary copy of `blueprint/plutus.json`; it still reads nothing else from
the on-chain component.

### 12.7 Measured on devnet (one replay before the funding-ref check was added)

Yaci DevKit 0.12.0, cardano-node 11.0.1, devnet parameters (§12.5). 48
confirmed transactions, 37 dry-evaluated rejections, all eight E21–E28 passed.

| Quantity | Measured |
|---|---|
| Signed reference carrier, applied `lotbill_demo` | 16,017 B (367 B under 16,384) |
| Largest transaction otherwise | 13,499 B (a verification step) |
| Highest memory, one transaction | 4,674,559 (verification step; ceiling 4,950,000) |
| Highest CPU, one transaction | 2,819,916,902 (ceiling 3,000,000,000) |
| Gated creation (both scripts) | 662,145–716,061 memory, 4,794–4,836 B |
| Buy, Refund, Claim, Settle | each under 1,000,000 memory |
| Verification steps | 23 |
| Fees, all confirmed transactions | 45.07 tADA (creator 4.82, A 4.16, B 4.00, C 0.84, D 31.26) |

The funding-ref check (§12.2) adds 64 bytes to the unapplied script; its
replay figures are in the strict run that accompanies the commit.

A receipt moved to a key outside `buyers` can be refunded but not claimed
until it returns to a buyer's key: a disclosed limitation of the closed set.

### 12.8 Preprod mode and funding bound

`off-chain/src/demo-replay.mjs` runs one sequence in two explicit modes. The
devnet mode is the tested one (E21–E29). The Preprod mode differs only in:
- the provider (Blockfrost-compatible, key server-side only);
- identity checks (magic 1, system start 1654041600, block 5,500,000 =
  `6367665f…ebab8`, protocol 11, 16,384 B, 4,310 lovelace per byte);
- the key source (owner-only disposable files);
- the timings of §12.5;
- slower polling.

It refuses to start without an explicit go token, issued only after the C2
review. Both modes share the rest:
- one funder transfer to the actors;
- evaluation through the provider's HTTP API, cross-checked on devnet against
  the node's own Ogmios;
- the full transaction sequence.

| Actor | Role | tADA |
|---|---|---|
| platform | Settings launch, pause, unpause | 15 |
| creator | reference script (75), two seeds, one live fixture while the next is built | 135 |
| A | buyer: refund ticket, two settle tickets, a rival verify deposit (12), and as possible winner the dry-run early claim (about 23) | 55 |
| B | buyer: two settle tickets, a rival verify deposit (12), and as possible winner the dry-run early claim (about 23) | 55 |
| C | starter: verify deposit | 20 |
| D | cleaner: merges, verification steps, settle, sweep, discard | 45 |

Each actor receives two outputs, the smaller (5 tADA) for collateral. The
funder needs at least 330 tADA, the total plus 5. **One faucet-sized request
of 400 tADA** to one disposable address covers it with headroom. Fee, size and
minimum-ADA parameters were compared on 2026-12-13 and match on devnet and
Preprod: 44 / 155381, prices 0.0577 / 0.0000721, 4,310 per byte, 16,384 B,
15 per reference-script byte, collateral 150 %. Only the per-transaction
memory limit differs (Preprod 17.5 M, devnet 16.5 M); the project ceiling
of 4.95 M is below both. The
devnet run with these exact amounts is the test that they suffice; its
`balancesAfter` gives the measured irrecoverable spend.

The number of verification steps depends on the transcript (17 to 28 seen on
devnet; 19 on Preprod). On the devnet only, after the distribution, the
faucet also gives D the worst-case fees of a full-length verification:
40 steps, each at the guard's declared units, 15,400 bytes and a
16,384-byte reference script, which is 63 tADA at these parameters
(`verifierFeeHeadroom`, recorded as `devnetVerifierTopup`). A long but valid
transcript therefore cannot run D short in the test. The distribution itself,
and the Preprod funding, are unchanged.

Checked against the one long transcript observed (devnet, 28 steps, before
the top-up): D paid 31.90 tADA in 32 transactions, 28.91 of it for the
steps; the dearest step cost 1.384 tADA (13,480 B, 4,655,561 memory,
2,819,920,627 CPU). The run stopped at `begin-after-settle` with 13.10 tADA
available against 13.81 needed. With the top-up D would have had 76.10 tADA
there, and 40 steps at the dearest observed step cost 55.37 tADA, below the
63 tADA top-up. These are that run's measured fees applied to the new
funding; a long transcript has not been run end to end since, because the
transcript cannot be chosen.

Measured with exactly these amounts on devnet (E29, 2026-12-13): 48 confirmed
transactions and 37 dry-evaluated rejections, all from one 325 tADA transfer.

| | tADA |
|---|---|
| Spent for good (fees 41.52, Settings UTxO, distribution) | 44.58 |
| Still held by the creator, including the recoverable 75 reference UTxO | 125.17 |
| Net transfer between the buyers inside the draw (prize) | A −12.10, B +8.94 |
| Peak memory / CPU / size of one transaction | 4,673,425 / 2,817,700,703 / 16,081 B |

Three earlier runs at smaller amounts ran short, each at a step whose full
funding is needed by a dry-evaluated rejection, not only by the confirmed
path. The amounts above are the first to complete the whole sequence.

### 12.9 Read-only reviewer view

`just -f off-chain/Justfile review` serves a read-only page on
`http://127.0.0.1:8788` (or `LOTBILL_PORT`). It needs only a Preprod provider
key in `off-chain/.env.local`, kept in the server process. It ignores any
devnet endpoint in `../.env`.

| What | How it is shown |
|---|---|
| Network identity | Magic 1, system start, pinned block 5,500,000 and protocol limits, read from the provider. If any fails, nothing else is evaluated. |
| Deployment | Policy, script address (must derive from the policy), gate and Settings, from the committed demo record `off-chain/deployments/preprod-demo.json`. Until it exists, nothing is claimed. |
| Each step (creation, buys, refund, settle, claim) | **confirmed** only if the chain has the transaction, its scripts succeeded and every output the record names is present (address, lovelace, asset). Otherwise **pending** (not on chain), **mismatch** or **unknown** (no answer). Links go to a public Preprod explorer. |
| Without a key | Disconnected; nothing evaluated. |

The mode has no build, submit, wallet or draw route: every non-GET request
is refused (405; a POST that is not JSON is refused earlier, with 415). The page holds no wallet and contains no form.

Planned steps that have no transaction yet are listed per fixture as **not
yet on chain**, with no hash and no status; they are never shown as
confirmed. A record may carry a note. The committed record
(`off-chain/deployments/preprod-demo.json`) lists all 48 confirmed
transactions of the completed run (section 12.10), with none pending; it
supersedes the earlier partial record of the stopped run.

### 12.10 Stopped run, strict evaluation and resume

**What happened.** The first Preprod run (source `9eb1afc`, started
2026-12-13 02:03:33 UTC) confirmed six transactions, then stopped
fail-closed at its first dry-evaluated rejection (`buy-by-non-buyer`).
The provider's default evaluation answered `{"ScriptFailures":{}}`, which
names no validator and no error: it is not a decision. Nothing was submitted
after the stop.

| Step | Block | Time (UTC) | Transaction |
|---|---|---|---|
| distribute | 5522648 | 02:03:43 | `2e1a4613…01006bc` |
| settings-launch | 5522649 | 02:04:05 | `8b55f1a2…10b776fb` |
| fixture-seeds | 5522650 | 02:04:47 | `f9e009d4…9a424e39` |
| reference | 5522652 | 02:05:15 | `3a363166…a668f36d8d` |
| timeout-create | 5522653 | 02:06:21 | `1606aa85…a1a48b70` |
| timeout-buy-1-A | 5522655 | 02:06:45 | `4e079735…13e8c67e05` |

**Strict evaluation.** The runner now asks for Ogmios v6 answers
(`/utils/txs/evaluate/utxos?version=6`) and accepts only two shapes, both
captured from the Preprod provider on 2026-12-13:

| Answer | Meaning |
|---|---|
| A non-empty list of `{validator, budget}` (bare, or as a JSON-RPC `result`), every budget a positive integer | Accepted, with those budgets |
| JSON-RPC error 3010 whose `data` is non-empty and every entry is error 3012 | Rejected by a validator |
| Anything else: other codes (e.g. -32602, 3117), an empty or v5 `ScriptFailures`, empty or non-positive budgets, HTML, HTTP or transport failure | Not a decision: the run stops |

On the devnet only, Yaci's wrapped answer and its v5 success shape are also
read, and every evaluation is cross-checked against the node's own Ogmios.

**Resume.** `demo-preprod resume` continues one stopped run and nothing
else. Before any transaction it requires:

| Check | Required |
|---|---|
| Evidence | Its confirmed steps are exactly the six above, in order; it is not complete |
| Actors | The same keys give the same seven addresses |
| Settings | Rebuilt from the launch transaction's own inputs; policy, name and address equal the record; the UTxO exists and new draws are not paused |
| Seeds | The refund seed is spent, by the refund fixture's creation; the settle seed is unspent at the creator with exactly 5 tADA |
| Scripts | Re-applied parameters give the recorded policy, gate, script and gate sizes, creator and buyer keys |
| Reference script | The recorded UTxO is unspent and holds this script |
| Refund fixture | Pot and node each unique, unspent and at the recorded out-refs; the pot datum and value equal the ones this code builds from the datum's own close time; the node datum is reproduced by exactly one of A's inputs to the buy (its funding reference); A's receipt is unspent where the buy put it |

No new distribution, Settings, seed, reference or fixture is created. A
second resume of the same evidence is refused (the reconstructed state no
longer matches), and `run` and `resume` hold a lock file that stays in place
after a failure, so no second run starts on uncertainty.

**Time-barred diagnostics.** The refund fixture's sale closed at 02:15:15
UTC. Its two buyer-gate rejections (`buy-by-non-buyer`,
`buy-with-outsider-input`) can no longer be evaluated against that fixture:
a rejection after close would prove only that the sale is closed. They are
recorded as **not run on Preprod for the refund fixture**, and evaluated
instead against the settle fixture during its open sale (rows marked
`on: settle`). Their validator evidence is the Aiken tests
`demo_buy_*` and the devnet replay (E23–E24). `early-refund` is likewise
not run once the refund window has opened; `short-refund` still runs. A
historical buy is never rebuilt or resubmitted as though still valid.

**Read-only preflight** (`demo-preprod-preflight`) reconstructs the state as
above, then builds and evaluates, without signing or submitting: the
negative control that applies at that moment (`early-refund` before the
window opens, `short-refund` after), A's refund once the window is open, and
the settle fixture's creation with fresh time bounds.

**Devnet evidence (E30–E36).** One devnet run stops right after A's buy,
waits until that fixture's sale has closed, runs the preflight, refuses
three tampered evidence files (policy, actor, swapped seeds), resumes to the
winner's claim, and then refuses a duplicate resume with no transaction.

**Outcome of the resume** (2026-12-13, single runner from `f2342124`,
started 03:15:55 UTC after an immediate read-only preflight in the same
clone). Every check above passed; 42 new transactions confirmed, 48 in all,
every script succeeding. 36 invalid transitions were rejected by validator
evaluation; the three time-barred checks are recorded as not run for the
refund fixture. Results read back from the chain:

| Exit | Amount |
|---|---|
| A's timeout refund (refund fixture) | 5 tADA to A |
| Node close, pot reclaim (refund fixture) | 11 + 11 tADA to the creator |
| Settlement (settle fixture, 04:12:36, before 05:55:10) | 12 tADA starter repayment to C |
| Winner's claim (zero-based index 3, the fourth ticket, held by B) | 23 tADA to B: 3 seed + 20 proceeds |
| Sweep and final reclaim | 9 + 8 tADA to the creator |

Highest figures among the new transactions: 4,648,375 memory units,
2,812,839,891 steps, 13,648 bytes; fees 38.65 tADA. The funder was not
touched (9,674.80 tADA before and after).

## 13. Voluntary contributions on the local devnet

The separate `lotbill_seal` policy extends the bounded magic-42 replay in §11.
It cannot change an existing V2 draw, the escrow or a closed Preprod fixture.
Use only isolated test ADA. The 30-second window and 1,024 iterations test
functionality. They establish no timing or fairness guarantee.

For close C, Fill still ends before C. Anyone can spend the unmerged root
node (h = 1) with spend tag 4 and one 32-byte nonce. Its validity interval
must be contained in [C, C + 30,000 ms). No other input at the policy, mint
or burn is allowed. Check the node token and address as for Merge. Output
zero must preserve the address, value and entire inline datum except

    acc' = blake2b_256(utf8("LOTBILL/v4/contribution") || acc || nonce)

The initial accumulator already binds network, policy, draw and node.
Consumption of the unique root serializes contributions. No app signature,
count, reward or fee to an operator is required. Anyone may contribute
repeatedly. The contributor pays the transaction fee. Competition for the
root and withholding or selecting nonces remain possible.

All merges now start at or after C + 30,000 ms, even with no contributions.
The existing node digest commits to the resulting accumulator. Begin checks
the merged root and derives the canonical transcript that the proof verifies.
There is no late update path. Other mint and spend rules including the
original timeout, refund, settle, claim and reserve payments are unchanged.
For the short refund fixture the seal deadline coincides with timeout.
