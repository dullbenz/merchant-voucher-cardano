# Steel Draw contributions on the local devnet

This service watches only the `lotbill_seal` policy on isolated Yaci magic 42.
It cannot update the existing escrow, V2 replay or closed Preprod demo. Keep
all Yaci ports private. Use disposable local test ADA only.

## Reproduce a draw

Run `just build`, then `just -f devnet/Justfile seal-replay` at the repository
root. This starts its own Yaci instance and needs the default ports free.
It tests the commands below, continuous discovery, a participant contribution,
a full refund, a proof over the updated root, settlement and the winner's
claim. The replay computes a second full proof for the transcript just
before the app update. It asks the node to evaluate Begin with that earlier
root and proof against the frozen node, without submitting the invalid
transaction. The rejection checks transcript binding. It does not measure
a delay or establish unpredictability.

The `sealSlots` evidence records each contribution's transaction hash, close
slot, validity interval, inclusion slot and observed lag. The lower bound
equals close on the aligned fixture. Actual inclusion depends on the node.

Evidence goes to `off-chain/build/seal-replay-*.json`. The test waits past
the 900-second deadline. The strict root `just test` includes this replay.

## Prepare one service for an existing disposable Yaci instance

Use Node 22.17 or later, the repository's pinned Aiken toolchain and the
same protocol-11 Yaci setup as the devnet tests. Build the blueprint in
the repository root. Keep the generated `blueprint/plutus.json` next to
`off-chain/` at runtime. The poller verifies both V4 handlers against the
pinned policy hash. No prover, browser wallet or provider secret is needed.

```sh
just -f on-chain/Justfile build
cd off-chain
npm ci
export LOTBILL_SEAL_NETWORK=yaci-42
export INDEXER_URL=http://localhost:8080/api/v1/
export OGMIOS_URL=ws://localhost:1337
npm run poller -- --once
```

The last command is a read-only scan. Only loopback endpoints are accepted.
A missing network setting leaves dry-run mode inactive. The service checks
the genesis, network magic, tip freshness and protocol parameters before
wallet use. It reads the process environment directly.

For a new chain, use an empty **persistent**, owner-only directory outside
the repository. Run the following once as the service account. Only the
bootstrap needs access to the local faucet.

```sh
umask 077
export LOTBILL_SEAL_STATE_DIR="$HOME/.local/state/seal-poller/yaci42"
export LOTBILL_SEAL_KEY_FILE="$LOTBILL_SEAL_STATE_DIR/words"
mkdir -p -m 700 "$LOTBILL_SEAL_STATE_DIR"
YACI_ADMIN_URL=http://localhost:10000 npm run poller:bootstrap -- --init
```

Wait for `ready`. The bootstrap creates a dedicated 0600 test key, funds
two fee and collateral UTxOs (10 and 40 test ADA) and publishes a V4
reference script from a separate disposable account. It prints only public
status. It refuses to overwrite prior state. If interrupted, inspect the
local chain and reference before taking further action. The journal pins this chain's genesis and reference. Never use a personal
wallet or move a fee key between chains.

## Start or restart

Use the same account, network variables, key path and persistent state
directory. Read the public reference only after successful bootstrap.
Do not pass the mnemonic as an argument, environment variable or log field.

```sh
export LOTBILL_SEAL_REFERENCE="$(cat "$LOTBILL_SEAL_STATE_DIR/reference")"
npm run poller -- --submit
```

Omit `--submit` for continuous dry-run. Add `--once` for a single pass.
The service scans every two seconds after each pass. It creates no draws.
It looks for an open pot and matching, unmerged root with genuine tokens
and unchanged reserves during the 30 seconds after sales close. Anyone can
make the same contribution. There is no app key in the validator, no
required count and no contributor reward. The fee wallet pays at most
1,500,000 lovelace per transaction. The app leaves a short inclusion margin
before cutoff and will skip a late attempt.

One persistent journal serves one logical app. Before sending, the service
exclusively records the transaction hash by genesis, policy and draw. A
restart or concurrent process using this directory cannot sign and send a
second contribution for that draw. `submitted` means node acknowledgement.
A later eligible scan can report `confirmed` from the indexer. On uncertainty
the service retains the reservation, even if a competing contribution spent
the same root first. Check the hash on the local node. Do not clear the
journal to force retries. A missed contribution never blocks settlement or
refunds. Separate journals act as independent contributors.

The canonical input includes every accepted update in ledger order. Choosing
or withholding a nonce remains possible. The demo's delay and timing do not
establish production fairness. See [the seal rules](../spec/settle.md#13-voluntary-contributions-on-the-local-devnet).
