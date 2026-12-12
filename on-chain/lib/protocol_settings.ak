use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO, through the contracts-library's
// `get_settings_datum`. The Settings validator itself is not compiled here and
// is not in blueprint/plutus.json: it ships precompiled in the
// `@contracts-library/meshjs` npm package, which the off-chain component uses
// to launch and update it.
//
// LotBill reads Settings in exactly one place: CreateDraw. No other action
// reads it, so the platform has no hold on an existing draw, order, receipt or
// refund (spec/lottery.md, "Where ContractsLibrary fits").

/// Creation bounds the platform may set. The validator clamps them by its own
/// hard limits (lotbill/constants), so Settings can only narrow them.
pub type Params {
  pause_new_draws: Bool,
  min_sale_ms: Int,
  max_sale_ms: Int,
  min_ticket_price: Int,
}

/// The value stored in the Settings datum's `current` field. A single-field
/// record encodes as `Constr(0, [_])`, the shape the library's
/// `settings_typed` validator requires.
pub type ProtocolSettings {
  params: Params,
}

/// Read the current settings from the transaction's reference input that holds
/// the settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` come from validator parameters,
/// never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Params {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.params
}
