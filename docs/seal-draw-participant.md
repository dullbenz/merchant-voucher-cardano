# SealDraw · private participant adapter

This is a release candidate. The [Preprod approval checklist](seal-draw-preprod-gate.md) still applies. The public app, historical reviewer, VPS observer and original single-machine listener stay separate. No production or testnet writes are authorized by this guide.

## Roles and limits

- **Mac.** The owner keeps the entire designated carrier wallet idle. Use an isolated unsynced profile, a new disposable Lace wallet and separate test-only creator and buyer accounts. Keep the browser on Network → Testnet → Preprod. The browser-side helper serves a reviewed build and relays participant requests. It cannot call a provider or sign a transaction.
- **Operator.** Use a separate approved host with new keys generated there, a private authenticated provider, persistent owner-only storage, the verified new manifest and private participant API. Keep the worker and bootstrap signing material out of the API. Run each under its own identity. No prior credentials, old deployment, carrier key or participant seed belongs in this process.
- **Transport.** Every listener binds IPv4 loopback. The browser uses `https://127.0.0.1:38460` on the Mac. The helper uses a dedicated TLS 1.3 connection via Mac loopback port 38461 to operator loopback port 38462 over a separately reviewed, authenticated local forward. The two peers authenticate each other and compare the release, mode and expiry on every request. Use only this fixed pair. Never forward the separate port 38451, publish a listener, change DNS, weaken browser trust or expose signing or worker commands. The public origin has no participant access. The local helper is a trust boundary. Use only a trusted single-user Mac session and stop the helper after the session.
- **Scope.** Context, draws, transaction tracking, wallet checking and positions are available while disabled. The private relay only permits the intent and witness routes during an explicitly approved active session. The existing service enforces origin, cookie, CSRF, wallet binding, idempotency and permitted actions. No raw submit, job or server wallet route. The bridge never retries a lost response. The current launcher reports no independent second source. Keep ambiguous hashes blocked until the operator independently reconciles them.

## Local verification

From the repository root with Node 22.17+, OpenSSL, Chromium and the pinned dependencies available, run these tests. The first requires the three test ports to be free and uses synthetic data on a single machine. The second uses ephemeral ports, test accounts and a local ledger.

```sh
node off-chain/scripts/seal-draw-local/participant-check.mjs
SEALDRAW_TEST_MTLS=1 just -f seal-draw-web/Justfile test-integration
```

No live credential, wallet or chain is needed for either test. A successful test does not prove cross-host routing, trust in an installed browser or real Lace acceptance.

## Configure an approved read-only check

1. Verify the exact source on both hosts. Use a verified fresh deployment with the same independent `VITE_SEALDRAW_MANIFEST_SHA256` on both ends. Complete the operator `check` and unsigned Create evaluation in the release checklist. Keep roles separate and verify the carrier and all live outputs.
2. On each end generate a distinct short-lived local transport key and its TLS certificate. Use a certificate valid for the intended TLS role, with IP SAN 127.0.0.1 on the service certificate. Keep each private key on its own host in an owner-only regular file with mode 0600. Exchange only public certificates. Verify the peer's SHA-256 fingerprint independently over an authenticated channel. Use fresh session certificates and do not trust them globally. For the browser listener, use a separate browser-trusted certificate with IP SAN 127.0.0.1. Stop if the browser shows a certificate warning.
3. Set the local absolute paths `SD_PAIR_KEY`, `SD_PAIR_CERT` and `SD_PEER_CERT` on each host. Set `SD_PEER_SHA256` to the peer certificate's 64 lowercase hexadecimal SHA-256 digits over DER, without separators. Set the same `SD_PAIR_UNTIL_MS` on both ends, a future Unix time in milliseconds no more than four hours away. Keep the clocks synchronized. Leave approval fields unset.
4. On the operator only, provide `SD_PROVIDER`, `SD_MANIFEST` and `SD_STATE` from the release checklist. Run the following from `off-chain`.

```sh
node --import tsx src/seal-draw/preprod/canary.mjs private-disabled
```

5. The hosting owner verifies a loopback-only local forward from 38461 to 38462 with authenticated host identity, no public binds, no credential forwarding and no access to other destinations. No forwarding to the old canary. On the Mac only, build the participant app with the verified digest, set `SD_WEB_DIST` to the absolute path to the resulting dist folder and set `SD_TLS_CERT` and `SD_TLS_KEY` for the browser listener. From `off-chain`, run the following without provider or wallet secrets.

```sh
node src/seal-draw/preprod/participant-browser.mjs disabled
```

6. On the Mac, verify HTTPS trust, exact identity, release digest, a fresh tip and disabled writes before connecting. Check same-tab reconnect and explicit disconnect in genuine Lace. No collateral or signature request during setup. Confirm that a missing peer, foreign origin, wrong digest, wrong expiry, job or intent request cannot reach a write handler. Stop both processes and the forward. Verify all listeners closed. Keep evidence free of addresses, cookies, keys, private paths and signed bytes.

## Separate active release gate

Explicit approval is required after the reviewed read-only check, custody, budget, exact-build and deployment gates. Both hosts must agree on the same approved mode and expiry. The operator accepts `private-exits` or `private-open` only with the existing explicit `SD_APPROVE_PREPROD` digest. The participant helper takes the corresponding `exits` or `open` mode. Both reject active pairing unless `SD_PAIR_APPROVAL` equals the four colon-separated values of the release digest, local peer fingerprint, unprefixed mode and expiry in milliseconds. This is an operator interlock. The mTLS certificate authenticates the peer. Only the holder authorizes wallet requests. Every transaction still needs an exact signed body, evaluation and chain readback. The approval expires automatically. Close both processes on any discrepancy, preserve journals and continue recovery according to the release checklist.
