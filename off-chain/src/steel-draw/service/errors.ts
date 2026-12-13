// The v1 error envelope and its HTTP status mapping (wire contract v1):
// 400 malformed, 403 origin/session/witness mismatch, 404 unknown ID,
// 409 contention / wrong phase / wrong account / changed idempotency payload,
// 410 definitely expired unused quote, 412 missing verified network/binding or
// changed release digest, 413 size, 422 insufficient inputs/collateral or a
// deterministic evaluation/fee failure, 429 quota (with Retry-After),
// 503 unavailable/untrusted chain, blueprint or provider.
//
// app.ts adds the v1 transport fields (apiVersion 1, deploymentId) to every
// error body it sends; `envelope()` is the error-specific part.

export const ERROR_STATUS = {
  malformed: 400,
  unknown_field: 400,
  origin_mismatch: 403,
  session_missing: 403,
  csrf_mismatch: 403,
  witness_mismatch: 403,
  not_found: 404,
  contention: 409,
  wrong_phase: 409,
  wrong_account: 409,
  idempotency_payload_changed: 409,
  idempotency_key_mismatch: 409,
  quote_expired: 410,
  network_unverified: 412,
  binding_missing: 412,
  binding_stale: 412,
  release_digest_changed: 412,
  body_too_large: 413,
  insufficient_inputs: 422,
  insufficient_collateral: 422,
  evaluation_failed: 422,
  fee_cap_exceeded: 422,
  rate_limited: 429,
  chain_untrusted: 503,
  chain_unavailable: 503,
  chain_stale: 503,
  blueprint_unavailable: 503,
  provider_unavailable: 503,
  /** writeMode is "exits" (only exit actions) or "disabled". */
  writes_paused: 503,
  /** The deployment does not advertise this action. */
  action_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export type ErrorEnvelope = {
  code: ErrorCode;
  message: string;
  requestId: string;
  retryable: boolean;
  recovery: string;
  latestRef?: string;
  txHash?: string;
};

const DEFAULT_RETRYABLE: Partial<Record<ErrorCode, boolean>> = {
  contention: true,
  rate_limited: true,
  chain_unavailable: true,
  chain_stale: true,
  provider_unavailable: true,
  binding_stale: true,
  binding_missing: true,
};

const DEFAULT_RECOVERY: Record<number, string> = {
  400: "Fix the request and send it again.",
  403: "Reload the page from the product origin and try again.",
  404: "Check the identifier.",
  409: "Refresh the current state and choose the action again.",
  410: "This quote expired unused. Build a fresh one.",
  412: "Check the wallet again (Preprod) and refresh the release.",
  413: "Send a smaller request.",
  422: "Adjust inputs or collateral in Lace, then build again.",
  429: "Wait for the time in Retry-After.",
  503: "The chain or service is unavailable or untrusted; writes are paused.",
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly recovery: string;
  readonly latestRef?: string;
  readonly txHash?: string;
  /** Seconds; set for 429 (and optionally 503). */
  readonly retryAfter?: number;

  constructor(
    code: ErrorCode,
    message: string,
    opts: {
      retryable?: boolean;
      recovery?: string;
      latestRef?: string;
      txHash?: string;
      retryAfter?: number;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.retryable = opts.retryable ?? DEFAULT_RETRYABLE[code] ?? false;
    this.recovery = opts.recovery ?? DEFAULT_RECOVERY[this.status] ?? "";
    this.latestRef = opts.latestRef;
    this.txHash = opts.txHash;
    if (code === "rate_limited" && opts.retryAfter === undefined) {
      throw new Error("rate_limited requires retryAfter");
    }
    this.retryAfter = opts.retryAfter === undefined ? undefined : Math.max(1, Math.ceil(opts.retryAfter));
  }

  envelope(requestId: string): ErrorEnvelope {
    const e: ErrorEnvelope = {
      code: this.code,
      message: this.message,
      requestId,
      retryable: this.retryable,
      recovery: this.recovery,
    };
    if (this.latestRef !== undefined) e.latestRef = this.latestRef;
    if (this.txHash !== undefined) e.txHash = this.txHash;
    return e;
  }

  headers(): Record<string, string> {
    return this.retryAfter === undefined ? {} : { "Retry-After": String(this.retryAfter) };
  }
}

/**
 * Anything that is not an ApiError becomes a retryable 503: an adapter threw,
 * so the chain/provider state is unknown. The message is generic so no adapter
 * detail (URLs, keys, addresses) reaches the client.
 */
export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError("provider_unavailable", "A chain or provider dependency failed.");
}
