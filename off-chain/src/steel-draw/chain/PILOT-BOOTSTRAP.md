# Launching the bounded Steel Draw pilot

The applied draw script and inline factory together exceed the 16,384-byte
transaction limit. Build two separate unsigned bodies with
`off-chain/src/steel-draw/chain/pilot-bootstrap.mjs`. Both have the same
180-slot window. The bootstrap input fixes both scripts before either
transaction is signed. The factory validity lower bound fixes admissions end.

Supply the compiled CIP-57 blueprint, the verified Preprod Settings NFT and
script address, a recent verified slot, three distinct pure test-ADA inputs
from one launch wallet, and a separate testnet key address that retains the
reference deposit. The carrier locks 70 tADA there. The factory starts with
3 tADA and eight admissions. The signer must preserve the carrier while any
draw or user exit depends on it. Never use its address for operational fees.
Use live protocol parameters for the Mesh builder and the provider's exact
redeemer budgets for evaluation. Keep secrets outside the repository.

The builder returns a **pending** candidate. It has no authority to sign or
submit. Before enabling clients, confirm both transaction hashes, each
canonical block and successful contract execution, then re-resolve the live
reference script, factory datum and NFT, and active Settings. Independently
derive the applied script IDs and API v1 public digest. Only after these
checks can the operator record a deployed manifest, pin clients and enable
the actions actually verified. A timeout requires tracking the original
hashes. Do not mint a replacement factory on an ambiguous response.

From the repository root run `just -f on-chain/Justfile build`, then from
`off-chain` run `npx vitest run src/steel-draw/chain/pilot-bootstrap.test.ts`.
The isolated test uses a synthetic Settings UTxO and a disposable signer,
publishes the script on a Scalus ledger, mints the factory and admits one
draw. It does not contact Preprod or exercise the Lace extension.
