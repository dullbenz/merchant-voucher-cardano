# SealDraw

SealDraw is an oracle-free prize draw on Cardano. Anyone opens a draw and chooses the ticket price, how long sales run and, optionally, a ticket cap. Buyers place orders that anyone can fill. When sales close, a ten-minute seal window lets ticket holders add their own randomness. Then a verifiable delay function (VDF) over the sealed ticket transcript picks the winner. The VDF proof is verified on chain, so neither the creator nor the operator can choose the result. If no valid proof arrives in time, every ticket can be refunded in full.

The registered repository is [merchant-voucher-cardano](https://github.com/dullbenz/merchant-voucher-cardano), built with [cardano-init](https://github.com/input-output-hk/cardano-init).

- **Protocol (V3):** [`spec/sealdraw-v3.md`](spec/sealdraw-v3.md), the statement of intent the validators and transactions are reviewed against.
- **Browser API:** [`spec/seal-draw-api-v1.md`](spec/seal-draw-api-v1.md).
- **Randomness research and timing:** [`spec/randomness.md`](spec/randomness.md) and [`docs/vdf-timing.md`](docs/vdf-timing.md).

> **Status.** V3 is being prepared for a security audit and then mainnet. The same code runs on Preprod (staging) and mainnet; the network is a deployment setting. V3 is deployed on Preprod: release `sealdraw-preprod-df7981c021efd61b`, pin `ce28ba10a3043c7a687d812631ebd02ef25c0666820b89f91d7dfe83765c80a0` ([deployment record](off-chain/deployments/sealdraw-preprod.json)). It is not deployed on mainnet. The earlier pilot, V2 and hackathon demonstration remain in the git history, and the frozen hackathon reviewer site stays at [seal-draw-preprod-review.vercel.app](https://seal-draw-preprod-review.vercel.app/).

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
| Release id | `sealdraw-preprod-df7981c021efd61b` |
| Pin (`manifestDigest`) | `ce28ba10a3043c7a687d812631ebd02ef25c0666820b89f91d7dfe83765c80a0` |
| Draw policy ID (pots, shard nodes, tickets) | `119ca809c15963300056dbf6d295fff4d901a8b30e3932f8638c3153` |
| Draw address | `addr_test1wqgee2qfc9vkxvqq2mdld554ll6djqdgkv8rjvhcvwxrz5c9ulzfw` |
| Factory script hash | `df7981c021efd61b05260f8bf0e559073f7d39a7317b4abe6acd0009` |
| Factory address | `addr_test1wr0hnqwqy8havxc9yc8chu89tyrn7lfe5uchkj47dtxsqzglh46rv` |
| Verifier script hash (withdrawal) | `5894bbea4dcc31857702bafdec409a70be4fd4505cb97e981be318ae` |
| Settings NFT policy | `6e5c43e181d737d9a907250dba29eb4dadecfad473b4322a54496c60` |
| Settings address | `addr_test1wph9cslps8tn0kdfqujsmw3fadx6mm8663emgv3223ykccqlacf2g` |
| Timing | 10-minute seal window for sales over 10 minutes; delay min(sale, 10 min) × 2.6 M squarings/s; refunds 7 days after seal end |

Setup transactions: S1 `3f3a736711d6b26ce6456725820d459535b565c3fb8e5e6bbe8c279e1944b567`, S2 `f9e7ab8add51b116f914cdf9789d4440f398bfb375da42354a07048b6e4b0f86`, S3 `f39c147c5ac2dd48c3e54b8a41062cf286afc609497c74b212f7ac38adfa14c7`, S4 `43b7d05b73d59e86ba765a5e81653dcea6272d17081f5431dcfcd1fd15ade9d7`, S5 (existing verifier registration) `418d1677aecb6c1f5a6cbb0dbdee18ef9deee3f528ffcb9b4fbc729e7ea6b38d`.

## contracts-library

New draws read a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library). Settings can pause new draws and narrow the price and sale-length bounds; it can never touch an existing draw, order, ticket, settlement or refund. The Settings validator ships precompiled in `@contracts-library/meshjs`. The library is pre-release and not audited; its versions are pinned.

## Team

- LotBill Fuashi (solo)
