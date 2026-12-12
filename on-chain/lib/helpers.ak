//// Test helpers shared by the validator tests: the Settings UTxO the
//// contracts-library validator would hold, as a reference input.
//// Only tests use this module; nothing here is compiled into a validator.

use cardano/address
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{Params, ProtocolSettings}

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

/// Creation bounds that do not narrow the validator's hard limits.
pub const open_params =
  Params {
    pause_new_draws: False,
    min_sale_ms: 0,
    max_sale_ms: 315_360_000_000,
    min_ticket_price: 0,
  }

pub fn settings_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"5555555555555555555555555555555555555555555555555555555555555555",
    output_index: 9,
  }
}

/// The Settings UTxO as a reference input: the settings NFT plus ADA, with
/// `params` as the current value.
pub fn mock_settings_input(params: Params) -> Input {
  let current: Data = ProtocolSettings { params }
  Input {
    output_reference: settings_ref(),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}
