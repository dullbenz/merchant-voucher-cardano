# SealDraw

SealDraw is an oracle-free prize draw on Cardano. It runs on test ADA only.
The registered repository is [merchant-voucher-cardano](https://github.com/dullbenz/merchant-voucher-cardano), built with [cardano-init](https://github.com/input-output-hk/cardano-init).

[Open SealDraw](https://sealdraw.vercel.app/) · [Connect Lace on Preprod](https://sealdraw.vercel.app/#/wallet). Select **Network → Testnet → Preprod** in Lace. When the pilot is open, choose **Create draw** or open a draw and choose **Review order**. Check the amounts and expiry before signing each transaction in Lace. A confirmed order becomes a ticket once it fills. Track your receipt in **My tickets**. Use only test ADA.

[Review the historical Preprod payout and refund](https://seal-draw-preprod-review.vercel.app/) · No wallet required. The reviewer checks 48 distinct transactions from the closed `lotbill_demo` run, covering setup, a 5 tADA refund and a 23 tADA payout. See the [historical addresses and transaction hashes](#closed-preprod-demonstration-test-ada-only).

## SealDraw pilot on Preprod

The [SealDraw pilot](spec/seal-draw-pilot.md) was deployed on Cardano Preprod on 13 December 2026. It uses `SEALDRAW/v1/` and separate `seal_draw` and `seal_draw_factory` validators. The [deployment checks](docs/seal-draw-preprod-gate.md) confirmed Settings, the factory and the reference script. The first end-to-end purchase and payout with Lace on this deployment are still pending.

| Pilot contract | Verified Preprod identifier |
| --- | --- |
| Draw address | `addr_test1wpu3celhesqmjm85feekjkacfw49z85ycgau8w3yksl9daqxqpmw7` |
| Draw policy and script hash | `791c67f7cc01b96cf44e73695bb84baa511e84c23bc3ba24b43e56f4` |
| Factory address | `addr_test1wrpl92m65vk6w52f5v4c4t42kthqnwkdhkhndr49jkgd98q3cth82` |
| Factory script hash | `c3f2ab7aa32da75149a32b8aaeaab2ee09bacdbdaf368ea59590d29c` |
| Settings policy | `965ba716746cb24b3a9ed94b4cd7b06f65b0747e4d4c6bb14c363f56` |
| Settings address | `addr_test1wzt9hfckw3ktyje6nmv5knxhkphktvr50ex5c6a3fsmr74skz883n` |
| [Reference script output](https://preprod.cardanoscan.io/transaction/5251ec5e03c692f8dfdc848ba6889e0ac23c909bc1a7d4e81e05c8a882c342ff) | `5251ec5e03c692f8dfdc848ba6889e0ac23c909bc1a7d4e81e05c8a882c342ff#0` |

## Timing and earlier implementations

[How we measured the delay](docs/vdf-timing.md) · An Apple Silicon Mac sustained **200,541 squarings per second** over 120 million squarings in 9 min 58.38 s. The proof verified. At twice the modeled specialized hardware rate, rounded up to 2.6 million per second, 1.6 billion squarings would take about **10 min 15 s**. This future design assumes a fresh independent contribution first becomes detectable at or after seal opening and reaches the frozen input. The historical draw used 1,024 squarings.

- **Refund-only ticket escrow** (`lottery`, [`spec/lottery.md`](spec/lottery.md)): anyone opens a draw with fixed terms; buyers place bulk orders that fillers turn into ticket receipts; every ticket can be refunded after the refund delay. It never selects or pays a winner. New draws are gated by a [contracts-library](https://github.com/input-output-hk/contracts-library) Settings instance.
- **Test-only settlement** (`lotbill_settle`, and its closed copy `lotbill_demo` with the creation gate `demo_gate`; [`spec/settle.md`](spec/settle.md)): a draw is settled on chain by verifying a class-group VDF over its ticket transcript, then the winner claims the prize. It runs on test ADA only. Its formal 25-transaction verification gate failed, and no production fairness or timing claim is made.
- **Voluntary contributions on a local devnet** (`lotbill_seal`). Participants and a polling service can add randomness after sales close. The validator freezes the updated input before verification. This policy is separate from the historical Preprod demo and the refund-only page. See [the poller guide](off-chain/SEAL-POLLER.md) or run `just -f devnet/Justfile seal-replay` after building.

## Team

- LotBill Fuashi (solo)

## Architecture

```
merchant-voucher-cardano/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken
├── off-chain/                  # MeshJS (TypeScript)
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

The strict gate is `CARDANO_INIT_REQUIRE_DEVNET=1 just test`. Each off-chain pass builds the reviewer assets, runs the hosted reviewer tests with Node, then runs the application tests with Vitest. A failure in either runner stops the gate.

[SealDraw public sites](.github/workflows/seal-preview.yml) tests both sites on pushes to `main`. Each production release runs separately through GitHub Actions against the reviewed commit. See the [site release checks](lace-hosting/README.md#github-actions-releases).

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to Demeter's Blockfrost-compatible API (needs `DEMETER_API_KEY`). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the smart contract logic written in Aiken.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory contains the transaction building and submission logic written in TypeScript.

```bash
just build-off-chain
just test-off-chain
```

## SealDraw refund-only page on a devnet

A small server in `off-chain/` serves a page and a JSON API on `http://127.0.0.1:8787`, on this machine only. It reads the chain and builds every transaction; a browser wallet only signs.

```bash
just -f devnet/Justfile dev               # terminal 1: a throwaway devnet; writes INDEXER_URL into .env
just -f off-chain/Justfile frontend       # terminal 2: then open http://127.0.0.1:8787
```

On a devnet the server deploys Settings and two instances of the same validator: the canonical one, whose refunds open seven days after close, and a **test instance** whose refunds open 120 seconds after close, labeled as such everywhere. It offers wallets it generates and funds from the devnet faucet: they hold test ADA, stay in the server process and are gone when it stops. Nobody's recovery phrase is asked for.

Before a draw is created or an order placed, the page shows the refund-only notice and the server builds the transaction only when the request carries its acknowledgement. Without a devnet, `frontend` only checks Preprod identity when `CARDANO_NETWORK=preprod` and a Preprod `DEMETER_API_KEY` is available to the server. With the default Preview setting, that check stays off.

## Closed Preprod demonstration (TEST-ADA only)

A closed, test-only run of the demo validator (`lotbill_demo`, spec/settle.md section 12) on Preprod with designated disposable actors and exactly two fixtures. The creation gate admits only those two fixtures, so nobody else can open a draw under this policy. It uses test ADA only and makes no production fairness claim.

| Historical `lotbill_demo` deployment | Preprod identifier |
|---|---|
| Policy / script hash (`lotbill_demo`) | `bda6e5dc74f0346b2a07156cb4278ca35e5936b646cb4a6c5be4f123` |
| Script address | `addr_test1wz76dewuwncrg6e2qu2kedp83j34ukfkkervkjnvt0j0zgcr9rxkg` |
| Creation gate policy (`demo_gate`) | `0c0829255a1759b9c8b50b6550964528c14f9070ac71a48d45b815d3` |
| ContractsLibrary Settings policy | `ff06eabbccff65947f8184bbfbfab99083a6bf8923135b371e781727` |
| Settings address | `addr_test1wrlsd64menlkt9rlsxzth7l6hxgg8f4l3y33xkehreupwfcfd8yqk` |

All 48 transactions are confirmed with their scripts succeeding (blocks 5522648 to 5523263, 2026-12-13 UTC). The main ones:

| Step | Block | Time (UTC) | Transaction |
|---|---|---|---|
| Refund fixture created | 5522653 | 02:06:21 | [`1606aa8514f8…`](https://preprod.cardanoscan.io/transaction/1606aa8514f80900d6ff3c3095d546cb2db2b453d5a001028bc37f43a1a48b70) |
| A buys one ticket | 5522655 | 02:06:45 | [`4e0797356cc8…`](https://preprod.cardanoscan.io/transaction/4e0797356cc85ef4c4fde1ab019e75f8788b3f00fce2120a2ac33713e8c67e05) |
| A refunded exactly 5 tADA after the deadline | 5522874 | 03:26:56 | [`4fc483658300…`](https://preprod.cardanoscan.io/transaction/4fc48365830082fd9e7685c93e20335c0bdc8cd043bf8e232081646b8c3f69a3) |
| Node reserve (11 tADA) back to the creator | 5522876 | 03:28:26 | [`fd8cc8e3ad41…`](https://preprod.cardanoscan.io/transaction/fd8cc8e3ad41534c49126b653c554330a1a62b030d63ff8924906eabd475d860) |
| Pot reserve (11 tADA) back to the creator | 5522877 | 03:28:45 | [`eda9977651d6…`](https://preprod.cardanoscan.io/transaction/eda9977651d675e62ad5c64361cf84156f7764d71223a0835aa45156370d4d2d) |
| Settle fixture created | 5522912 | 03:40:34 | [`342bf8419d82…`](https://preprod.cardanoscan.io/transaction/342bf8419d823edea8a8865d635edaf6e5289daa1d631b81be91a877b641138e) |
| Settled before its deadline; starter repaid 12 tADA | 5522993 | 04:12:36 | [`f4775e67e0e1…`](https://preprod.cardanoscan.io/transaction/f4775e67e0e1121ba51dd8d7f63998740200ec4cd12f45a7cf6971f36c16c0a0) |
| Proceeds swept into the prize | 5523258 | 05:55:56 | [`e2f619f83cac…`](https://preprod.cardanoscan.io/transaction/e2f619f83cac7ef1604fb2a1b92c1f507908d111e9eba9559e6c96271f648a51) |
| Winner B paid exactly 23 tADA (3 seed + 20 proceeds) | 5523259 | 05:57:14 | [`f6b3d48fd644…`](https://preprod.cardanoscan.io/transaction/f6b3d48fd64420f2c1687114570a5330a6c1d3651b20dd598d0e5d10ce10d7ac) |
| Pot reserve (8 tADA) back to the creator | 5523262 | 05:58:12 | [`217137bee5bd…`](https://preprod.cardanoscan.io/transaction/217137bee5bd3cb85685a0f41f2fa1a193551791ad9639ded544a0fe4df2c3cf) |

The [historical record](off-chain/deployments/preprod-demo.json) lists all 48 transactions, including each verification step. Separately, 36 invalid transitions were evaluated and rejected before submission. The [evidence log](docs/evidence.md) details those checks and three that missed the refund fixture’s time window.

After six transactions at `9eb1afc`, the run stopped when the provider returned an ambiguous evaluation. It resumed at `f2342124` on the same deployment with byte-identical scripts (spec/settle.md section 12.10). The settlement fixture’s open sale allowed two of the missed checks, `buy-by-non-buyer` and `buy-with-outsider-input`. Both were rejected. Only `early-refund` lacks historical Preprod evidence.

To review the 48 historical transactions locally, put your Preprod `DEMETER_API_KEY` in the ignored `off-chain/.env.local` file. The key stays on the server. Run this command from the repository root.

```bash
just -f off-chain/Justfile review         # then open http://127.0.0.1:8788
```

The command sets `LOTBILL_REVIEW=preprod` and loads `preprod-demo.json` even when a devnet is running. It checks Preprod identity, then each recorded transaction and its expected outputs. It has no wallet or transaction submission route.

## contracts-library (beta)

The legacy refund-only [`lottery` validator](spec/lottery.md) reads a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) only when a draw is created. Settings defines the creation bounds. Setting `pause_new_draws` to `true` blocks new draws. Existing draws, orders, receipts and refunds are unaffected. The Settings validator ships precompiled in `@contracts-library/meshjs` and is absent from `blueprint/plutus.json`. The off-chain component provides these commands.

```bash
just -f off-chain/Justfile settings-init          # launch Settings (unpaused); saves settings.json
just -f off-chain/Justfile pause                  # pause new draws
just -f off-chain/Justfile unpause
```

**The legacy `lottery` deployment only refunds tickets.** It never selects or pays a winner. Refunds open seven days after close on the canonical instance. The historical `lotbill_demo` settlement and the new SealDraw pilot use separate validators.

The library is pre-release and not audited: its behavior and script hashes may change between v0.x versions.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit. `just test-integration` spins it up, runs an integration smoke test, and tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The root [`.env`](.env) defaults to `CARDANO_NETWORK=preview` for the scaffold’s general off-chain CLI and provider settings. Leave it unchanged for the historical reviewer and the hosted app. Both target **Preprod**. In Lace, choose **Network → Testnet → Preprod**. The [local contribution service](off-chain/SEAL-POLLER.md) uses only Yaci magic 42.
