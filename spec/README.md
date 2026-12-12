# Protocol specification

This folder holds the **specification** of merchant-voucher-cardano: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `giftcard.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`lottery.md`](lottery.md): the LotBill escrow protocol (refund-only ticket
  escrow: draws, bulk orders, fills, receipts, cancels, seven-day pull refunds).
  It has no randomness and pays no winner.
- [`randomness.md`](randomness.md): the no-oracle randomness research, its two
  gates and their results; evidence classes and pinned references.
- [`acceptance.md`](acceptance.md): the required tests (mirrored in
  [`vectors/test-manifest.json`](vectors/test-manifest.json)) and the acceptance
  criteria.
- [`vectors/`](vectors/): measured and known-answer data the code is checked
  against (`min-ada.json`, `hashes.json`, `test-manifest.json`,
  `vdf-spike.json`).
- [`giftcard.md`](giftcard.md): the gift-card example protocol shipped with the
  generated project; removed together with its validator when the LotBill
  validator replaces it.
