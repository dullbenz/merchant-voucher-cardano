# SealDraw local bootstrap fixture

Use this fixture only for the local Scalus ledger test. It simulates Preprod
parameters, an existing synthetic Settings output and a disposable signer.
It has no authority to launch a pilot or to produce a release manifest.

For an actual Preprod rehearsal follow the [operator gate](../../../../docs/seal-draw-preprod-gate.md).
Use `preprod/setup.mjs` with a new Settings instance. The operator ceiling
is 100 tADA across exactly two plain outputs of 95 and 5 tADA. A separate
worker has at most 80 tADA across 75 and 5 tADA. The carrier is held by a
separate address excluded from automatic spending. Funding, signing and
submission each require the release owner's approval.

## Local test values

The local builder in `pilot-bootstrap.mjs` takes three distinct plain
inputs from one disposable address. It creates two unsigned bodies with
one 180-slot window. The first puts the applied script and 70 tADA at a
separate reference address. The second starts the factory with 3 tADA
and eight admissions. These amounts are fixture constants. Do not use
them to size or select real Preprod inputs.

From the repository root run `just -f on-chain/Justfile build`. From
`off-chain` run `npx vitest run src/seal-draw/chain/pilot-bootstrap.test.ts`.
The test publishes a reference script on the local ledger, mints the
factory and admits one draw. It exercises neither Lace nor a public chain.
