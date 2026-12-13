# Preprod evidence: closed TEST-ADA demonstration

Every transaction of the closed demonstration of `lotbill_demo` and `demo_gate` on Preprod (network magic 1), with the checks that were refused and the checks that were not run. It is generated from the committed record [`off-chain/deployments/preprod-demo.json`](../off-chain/deployments/preprod-demo.json) and from the runner's evidence and a read-back of the chain after the run; `just -f off-chain/Justfile review` checks each row's transaction and outputs against the chain again, read-only.

- **Test ADA only.** Designated disposable actors, exactly two fixtures admitted by the creation gate, no Mainnet, no oracle. No claim of production fairness or timing.
- **Signing.** No browser wallet was used. Each transaction was signed by the disposable command-line key of the role in the *Signer* column (`funder`, `platform`, `creator`, buyers `A` and `B`, starter `C`, verifier `D`).
- **Code.** The first six transactions ran from commit `9eb1afc`; the run stopped fail-closed on an ambiguous provider evaluation answer and was resumed from `f2342124` with byte-identical scripts on the same deployment ([`spec/settle.md`](../spec/settle.md) §12.9–12.10).
- **Deployment.** Policy `bda6e5dc74f0346b2a07156cb4278ca35e5936b646cb4a6c5be4f123`, gate `0c0829255a1759b9c8b50b6550964528c14f9070ac71a48d45b815d3`, script address `addr_test1wz76dewuwncrg6e2qu2kedp83j34ukfkkervkjnvt0j0zgcr9rxkg`.

## Confirmed transactions (48)

Each row was confirmed with its scripts valid. Fee in tADA; execution units summed over all redeemers. The three Settings rows were built by the contracts-library helper, whose fee and size the runner did not log (—); their signer is the platform key that owns Settings.

| # | Fixture | Step | Signer | What it does | Block | Time (UTC) | Fee | Memory / CPU | Bytes | Transaction |
|---:|---|---|---|---|---:|---|---:|---|---:|---|
| 1 | setup | `distribute` | funder | Funder pays the six designated actors (325 tADA in one transfer) | 5522648 | 02:03:43 | 0.199777 | — | 1,009 | [`2e1a461359ad…`](https://preprod.cardanoscan.io/transaction/2e1a461359ad3fd1b7609d476e1aeaf0850431e44813bfc951d5d5d9e01006bc) |
| 2 | setup | `settings-launch` | platform | ContractsLibrary Settings launched (NFT at the Settings script) | 5522649 | 02:04:05 | — | — | — | [`8b55f1a2c344…`](https://preprod.cardanoscan.io/transaction/8b55f1a2c344dc4956a796b7fdb4f13e95d1e4285688c1bcf1a358eb10b776fb) |
| 3 | setup | `fixture-seeds` | creator | Two one-shot seeds for the two fixtures | 5522650 | 02:04:47 | 0.171001 | — | 355 | [`f9e009d4c429…`](https://preprod.cardanoscan.io/transaction/f9e009d4c429fc8a4af878ee9a57aa551d2b55def6a75aa91ae7b119a9424e39) |
| 4 | setup | `reference` | creator | Reference script UTxO (applied lotbill_demo) | 5522652 | 02:05:15 | 0.862989 | — | 16,082 | [`3a363166acb3…`](https://preprod.cardanoscan.io/transaction/3a363166acb3ab7c045470464cd96d3524da669f538b0274ae0292a668f36d8d) |
| 5 | refund | `timeout-create` | creator | Created through the one-shot gate with authentic Settings | 5522653 | 02:06:21 | 1.05937 | 685,668 / 265,944,365 | 4,806 | [`1606aa8514f8…`](https://preprod.cardanoscan.io/transaction/1606aa8514f80900d6ff3c3095d546cb2db2b453d5a001028bc37f43a1a48b70) |
| 6 | refund | `timeout-buy-1-A` | A | Designated buyer A buys one ticket from its own key input | 5522655 | 02:06:45 | 0.832648 | 545,960 / 210,638,420 | 1,266 | [`4e0797356cc8…`](https://preprod.cardanoscan.io/transaction/4e0797356cc85ef4c4fde1ab019e75f8788b3f00fce2120a2ac33713e8c67e05) |
| 7 | refund | `settings-pause` | platform | Platform pauses new draws in Settings | 5522872 | 03:26:31 | — | — | — | [`cbee3c5f1554…`](https://preprod.cardanoscan.io/transaction/cbee3c5f155463b7c5b40ee149f600b302338df6c04d4affbef116fbc1297d48) |
| 8 | refund | `timeout-refund` | A | After the refund deadline, A is refunded exactly 5 tADA | 5522874 | 03:26:56 | 0.829216 | 654,670 / 241,845,281 | 1,188 | [`4fc483658300…`](https://preprod.cardanoscan.io/transaction/4fc48365830082fd9e7685c93e20335c0bdc8cd043bf8e232081646b8c3f69a3) |
| 9 | refund | `timeout-close` | creator | The node's reserve (11 tADA) returns to the creator; node token burned | 5522876 | 03:28:26 | 0.866618 | 695,792 / 259,835,525 | 1,094 | [`fd8cc8e3ad41…`](https://preprod.cardanoscan.io/transaction/fd8cc8e3ad41534c49126b653c554330a1a62b030d63ff8924906eabd475d860) |
| 10 | refund | `timeout-reclaim` | creator | The pot's reserve (11 tADA) returns to the creator; pot token burned | 5522877 | 03:28:45 | 0.80572 | 347,400 / 120,222,020 | 654 | [`eda9977651d6…`](https://preprod.cardanoscan.io/transaction/eda9977651d675e62ad5c64361cf84156f7764d71223a0835aa45156370d4d2d) |
| 11 | refund | `settings-unpause` | platform | Platform unpauses new draws | 5522910 | 03:40:03 | — | — | — | [`dcccfa8bd637…`](https://preprod.cardanoscan.io/transaction/dcccfa8bd6374cfa7d0203ec2f36461bfdf3e835702bab5e9ede5d68f10c89aa) |
| 12 | settle | `settle-create` | creator | Created from the reserved seed through the one-shot gate | 5522912 | 03:40:34 | 1.060954 | 711,437 / 279,931,597 | 4,842 | [`342bf8419d82…`](https://preprod.cardanoscan.io/transaction/342bf8419d823edea8a8865d635edaf6e5289daa1d631b81be91a877b641138e) |
| 13 | settle | `settle-buy-1-A` | A | Buy by A | 5522914 | 03:41:47 | 0.86776 | 738,021 / 298,008,815 | 2,064 | [`1389b4324220…`](https://preprod.cardanoscan.io/transaction/1389b4324220aa7f567c04490c269d168f8b5ed5a855c969512c0c867492509f) |
| 14 | settle | `settle-buy-2-B` | B | Buy by B | 5522915 | 03:42:04 | 0.832648 | 544,933 / 209,823,148 | 1,266 | [`30c3d0838d9d…`](https://preprod.cardanoscan.io/transaction/30c3d0838d9d0567c914da4a87bcdb3f5220013b4c5d0413ae266d28d9663568) |
| 15 | settle | `settle-buy-3-B` | B | Buy by B | 5522917 | 03:42:29 | 0.832648 | 544,933 / 209,823,148 | 1,266 | [`4e6cba5ba83a…`](https://preprod.cardanoscan.io/transaction/4e6cba5ba83ad57851f3bc6a0931d40c552bdba62e4ade5ecae82a4e6ed4c057) |
| 16 | settle | `settle-merge-2` | D | Merge 2 | 5522958 | 03:57:06 | 0.704067 | 291,429 / 118,750,557 | 894 | [`e04418e8df4e…`](https://preprod.cardanoscan.io/transaction/e04418e8df4e73b2cb3fabb9f8492c9279949d3596092c43916bde5c8fce163a) |
| 17 | settle | `settle-merge-3` | D | Merge 3 | 5522959 | 03:57:12 | 0.704067 | 287,235 / 116,125,080 | 894 | [`b04d1f19193f…`](https://preprod.cardanoscan.io/transaction/b04d1f19193ff00d8380d4479231b3956cfb88ab88441354b610c5dd80b395b8) |
| 18 | settle | `settle-merge-1` | D | Merge 1 | 5522961 | 03:57:47 | 0.707235 | 664,557 / 252,733,303 | 966 | [`7de2b74b6302…`](https://preprod.cardanoscan.io/transaction/7de2b74b6302174b570bd7045e578d18fc5f2a2693e916e5c5c523ac231eec76) |
| 19 | settle | `start` | C | Verification step start | 5522962 | 03:58:22 | 0.840258 | 693,015 / 261,214,706 | 2,383 | [`e8f4d22bf7c0…`](https://preprod.cardanoscan.io/transaction/e8f4d22bf7c06f5e74e08fda7c931745b9e4abddf4175c32e9487b3860ba9fbd) |
| 20 | settle | `rival-start-A` | A | Verification step rival-start-A | 5522964 | 03:58:47 | 0.802154 | 692,828 / 259,306,365 | 1,517 | [`92b1a3d63dae…`](https://preprod.cardanoscan.io/transaction/92b1a3d63dae94a0911839915299b99d50ef0695a3b71ffa9793fca3478b446a) |
| 21 | settle | `rival-start-B` | B | Verification step rival-start-B | 5522965 | 03:58:56 | 0.802154 | 692,828 / 259,306,365 | 1,517 | [`29cfce18e979…`](https://preprod.cardanoscan.io/transaction/29cfce18e9795e1c957ccd2f656168b19f8347d2229129085e66abaa5172b5cb) |
| 22 | settle | `prime-1024-0-69` | D | Verification step prime-1024-0-69 | 5522967 | 03:59:28 | 0.816169 | 2,185,331 / 2,609,718,490 | 2,352 | [`eb7dfee37029…`](https://preprod.cardanoscan.io/transaction/eb7dfee370298395d01f8cb677ed77e3d6c5c1ed905eae1f4cba35bd3d811605) |
| 23 | settle | `prime-1024-69-121` | D | Verification step prime-1024-69-121 | 5522969 | 04:00:07 | 0.796086 | 1,821,535 / 2,721,109,263 | 2,196 | [`45f8e26036a9…`](https://preprod.cardanoscan.io/transaction/45f8e26036a9e6dde529b07074a6f70072f4f81460b08549a2816d0e984e16f4) |
| 24 | settle | `prime-1024-121-130` | D | Verification step prime-1024-121-130 | 5522970 | 04:00:28 | 0.709954 | 792,213 / 2,812,211,631 | 1,463 | [`bde14a41d365…`](https://preprod.cardanoscan.io/transaction/bde14a41d365fc5c8c56b98b850667630063dcd7ddf15cd57bd9d4ed71afe6bd) |
| 25 | settle | `prime-1024-130-139` | D | Verification step prime-1024-130-139 | 5522972 | 04:01:12 | 0.710143 | 794,632 / 2,812,839,891 | 1,463 | [`64ad68b20c8a…`](https://preprod.cardanoscan.io/transaction/64ad68b20c8ae3704665702c61736512d089a53a6a5290d011b8d0126678d054) |
| 26 | settle | `prime-1024-139-148` | D | Verification step prime-1024-139-148 | 5522973 | 04:01:40 | 0.70981 | 789,794 / 2,811,583,371 | 1,464 | [`11de80788f11…`](https://preprod.cardanoscan.io/transaction/11de80788f115a888673028e231619affb5c79659194d0b11ed5927853437753) |
| 27 | settle | `prime-1024-148-151` | D | Verification step prime-1024-148-151 | 5522974 | 04:02:03 | 0.578894 | 706,843 / 1,099,015,944 | 1,462 | [`a6383680666a…`](https://preprod.cardanoscan.io/transaction/a6383680666ac0e5038028560496ddda4b7fc0277b07d6f60b4c50b6501ffd03) |
| 28 | settle | `prime-264-0-127` | D | Verification step prime-264-0-127 | 5522975 | 04:02:29 | 0.811996 | 3,319,396 / 1,921,219,097 | 1,891 | [`0f775704f711…`](https://preprod.cardanoscan.io/transaction/0f775704f711e28424d1a3e35b494e1c5d36906934dba59bec85c1606499c55f) |
| 29 | settle | `exp-264-243` | D | Verification step exp-264-243 | 5522976 | 04:04:48 | 1.319512 | 4,500,666 / 1,690,519,864 | 12,231 | [`1955cedbd8ae…`](https://preprod.cardanoscan.io/transaction/1955cedbd8ae2ce42f69a936675075b1ac6b5571858b04379f69ace3c1926032) |
| 30 | settle | `exp-243-221` | D | Verification step exp-243-221 | 5522978 | 04:05:43 | 1.375042 | 4,525,364 / 1,710,268,076 | 13,427 | [`4802d3fe1646…`](https://preprod.cardanoscan.io/transaction/4802d3fe164608daaff47324ecddb344d5bbf8ea1800ac9541fba603d4022acf) |
| 31 | settle | `exp-221-198` | D | Verification step exp-221-198 | 5522979 | 04:06:40 | 1.394411 | 4,639,074 / 1,750,417,552 | 13,648 | [`a01ac2baa319…`](https://preprod.cardanoscan.io/transaction/a01ac2baa31993c288fc0a792bea2f15186b39ad4b18023e15a2c4d726b3865a) |
| 32 | settle | `exp-198-175` | D | Verification step exp-198-175 | 5522980 | 04:07:29 | 1.387884 | 4,636,643 / 1,749,165,052 | 13,505 | [`c0b049563ca8…`](https://preprod.cardanoscan.io/transaction/c0b049563ca84f4c07891e743d718bcc58ba3d4e31ccb774778f75ab5e86704a) |
| 33 | settle | `exp-175-153` | D | Verification step exp-175-153 | 5522981 | 04:07:45 | 1.339236 | 4,474,775 / 1,682,688,476 | 12,727 | [`a2b90d879572…`](https://preprod.cardanoscan.io/transaction/a2b90d8795724f63fbb32cc0fa530cf7cca4233e50058e7d8cecda1aaf6b4c9a) |
| 34 | settle | `exp-153-131` | D | Verification step exp-153-131 | 5522983 | 04:08:49 | 1.378387 | 4,603,393 / 1,734,592,411 | 13,358 | [`fd63c6f872cb…`](https://preprod.cardanoscan.io/transaction/fd63c6f872cb4ff2911ae1de9cc7aa69f5f620102479e42f76bb7a615fd4f7b1) |
| 35 | settle | `exp-131-110` | D | Verification step exp-131-110 | 5522985 | 04:09:20 | 1.346448 | 4,481,740 / 1,688,422,109 | 12,872 | [`f8ef99d40695…`](https://preprod.cardanoscan.io/transaction/f8ef99d40695fc5265114c631a95f7990bba90324d28edb1a48b832492f1bc60) |
| 36 | settle | `exp-110-87` | D | Verification step exp-110-87 | 5522987 | 04:10:08 | 1.380931 | 4,635,196 / 1,746,719,774 | 13,353 | [`83a2dbb7e622…`](https://preprod.cardanoscan.io/transaction/83a2dbb7e62206656c01966cf0f2b219634f953809b3c97af2bca02fd99ce7a4) |
| 37 | settle | `exp-87-63` | D | Verification step exp-87-63 | 5522988 | 04:10:36 | 1.380727 | 4,536,237 / 1,716,055,988 | 13,532 | [`e156656bf412…`](https://preprod.cardanoscan.io/transaction/e156656bf4124725ff346f5d3f9737c044ee95038cdcec894149008588a6a1f9) |
| 38 | settle | `exp-63-41` | D | Verification step exp-63-41 | 5522989 | 04:10:50 | 1.387581 | 4,648,375 / 1,755,403,681 | 13,472 | [`76be73b7057c…`](https://preprod.cardanoscan.io/transaction/76be73b7057cc883c59e5b6efafc97f3734ef1f27dce1203543f154113fbce95) |
| 39 | settle | `exp-41-18` | D | Verification step exp-41-18 | 5522990 | 04:11:40 | 1.353341 | 4,509,795 / 1,699,270,466 | 12,973 | [`2c98fb879056…`](https://preprod.cardanoscan.io/transaction/2c98fb879056176f397015b8e8d69c339bd9cda7c0ba2eb86f670eabac674e91) |
| 40 | settle | `exp-18--1` | D | Verification step exp-18--1 | 5522992 | 04:11:59 | 1.233556 | 4,059,775 / 1,529,693,186 | 11,136 | [`5530aecb92ac…`](https://preprod.cardanoscan.io/transaction/5530aecb92ac1805c099f1347de7468df5c1d0d2524179a0f3be451a3c67c27f) |
| 41 | settle | `settle` | D | Settlement before the deadline; the starter is repaid 12 tADA | 5522993 | 04:12:36 | 0.876078 | 950,782 / 361,551,413 | 1,309 | [`f4775e67e0e1…`](https://preprod.cardanoscan.io/transaction/f4775e67e0e1121ba51dd8d7f63998740200ec4cd12f45a7cf6971f36c16c0a0) |
| 42 | settle | `discard-after-settle` | D | A rival verification is discarded after settlement; its 12 tADA deposit returns to A | 5522995 | 04:14:10 | 0.807964 | 559,455 / 196,965,703 | 705 | [`e7ee076e4885…`](https://preprod.cardanoscan.io/transaction/e7ee076e4885c4aa389fd21899e85e7459825dfcecece96e42977ae0ba5385f7) |
| 43 | settle | `sweep` | D | Proceeds swept into the prize; creator's reserves returned (9 tADA) | 5523258 | 05:55:56 | 0.926238 | 1,378,053 / 521,980,367 | 1,505 | [`e2f619f83cac…`](https://preprod.cardanoscan.io/transaction/e2f619f83cac7ef1604fb2a1b92c1f507908d111e9eba9559e6c96271f648a51) |
| 44 | settle | `claim` | B | Winner B claims exactly 23 tADA: 3 tADA seed plus 20 tADA proceeds | 5523259 | 05:57:14 | 0.829084 | 515,469 / 188,385,032 | 1,185 | [`f6b3d48fd644…`](https://preprod.cardanoscan.io/transaction/f6b3d48fd64420f2c1687114570a5330a6c1d3651b20dd598d0e5d10ce10d7ac) |
| 45 | settle | `burn-losing-1-A` | A | Verification step burn-losing-1-A | 5523260 | 05:57:22 | 0.768362 | 347,872 / 116,182,775 | 749 | [`61822c05df05…`](https://preprod.cardanoscan.io/transaction/61822c05df05856e2f0abd938bc7b4c92ce8904ac6e5bde2f7a1079ed0b0910b) |
| 46 | settle | `burn-losing-2-B` | B | Verification step burn-losing-2-B | 5523261 | 05:57:40 | 0.768362 | 347,872 / 116,182,775 | 749 | [`cd24b8b7d1bd…`](https://preprod.cardanoscan.io/transaction/cd24b8b7d1bd607a83d81ae761289a5b22ebeb36207048aadd30e7a94d957b8d) |
| 47 | settle | `reclaim` | D | Creator reclaims the pot reserve (8 tADA) after the claim | 5523262 | 05:58:12 | 0.80572 | 380,054 / 133,207,513 | 654 | [`217137bee5bd…`](https://preprod.cardanoscan.io/transaction/217137bee5bd3cb85685a0f41f2fa1a193551791ad9639ded544a0fe4df2c3cf) |
| 48 | settle | `discard-after-reclaim` | D | Verification step discard-after-reclaim | 5523263 | 05:58:46 | 0.80638 | 410,067 / 145,775,801 | 669 | [`afc7b762671b…`](https://preprod.cardanoscan.io/transaction/afc7b762671bda9d7e3789f15a275b53ed2a405d5a29e6d01060dc431ae7a540) |

Verification steps (verifier `D`): 19 (`prime-*` and `exp-*` rows), between `start` and `settle`. The winning ticket has zero-based index 3, the fourth ticket, held by B; B was paid exactly 23 tADA (3 seed + 20 proceeds).

## Refused checks (36): evaluated, not submitted

Each invalid transition below was built in full and sent to the provider's transaction evaluation (strict `?version=6`). Each was refused by a validator: error 3010 whose entries are all script failures (3012). Malformed, transport or phase-one answers would not have counted, and none occurred. These transactions were **not submitted**, so no collateral was taken; the evidence class is *provider-evaluated*, not *chain-observed*.

| # | Fixture | Check | Expected | Observed |
|---:|---|---|---|---|
| 1 | refund | `create-while-settings-paused` | refused by the validator | refused (3010 / 3012), not submitted |
| 2 | refund | `short-refund` | refused by the validator | refused (3010 / 3012), not submitted |
| 3 | refund | `create-without-gate-mint` | refused by the validator | refused (3010 / 3012), not submitted |
| 4 | refund | `create-other-buyer-set` | refused by the validator | refused (3010 / 3012), not submitted |
| 5 | settle | `buy-by-non-buyer` | refused by the validator | refused (3010 / 3012), not submitted |
| 6 | settle | `buy-with-outsider-input` | refused by the validator | refused (3010 / 3012), not submitted |
| 7 | settle | `wrong-accumulator` | refused by the validator | refused (3010 / 3012), not submitted |
| 8 | settle | `split-node-recreated-unsplit` | refused by the validator | refused (3010 / 3012), not submitted |
| 9 | settle | `forged-done` | refused by the validator | refused (3010 / 3012), not submitted |
| 10 | settle | `verify-token-other-anchor` | refused by the validator | refused (3010 / 3012), not submitted |
| 11 | settle | `discard-while-open` | refused by the validator | refused (3010 / 3012), not submitted |
| 12 | settle | `bad-factor-1024` | refused by the validator | refused (3010 / 3012), not submitted |
| 13 | settle | `skipped-counter-1024` | refused by the validator | refused (3010 / 3012), not submitted |
| 14 | settle | `bad-factor-264` | refused by the validator | refused (3010 / 3012), not submitted |
| 15 | settle | `skipped-counter-264` | refused by the validator | refused (3010 / 3012), not submitted |
| 16 | settle | `tampered-reduction` | refused by the validator | refused (3010 / 3012), not submitted |
| 17 | settle | `early-done` | refused by the validator | refused (3010 / 3012), not submitted |
| 18 | settle | `wrong-digit` | refused by the validator | refused (3010 / 3012), not submitted |
| 19 | settle | `missing-table` | refused by the validator | refused (3010 / 3012), not submitted |
| 20 | settle | `wrong-remainder` | refused by the validator | refused (3010 / 3012), not submitted |
| 21 | settle | `checkpoint-starter-changed` | refused by the validator | refused (3010 / 3012), not submitted |
| 22 | settle | `replaced-cached-table` | refused by the validator | refused (3010 / 3012), not submitted |
| 23 | settle | `wrong-winner` | refused by the validator | refused (3010 / 3012), not submitted |
| 24 | settle | `settle-deposit-to-operator` | refused by the validator | refused (3010 / 3012), not submitted |
| 25 | settle | `begin-after-settle` | refused by the validator | refused (3010 / 3012), not submitted |
| 26 | settle | `discard-to-operator` | refused by the validator | refused (3010 / 3012), not submitted |
| 27 | settle | `discard-short` | refused by the validator | refused (3010 / 3012), not submitted |
| 28 | settle | `refund-settled-pot` | refused by the validator | refused (3010 / 3012), not submitted |
| 29 | settle | `claim-before-sweep` | refused by the validator | refused (3010 / 3012), not submitted |
| 30 | settle | `sweep-proceeds-to-creator` | refused by the validator | refused (3010 / 3012), not submitted |
| 31 | settle | `sweep-repeated-node` | refused by the validator | refused (3010 / 3012), not submitted |
| 32 | settle | `sweep-missing-node` | refused by the validator | refused (3010 / 3012), not submitted |
| 33 | settle | `reclaim-unclaimed-prize` | refused by the validator | refused (3010 / 3012), not submitted |
| 34 | settle | `losing-claim` | refused by the validator | refused (3010 / 3012), not submitted |
| 35 | settle | `diverted-prize` | refused by the validator | refused (3010 / 3012), not submitted |
| 36 | settle | `short-prize` | refused by the validator | refused (3010 / 3012), not submitted |

## Not run on Preprod (3)

The refund fixture's sale closed at 02:15:15 UTC, before the resumed run. These checks need an open sale or a refund window that has not opened, so they were not run on that fixture; nothing reconstructs a historical buy as though it were still valid. The closed gate admits no third fixture, so they cannot be run on this deployment.

| Check | Status on Preprod | Other evidence |
|---|---|---|
| `buy-by-non-buyer` | not run: time-barred on the refund fixture | Refused on the settle fixture's open sale (above, rows marked settle); devnet E23 and E34 |
| `buy-with-outsider-input` | not run: time-barred on the refund fixture | Refused on the settle fixture's open sale (above, rows marked settle); devnet E23 and E34 |
| `early-refund` | not run: time-barred on the refund fixture | Devnet only: the `early-refund` rejection asserted in E24; validator tests `demo_refund_one_ms_early` (fails) and `demo_refund_open_at_deadline_ok` |

## Not shown

- The browser-wallet flow on Preprod: no browser wallet signed any transaction.
- Production fairness, delay calibration and timing (spec/randomness.md, spec/settle.md §9–10). The formal 25-transaction verification gate failed and stays failed.
- The escrow (`lottery`) and the general settlement script (`lotbill_settle`) are not deployed on Preprod; only the closed demo copy is.
