//// One-shot creation gate for the LotBill closed demo (TEST-ADA ONLY).
//// Applied first, with no reference to the demo validator, so there is no
//// cycle: lotbill_demo is then applied with this policy's hash. Each fixture
//// seed can be spent once, so at most one draw per fixture ever exists.

use aiken/collection/list
use cardano/address.{Script, VerificationKey}
use cardano/assets.{PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, find_input}
use contracts_library/settings/types.{SettingsDatum}
use lotbill/encoding.{draw_id_of}
use lotbill3/demo.{Pot}
use protocol_settings.{ProtocolSettings}

/// A fixture: the seed input its creation must spend and its fixed deadline.
pub type Fixture {
  seed: OutputReference,
  delay: Int,
}

/// Mint exactly one token, named by the seed, under this policy, in the
/// transaction that spends that fixture's seed, signed by the creator, while
/// the authentic Settings UTxO (its NFT at the Settings script's own address,
/// typed datum) does not pause new draws and allows the ticket price; output
/// 0 (the demo's pot, which lotbill_demo checks at the same index) must carry
/// exactly this creator, buyer set and deadline.
pub fn check(
  fixtures: List<Fixture>,
  creator: ByteArray,
  buyers: List<ByteArray>,
  settings_policy: PolicyId,
  settings_name: ByteArray,
  seed: OutputReference,
  g: PolicyId,
  tx: Transaction,
) -> Bool {
  expect Some(fixture) = list.find(fixtures, fn(f) { f.seed == seed })
  let draw = draw_id_of(seed)
  expect Some(settings) =
    list.find(
      tx.reference_inputs,
      fn(i) { has_nft_strict(i.output.value, settings_policy, settings_name) },
    )
  expect InlineDatum(sd) = settings.output.datum
  expect s: SettingsDatum = sd
  expect current: ProtocolSettings = s.current
  expect Some(pot_out) = list.head(tx.outputs)
  expect InlineDatum(pd) = pot_out.datum
  expect pot: Pot = pd
  let t = pot.terms
  and {
    find_input(tx.inputs, seed) != None,
    list.has(tx.extra_signatories, creator),
    assets.restricted_to(tx.mint, [g]) == assets.from_asset(g, draw, 1),
    settings.output.address.payment_credential == Script(settings_policy),
    !current.params.pause_new_draws,
    t.price >= current.params.min_ticket_price,
    t.draw_id == draw,
    t.creator.payment_credential == VerificationKey(creator),
    t.buyers == buyers,
    t.delay == fixture.delay,
  }
}
