# Optional Steel Draw pilot contributor

The existing `npm run poller` targets an isolated magic-42 devnet. Use the
separate process below only for a bounded Steel Draw **Preprod** deployment
with faucet test ADA. It never controls Lace, buys tickets, chooses winners,
or signs on behalf of a participant. Its absence does not stop verification.
The three-minute window and T=1024 permit a functional demonstration only.
An app contribution is neither mandatory nor a fairness guarantee.

From `off-chain` with the pinned dependencies installed, run

```sh
node --import tsx src/steel-draw/worker/seal-poller.mjs
```

With no configuration the command reports `unconfigured`. To scan, set
`STEEL_SEAL_MANIFEST` to the reviewed deployed JSON and
`STEEL_SEAL_MANIFEST_SHA256` to the independently checked public API v1 pin
used by the browser. `STEEL_SEAL_PROVIDER_FILE` is an absolute path to a
private dotenv file with `CARDANO_NETWORK=preprod` and either
`BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY`. The template is rejected.
Dry runs do not load a wallet or reserve a draw.

For submission provide `STEEL_SEAL_FEE_FILE` pointing to a disposable
dedicated fee wallet's mnemonic file with at least two pure test-ADA
UTxOs for fees and collateral. Use a different wallet from the verification
worker. Use absolute paths, owner-only 0600 files and a persistent owner-only
0700 directory at `STEEL_SEAL_STATE_DIR`. Keep all of these outside the repo
and browser host. Do not share the fee wallet between processes or delete the
directory during an active deployment. After verifying network identity,
the deployment and operator budget, run one instance with explicit opt-in.

```sh
node --import tsx src/steel-draw/worker/seal-poller.mjs --watch --submit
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
`npx vitest run src/steel-draw/worker/seal-poller.test.ts`. This exercises
the applied pilot contract in Scalus with a disposable signer and simulated
Blockfrost transport. It does not establish Preprod or Lace acceptance.
