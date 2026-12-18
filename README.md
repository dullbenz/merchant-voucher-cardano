# SealDraw

SealDraw is an oracle-free prize draw on Cardano. Anyone opens a draw and chooses the ticket price, how long sales run and, optionally, a ticket cap. Buyers place orders that anyone can fill. When sales close, a ten-minute seal window lets ticket holders add their own randomness. Then a verifiable delay function (VDF) over the sealed ticket transcript picks the winner. The VDF proof is verified on chain, so neither the creator nor the operator can choose the result. If no valid proof arrives in time, every ticket can be refunded in full.

The registered repository is [merchant-voucher-cardano](https://github.com/dullbenz/merchant-voucher-cardano), built with [cardano-init](https://github.com/input-output-hk/cardano-init).

- **Protocol (V3):** [`spec/sealdraw-v3.md`](spec/sealdraw-v3.md), the statement of intent the validators and transactions are reviewed against.
- **Browser API:** [`spec/seal-draw-api-v1.md`](spec/seal-draw-api-v1.md).
- **Randomness research and timing:** [`spec/randomness.md`](spec/randomness.md) and [`docs/vdf-timing.md`](docs/vdf-timing.md).

> **Status.** V3 is being prepared for a security audit and then mainnet. The same code runs on Preprod (staging) and mainnet; the network is a deployment setting. V3 is deployed on Preprod: release `sealdraw-preprod-c3caac53c07b7e9a`, pin `d569b67216af4a75fbe11fd3bef8175a257e010d44a584a7991358f31715d5d3` ([deployment record](off-chain/deployments/sealdraw-preprod.json)). It is not deployed on mainnet. The earlier pilot, V2 and hackathon demonstration remain in the git history, and the frozen hackathon reviewer site stays at [seal-draw-preprod-review.vercel.app](https://seal-draw-preprod-review.vercel.app/).

## How a draw works

| Step | Who | When | What happens |
|---|---|---|---|
| Create | creator | any time | Sets the price (7 to 100,000 ADA), the sale length (10 minutes to 30 days) and an optional cap. Locks 14 ADA: an 8 ADA pot deposit, a 3 ADA prize seed and a 3 ADA ticket-book deposit. |
| Order and fill | buyer, then anyone | until close | The buyer locks the price plus a 3 ADA receipt deposit. Anyone fills the order, which issues a ticket receipt to the buyer. |
| Split (draws with no cap) | whoever fills | until close | A fill may split a shard of the ticket book into two, so later fills can run in parallel. The splitting ticket pays two 3 ADA shard deposits and a 1 ADA reward to the filler: 7 ADA of its price, which is why a ticket costs at least 7 ADA. Up to 1,023 shards. |
| Seal | ticket holders and the operator | 10 minutes after close (sales longer than 10 minutes, which is every sale at the current minimum) | Anyone may add a 32-byte contribution to the transcript. Then the shards are merged bottom-up and the transcript is frozen. |
| Verify and settle | anyone (the operator's worker in practice) | within 7 days of seal end | The chiavdf proof (min(sale, 10 min) × 2.6 million squarings, at most 1.56 billion) is checked on chain in steps; the winner is picked from the proof output. |
| Claim | winning holder | after settlement | The winner claims with the receipt and is paid the seed. The operator then sweeps every shard's ticket sales and split deposits to the winner. The prize is the seed plus all ticket sales, less 1 ADA per split. |
| Refund | every holder | if not settled 7 days after seal end | Each ticket refunds its price; a ticket that split a shard refunds its price less 7 ADA, and its buyer gets the two 3 ADA shard deposits back when those shards close. The creator then gets the deposits and seed back. |

The operator's worker submits one transaction at a time, so today shards let independent fillers work in parallel but do not yet speed up the operator's own fills.

## Repository layout

```
merchant-voucher-cardano/
├── on-chain/      # Aiken: seal_draw, seal_draw_factory, seal_draw_verifier (produces the blueprint)
├── off-chain/     # TypeScript: transaction plans, chain reader, API service, operator worker, setup tools
│   └── vdf/       # chiavdf prover and the hints the on-chain verifier checks
├── seal-draw-web/ # The participant web app (React, CIP-30 wallets)
├── lace-hosting/  # The public relay, the VPS service and worker units, the deploy checks
├── devnet/        # Yaci DevKit: local throwaway chain
├── blueprint/     # CIP-57 blueprint (plutus.json after an on-chain build)
└── spec/          # Protocol specification
```

## Build and test

Everything is driven by [`just`](https://just.systems):

```bash
just build    # on-chain first, so the blueprint exists
just test     # every component's tests in order
just clean
```

The VDF tests need a Python with [chiavdf 1.2.4](https://pypi.org/project/chiavdf/1.2.4/). Point `SD_PROVER_PYTHON` at it; without it, the tests that need a real proof are skipped and say so.

## Deployment

A release is deployed once per network by its owner, with the dry-run, check and offline-signing tools in `off-chain/src/seal-draw/host/`. Nothing is signed unless every check passes, and nothing is submitted by the tools. The procedure, amounts and the deployment record are described in [`spec/sealdraw-v3.md`](spec/sealdraw-v3.md) ("Deployment (setup)"). The participant service and the operator worker run on the VPS from that record and its pinned digest. See [`lace-hosting/deploy/README.md`](lace-hosting/deploy/README.md).


### Preprod (current release)

| Item | Value |
|---|---|
| Release id | `sealdraw-preprod-c3caac53c07b7e9a` |
| Pin (`manifestDigest`) | `d569b67216af4a75fbe11fd3bef8175a257e010d44a584a7991358f31715d5d3` |
| Draw policy ID (pots, nodes, tickets) | `256d7b0a856afe9d86fa940998cfde98ca4c72691bd133d322692b94` |
| Draw address | `addr_test1wqjk67c2s440a8vxl22qnxx0m6vv5nrjdydazv7nyf5jh9qaa4ej8` |
| Factory script hash | `c3caac53c07b7e9aa0e8d15ca962411c00d583254daee5a16d7c0f5f` |
| Factory address | `addr_test1wrpu4tzncpahax4qarg4e2tzgywqp4vry4x6aedpd47q7hcawd77f` |
| Verifier script hash (withdrawal) | `5894bbea4dcc31857702bafdec409a70be4fd4505cb97e981be318ae` |
| Settings NFT policy | `cb3eb1660de3a509dafd8fe1d27cf8f2c28f6d171eafd323b17034eb` |
| Settings address | `addr_test1wr9navtxph362zw6lk87r5nulrev9rmdzu02l5erk9crf6cmhhwff` |
| Timing | 10-minute seal window for sales over 10 minutes; delay min(sale, 10 min) × 2.6 M squarings/s; refunds 7 days after seal end |

Setup transactions: S1 `a33bc300011a9455d867f4c467032a366a33a22b4514f2410736a510ae38c01d`, S2 `98d2e275b85d83161a7c7a6471bfc0a9ad8370882a42978ce0e62f41f868f038`, S3 `4d11d789b9418f592db629ee39977659a2b2ee1c77d485368658649675fd1131`, S4 `616d3704f27dfe3ffb5238bfa16345dbd2d3970ec001af6c467705484015466e`, S5 (existing verifier registration) `418d1677aecb6c1f5a6cbb0dbdee18ef9deee3f528ffcb9b4fbc729e7ea6b38d`.

## contracts-library

New draws read a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library). Settings can pause new draws and narrow the price and sale-length bounds; it can never touch an existing draw, order, ticket, settlement or refund. The Settings validator ships precompiled in `@contracts-library/meshjs`. The library is pre-release and not audited; its versions are pinned.

## Team

- LotBill Fuashi (solo)
