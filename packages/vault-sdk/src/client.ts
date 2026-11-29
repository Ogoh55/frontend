/**
 * Thin vault client over `fetch` with an injectable transport.
 *
 * Auth: the caller supplies the bearer token through `getToken`. The SDK
 * neither stores nor logs it. Browser apps that use the BFF session model
 * can omit `getToken` and point `baseUrl` at the BFF prefix; the cookie
 * is sent with `credentials: "same-origin"`.
 */

import { httpError, timeoutError, VaultSdkError } from "./errors";
import type { DepositResult, VaultDetail, VaultSummary, WithdrawResult } from "./types";
import {
  assertAmountPrecision,
  parseDepositResult,
  parseVaultDetail,
  parseVaultSummaries,
  parseWithdrawResult,
} from "./validate";

/** Per-request time budget. Covers the response body read as well as the headers. */
export const DEFAULT_VAULT_TIMEOUT_MS = 10_000;

export interface VaultTransportRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Aborted when the request times out; custom transports should forward it to their I/O. */
  signal?: AbortSignal;
}

export interface VaultTransportResponse {
  status: number;
  /** HTTP status text, used in error messages when the body has no `message`. */
  statusText?: string;
  /** Parsed JSON body, or `undefined` when the body is empty or not JSON. */
  body: unknown;
  /** Raw `Content-Type` header of the response, when the transport can observe it. */
  contentType?: string;
}

export type VaultTransport = (request: VaultTransportRequest) => Promise<VaultTransportResponse>;

export interface VaultClientOptions {
  /** Origin or path prefix that serves `/api/v1/vaults`, without a trailing slash. */
  baseUrl: string;
  /** Returns the bearer token for a request. Called per request; never cached by the SDK. */
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Replaces the default fetch transport, e.g. with a fake in unit tests or the e2e mock backend. */
  transport?: VaultTransport;
  /** Per-request timeout in milliseconds. Defaults to `DEFAULT_VAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export interface VaultClient {
  listVaults(): Promise<VaultSummary[]>;
  /** Resolves `null` when the vault does not exist. */
  getVault(id: string): Promise<VaultDetail | null>;
  deposit(id: string, amount: number): Promise<DepositResult>;
  withdraw(id: string, shares: number): Promise<WithdrawResult>;
}

const BODY_SNIPPET_LIMIT = 120;

function snippet(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > BODY_SNIPPET_LIMIT ? `${trimmed.slice(0, BODY_SNIPPET_LIMIT)}…` : trimmed;
}

function parseJson(text: string, status: number): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new VaultSdkError("validation", `Vault API returned a non-JSON body (HTTP ${status}): ${snippet(text)}`, {
      status,
      cause,
    });
  }
}

/**
 * Parse Retry-After header (RFC 7231 section 7.1.3).
 * Returns the delay in milliseconds, or null if the header is absent or unparseable.
 * Capped at 30 seconds.
 */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  
  const header_trimmed = header.trim();
  
  // Try parsing as delay-seconds (non-negative integer)
  const seconds = parseInt(header_trimmed, 10);
  if (!isNaN(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  
  // Try parsing as HTTP-date (RFC 7231 section 7.1.1)
  const date = new Date(header_trimmed);
  if (!isNaN(date.getTime())) {
    const delayMs = date.getTime() - Date.now();
    if (delayMs > 0) {
      return Math.min(delayMs, 30_000);
    }
  }
  
  return null;
}

const defaultTransport: VaultTransport = async ({ method, url, headers, body }) => {
  let attempt = 0;
  const maxAttempts = 3;
  
  while (attempt < maxAttempts) {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const text = await res.text();
    
    // Handle 429 with Retry-After
    if (res.status === 429 && attempt < maxAttempts - 1) {
      const retryAfterHeader = res.headers.get("Retry-After");
      const delayMs = parseRetryAfter(retryAfterHeader);
      if (delayMs !== null && delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        attempt++;
        continue;
      }
    }
    
    return { status: res.status, body: text ? parseJson(text) : undefined };
  }
  
  // Should not reach here, but return 429 as fallback
  return { status: 429, body: undefined };
};

function errorField(body: unknown, field: "code" | "message"): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

/** Statuses that are worth retrying for a GET: the backend or a proxy in front of it hiccuped. */
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

/** Waits before the first and second retry. At most two retries, so a caller is never blocked long. */
const RETRY_DELAYS_MS = [100, 300];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function assertPositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new VaultSdkError("validation", `${name} must be a positive finite number`);
  }
}

export function createVaultClient(options: VaultClientOptions): VaultClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const transport = options.transport ?? defaultTransport;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VAULT_TIMEOUT_MS;
  assertPositive(timeoutMs, "timeoutMs");

  async function send(method: "GET" | "POST", path: string, body?: unknown) {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const token = await options.getToken?.();
    if (token) headers.authorization = `Bearer ${token}`;
    // Only GETs are retried: the SDK cannot know whether a POST was applied, so a write is sent once.
    // Each attempt is a fresh transport call, so a per-request timeout applies to every attempt separately.
    const maxRetries = method === "GET" ? RETRY_DELAYS_MS.length : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await transport({ method, url: `${baseUrl}${path}`, headers, body });
        if (attempt < maxRetries && RETRYABLE_STATUSES.has(res.status)) {
          await sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        return res;
      } catch (cause) {
        // A network error before any response is retried like a 5xx; 4xx responses never reach here.
        if (attempt < maxRetries) {
          await sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw new VaultSdkError("transport", "Vault API request could not be completed", { cause });
      }
    }
  }

  function checked(res: VaultTransportResponse): unknown {
    if (res.contentType !== undefined && !isJsonContentType(res.contentType)) {
      throw new VaultSdkError(
        "http",
        `Vault API returned a non-JSON response (HTTP ${res.status}, content-type ${res.contentType})`,
        { status: res.status },
      );
    }
    if (res.status < 200 || res.status > 299) throw httpError(res.status, errorCode(res.body));
    return res.body;
  }

  const vaultPath = (id: string) => {
    if (!id) throw new VaultSdkError("validation", "vault id must be a non-empty string");
    return `/api/v1/vaults/${encodeURIComponent(id)}`;
  };

  return {
    async listVaults() {
      return parseVaultSummaries(checked(await send("GET", "/api/v1/vaults")), "VaultSummary[]");
    },

    async getVault(id) {
      const res = await send("GET", vaultPath(id));
      if (res.status === 404) return null;
      return parseVaultDetail(checked(res), "VaultDetail");
    },

    async deposit(id, amount) {
      assertPositive(amount, "amount");
      assertAmountPrecision(amount, "amount");
      const res = await send("POST", `${vaultPath(id)}/deposit`, { amount });
      return parseDepositResult(checked(res), "DepositResult");
    },

    async withdraw(id, shares) {
      assertPositive(shares, "shares");
      assertAmountPrecision(shares, "shares");
      const res = await send("POST", `${vaultPath(id)}/withdraw`, { shares });
      return parseWithdrawResult(checked(res), "WithdrawResult");
    },
  };
}
