# Optional SealDraw pilot contributor

The existing `npm run poller` targets an isolated magic-42 devnet. Use the
separate process below only for a bounded SealDraw **Preprod** deployment
with faucet test ADA. It never controls Lace, buys tickets, chooses winners,
or signs on behalf of a participant. Its absence does not stop verification.
The three-minute window and T=1024 permit a functional demonstration only.
An app contribution is neither mandatory nor a fairness guarantee.

From `off-chain` with the pinned dependencies installed, run

```sh
node --import tsx src/seal-draw/worker/seal-poller.mjs
```

With no configuration the command reports `unconfigured`. To scan, set
`SEALDRAW_SEAL_MANIFEST` to the reviewed deployed JSON and
`SEALDRAW_SEAL_MANIFEST_SHA256` to the independently checked public API v1 pin
used by the browser. Use a private configuration copy of the confirmed
manifest with the operator capability `["contribute"]` if the deployment
record omits capabilities. Verify the applied factory and draw addresses,
script hashes and v1 digest before using the copy. Never modify the original
record or override an explicit restriction. A draft or template is refused.

For a keyless watch from an isolated server, use

```sh
node --import tsx src/seal-draw/worker/seal-poller.mjs --observe --watch
```

This mode reads from public Preprod Koios and verifies the pinned live
carrier. It never reads a fee file or provider secret. It cannot submit.
Omit `--watch` for one observation. `dry-run` lists the eligible draw IDs.
The signed process needs its own configuration. Keep it separate.

For the Blockfrost transport, `SEALDRAW_SEAL_PROVIDER_FILE` is an absolute path to a
private dotenv file with `CARDANO_NETWORK=preprod` and either
`BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY`. The exact first-address 404 is treated as empty only if the
original factory still has every admission. Other scan failures block.
Dry runs do not load a wallet or reserve a draw.

For submission provide `SEALDRAW_SEAL_FEE_FILE` pointing to a disposable
dedicated fee wallet's mnemonic file with at least two pure test-ADA
UTxOs for fees and collateral. Use a different wallet from the verification
worker. Use absolute paths, owner-only 0600 files and a persistent owner-only
0700 directory at `SEALDRAW_SEAL_STATE_DIR`. Keep all of these outside the repo
and browser host. Do not share the fee wallet between processes or delete the
directory during an active deployment. After verifying network identity,
the deployment and operator budget, run one instance with explicit opt-in.

```sh
node --import tsx src/seal-draw/worker/seal-poller.mjs --watch --submit
```

The loop waits 30 seconds between scans and selects the earliest closing
eligible draw. It attempts at most one transaction per scan. A draw needs
an authenticated open pot and matching live node. Both tip and wall clock
must be inside the seal window with at least 60 seconds left. The process
checks the exact rebuilt transaction with the provider before signing,
limits fees to 1.5 tADA and collateral at risk to 2.25 tADA, then rechecks
identity and live state. A participant can still consume the same input
before inclusion. A fsynced reservation stores the original transaction hash
before the sole send. `reserved`, `uncertain` and `submitted` do not establish
inclusion. Reconcile the hash against canonical history. Do not clear it or
sign an alternative body on an uncertain outcome.

Run `just -f on-chain/Justfile build` from the root and then, from `off-chain`,
`npx vitest run src/seal-draw/worker/seal-poller.test.ts`. This exercises
the applied pilot contract in Scalus with a disposable signer and simulated
Blockfrost transport. It does not establish Preprod or Lace acceptance.
