# SealDraw browser API v1

This interface is for a separate, bounded Cardano Preprod pilot. A server implementing a subset advertises only working actions. The browser may always browse. A missing blueprint, deployment or verified provider disables signing. The historical reviewer and devnet lab have separate origins and contracts.

## Transport

Same-origin HTTPS JSON under `/api/v1`. Every response includes `apiVersion:1`, `requestId:string` and `deploymentId:string|null`. The first context GET establishes a Secure HttpOnly SameSite session. Return its stable `csrfToken` for `X-CSRF-Token` on POST. Check origin, deny redirects, use no-store, reject unknown input fields, cap bodies at 64 KiB, paginate to 50 wallet outputs or 25 draws per page. Private queries are session scoped. Never put wallet data in URLs or logs.

The public relay accepts only context, draw list and detail, wallet check and positions, transaction status, intent creation and the matching witness. Both intent POSTs require the same UUID in the `Idempotency-Key` header. The relay authenticates that key together with the session, origin, CSRF token, full route, method and body. A participant can submit only a witness for their own reviewed intent. The relay exposes no worker commands, generic transaction submission, provider access or signing service.

Use lowercase hex for bytes, decimal strings for slots and lovelace, UTC ISO dates, and opaque URL-safe IDs. A Ref is `txHash#index` with a 32-byte hash and canonical decimal index. A unit concatenates a 28-byte policy and asset name in hex. Use integer counts. Derive all chain dates from era history. Optional fields carry a question mark below.

## Read model

```ts
type Tip = {slot:string, hash:string, observedAt:string}
type Action = "create"|"order"|"fill"|"cancel"|"contribute"|"claim"|"refund"|"close"|"reclaim"|"burnLosing"
type Preset = {id:string, price:string, receiptAda:string, seed:string, potReserve:string,
  rootReserve:string, capacity:number, saleSeconds:number, sealSeconds:number, refundSeconds:number, iterations:number}
type Manifest = {id:string, policy:string, scriptHex:string, factoryHex:string, factoryUnit:string,
  scriptRefs:string[], preset:Preset}
type Deployment = Manifest & {manifestDigest:string, capabilities:Action[], remainingCreates?:number,
  admissionsEnd?:string, factoryRef:string, settingsRef?:string, factoryMode?:"referenced"}
type WriteMode = "open"|"exits"|"disabled"
type LegacyDeployment = Deployment & {writeMode:WriteMode, phase:"drain"|"recovery"}
type Context = {csrfToken:string, identity:{ok:boolean,magic:number,systemStart:number,pinnedBlock:string},
  tip:Tip, deployment:Deployment|null, legacyDeployments?:LegacyDeployment[],
  service:{fresh:boolean,writeMode:WriteMode, workerStatus:"online"|"paused"|"unknown"}}
type Draw = {id:string, deploymentId:string, stateRef:string, nodeRef?:string, terms:Preset,
  phase:"sale"|"seal"|"verifying"|"settled"|"claimable"|"claimed"|"refund"|"closed",
  issued:number, prizeLovelace:string, closeSlot:string, sealEnd:string, refundAt:string,
  closeTime:string, sealEndTime:string, refundTime:string,
  contributions:{hash:string,lower:string,upper:string,included:string}[],
  verification:{stage:string,checkpoints:number,lastHash?:string}, winner?:number,
  admissibleActions:Action[], orders?:Order[], historyAvailable?:boolean, historyCursor?:string, tip:Tip}
type Order = {drawId:string,ref:string,holderHex:string,actions:Action[],deploymentId?:string}
type Receipt = {drawId:string,ref:string,unit:string,index:number,actions:Action[],deploymentId?:string}
type CreatorDraw = {drawId:string,actions:Action[],deploymentId?:string}
```

- **Releases (spec/seal-draw-v2.md).** The pilot (preset `"1"`) carries `remainingCreates` and `admissionsEnd`. V2 (preset `"2"`, `factoryMode:"referenced"`) carries neither, and its preset `capacity` is the `2^24` encoding bound. `legacyDeployments` lists older pinned releases: their capabilities never include `create`, and in phase `recovery` not `order`. A position without `deploymentId` belongs to the current release. Receipts are checked against their own release's policy and capacity.

- `GET /context` → 200 Context. Verify magic 1, system start 1654041600, canonical block 5500000 hash `6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8`, era, limits and tip freshness server-side. Recheck identity before writes. Worker availability is advisory. A stale heartbeat never changes the operator-selected mode. In exits mode allow cancel, claim, refund, close, reclaim and losing receipt cleanup. Independent release configuration pins the manifest digest. Compute it as SHA-256 of UTF-8 compact JSON of Manifest, recursively sorting object keys lexicographically, preserving array order. Never include mutable deployment state in this digest.
- The current pilot loads private schema `seal-draw/deployment/v1` only. The public Manifest keeps its existing fields. Its `id` must equal `seal-draw-preprod-` followed by the first 16 lowercase hex digits of the 28-byte factory hash. The preset ID is the string `"1"`. The protocol namespace is UTF-8 `SEALDRAW/v1/`. Earlier manifests, policy instances, Settings, pending requests and pins cannot be reused. No browser or relay may derive a trusted release pin from the running API.
- The pilot uses a single draw reference-script carrier in `scriptRefs`. The public build pin is `VITE_SEALDRAW_MANIFEST_SHA256`. Create also needs the current `settingsRef` from the authenticated Settings UTxO. Re-resolve it server-side before delivery. Include it after `factoryRef` in Create's `expectedRefs`. Both refs are mutable and outside the manifest digest. Create carries exactly one inline V3 factory witness whose script hash matches `factoryHex`. Its NFT is the factory policy plus UTF-8 “SEALDRAW/v1/factory” in hex.
- `GET /draws?deploymentId=&phase=&cursor=` → 200 {items:Draw[],nextCursor:string|null,tip}. Omit unused query keys; `deploymentId` defaults to the current release and every item must name the requested one. `GET /draws/:id` answers from whichever served release holds the draw and names it in `deploymentId`. `GET /draws/:id` → 200 Draw including archived draws. IDs are 24-byte draw hashes. Receipt `index` and `winner` are zero-based across the chain and API. Add one only when displaying a ticket number. `stateRef` is the pot outref and `nodeRef` the distinct live node. `historyAvailable:false` means unavailable checkpoint or contribution history must be labelled unavailable. Distinguish settled pending sweep from claimable. Only offer losing receipt cleanup while a Claimed pot remains available to reference. Show the latest observed state until refreshed. Time alone never confirms a state change.
- `POST /wallet/check` accepts {networkId:0,magic?:1,changeHex,receiveHex,utxos:[{ref,addressHex,valueDigest}],collateralRefs:string[],finalPage?:boolean,cursor?}. Address is raw Cardano payment address bytes as hex. Value digest is BLAKE2b-256 of UTF-8 compact JSON of sorted [unit,decimalQuantity] pairs, with lovelace keyed by "lovelace". Use plain lexical unit order and canonical decimal strings as in [the shared value and slot vectors](vectors/seal-draw-api-v1.json). During setup, reconnect, polling and pure order placement the client reads spendable outputs only and sends an empty collateralRefs list. For explicit script actions the client also queries Lace for reserved inputs, includes their details in utxos and uses the resulting binding for the entire review and signing sequence. Deduplicate by ref. Send `finalPage:true` on the last page even for exactly 50 inputs. For multiple pages return nextCursor for the next append. Final response covers the entire snapshot. Rechecks of the same snapshot in a session preserve its binding through quote expiry.
- Return 200 {bindingId:string|null,expiresAt:string|null,networkState:"verified"|"awaitingFunding"|"unverified",matchedRefs:string[],verifiedAvailable:string,complete:boolean,collateralState:"ready"|"missing",tip,nextCursor?:string|null}. Re-resolve refs against live Preprod and match address and value. Exclude reserved collateral from verifiedAvailable. Only a complete matched snapshot with at least one real UTxO permits building. Wallet data alone never authorizes spending. An empty wallet remains unverified even with CIP-142. An advertised magic other than 1 or network ID other than 0 blocks locally.
- `POST /wallet/positions` with {bindingId,cursor?} → 200 {orders:Order[],receipts:Receipt[],creatorDraws:CreatorDraw[],past:Tx[],nextCursor:string|null,asOf:string}. Pages walk every served release in order, current first; `nextCursor` is opaque (`[A-Za-z0-9_-]{1,128}`, naming the release by digest prefix) and the client follows it to `null`. A cursor for a release no longer served is 412 `release_digest_changed`. Index by matched payment credentials, verify receipts against live wallet holdings, retain order cancellation after the pot is gone. Derive action availability from state and ownership. For permissionless third-party fill a draw may additionally expose `orders:Order[]` containing validated orders.
- The pilot preset uses one ticket per order, price 5000000, receiptAda 3000000, seed 3000000, potReserve 8000000, rootReserve 3000000, capacity 8, saleSeconds 900, sealSeconds 180, refundSeconds 7200, iterations 1024. These are proposed test terms pending measured deployment approval. A changed preset requires release review.

## Write model

Supply a UUID `Idempotency-Key` per logical intent. Reuse the key for the witness request. Persist uniqueness by deployment, session, operation and key, plus a canonical request digest. Return the original result for duplicates and 409 for a payload change. Never rebuild, sign or submit a different body during uncertain delivery.

`POST /intents` accepts {deploymentId,bindingId,action,params,expectedRefs:string[],maxFeeLovelace:string}. `deploymentId` names the release the action runs under (current or pinned legacy); Create only under the current one. The quote, the witness and the status all answer with that `deploymentId`, and the quote's `manifestDigest` is that release's. A V2 Create spends only the creator's seed and lists `factoryRef` among the reference inputs, with no factory script witness. An order locks new funds without spending the pot or node. Its expectedRefs may be empty. Re-read the draw before quoting and delivering, including capacity, phase and close boundary. Cancellation needs exactly the live order ref even if the pot has already been reclaimed. Other draw spends include the current pot, the live node if present, and any receipt or order being spent. Recheck all refs and wallet ownership. Derive contract values and destinations server-side. The allowed params are

```text
create      {presetId,creatorSeedRef,maxIssued?}   maxIssued: V2 only, decimal 1..16777216; omitted = no cap
order       {drawId,qty:1}
fill/cancel {drawId,orderRef}
contribute  {drawId,nonceHex32}
claim/refund/burnLosing {drawId,receiptRef,unit}
close       {drawId,nodeRef}
reclaim     {drawId,potRef}
```

Return 201 with the following fields. Encode signed amounts as decimal strings. `walletNet` is the sum of wallet outputs minus wallet spending inputs, including attached receipt ADA. Include all outputs in ledger order. Assets exclude lovelace. Datum hash is BLAKE2b-256 of the exact inline data bytes, or the on-chain datum hash. The browser checks the original body bytes, inputs, output values and destinations against its own snapshot, pinned deployment and requested action. A pilot order must have an inline datum committing to the selected draw ID and holder payment credential. Encode `Order{draw_id,owner,holder}` as constructor 0, with both addresses set to the bound change address in preset 1.

```ts
type Output = {addressHex:string,lovelace:string,assets:Record<string,string>,datumHash?:string}
type Intent = {id:string,action:Action,bodyHash:string,unsignedTxCbor:string,requiredSigners:string[],
  inputs:string[],outputs:Output[],expectedEffects:{drawId:string,description:string},
  feeLovelace:string,totalCollateral:string,collateralReturn:Output|null,walletNet:string,
  validFrom:string,validUntil:string,expiresAt:string,tip:Tip,manifestDigest:string}
type Tx = {id?:string,txHash:string,action:Action,drawId:string,status:"submitted"|"unknown"|
  "included"|"confirmed"|"rolledBack"|"rejected"|"failed"|"expired"|"conflict",
  validUntil:string,inclusion:null|{blockHash:string,slot:string,depth:number},
  validContract:boolean|null,effects:"verified"|"pending"|"mismatch",lastCheckedAt:string,
  recovery:"track"|"rebuild"|"complete"}
```

- Use [lowerSlot, upperSlotExclusive). Clip a 180-slot TTL to the next boundary and require at least 60 seconds at quote time for user signing. Creation closes 900 slots after its lower bound and must fit admissions. Order and Fill end by close C. Contribution lies in [C,C+180). Merge starts at C+180. Settlement must finish before C+7200. Refund/Close require an Open pot at or after C+7200. Unspent orders can still cancel and eligible winners can still claim after timeout. Compute exact final fees, reference script cost, ex-units, minimum ADA and collateral return. Pilot browser fee cap is 2000000 lovelace. Change goes only to the bound change address. No auxiliary metadata, withdrawals, governance, certificates, donations or unrelated assets.
- `POST /intents/:id/witness` with {bodyHash,witnessSetCbor} → 202 {id,txHash,status:"submitted"|"unknown",statusUrl}. Verify witnesses against the exact stored body and live prerequisites. Atomically persist signed bytes and outbox before delivery. Track the original hash through timeouts, restart, replay and rollback. Never return a raw provider error.
- `GET /intents/:id` or `GET /tx/:hash` → 200 Tx. Verify historical outputs even if since spent, actual inclusion slot, canonical block, valid_contract and action-specific effects. Display confirmed at depth ≥3 with verified effects. Resume tracking on rollback. Only return recovery=rebuild after reconciling original hash, expiry, live inputs, competing spends and synchronized sources. A 404, browser timeout or elapsed wall time alone keeps recovery=track. A confirmed on-chain script failure can consume collateral.
- Internal service only, excluded from the public relay. `POST /jobs` with {deploymentId,drawId,task:"advance",expectedRef} and an idempotency key → 202 {jobId,phase,statusUrl}. `GET /jobs/:id` → 200 {jobId,phase,lastConfirmedHash?,nextAction?,nextTime?,reason?}. Workers independently validate transitions, serialize per resource and use only operational fee/deposit keys. Autofill follows confirmed orders. Any eligible wallet can self-fill. The optional worker contribution is attempted at most once per draw. Zero contributions remains valid.

Errors include {code,message,requestId,retryable,recovery,latestRef?,txHash?}. Use 400 malformed, 403 origin/session/witness, 404 unknown, 409 changed state/account/key collision, 410 expired unused quote, 412 binding/deployment change, 413 size, 422 funds/collateral/fee/evaluation, 429 quota with Retry-After, 503 unavailable or unverified service. After possible submission always preserve a trackable hash. Browser-side mocks and sample policies belong exclusively in local tests.

References: [Lace network settings](https://www.lace.io/faq), [CIP-30](https://cips.cardano.org/cip/CIP-0030), [optional CIP-142](https://cips.cardano.org/cip/CIP-0142), [official faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).
