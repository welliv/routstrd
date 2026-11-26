/**
 * Pay per request from a per-key Cashu pocket.
 *
 * In `xcashu` mode the SDK pays each request with a fresh token and puts the
 * provider's change back (`X-Cashu` response header). With `config.pocket`
 * set, those two wallet calls go to a `key proxy` (cdk nwc-policy-cli) instead
 * of the daemon's own wallet:
 *
 *   sendToken(amount)    -> POST /v1/pocket/send    (key rules checked there)
 *   receiveToken(change) -> POST /v1/pocket/receive (back into the same pocket)
 *
 * The proxy enforces the key's rules before any ecash leaves the pocket:
 * revoked / expired, model allow-list (the model is passed from the request
 * via `pocketRequestContext`), per-request cap and budget. routstrd then holds
 * no float of its own: what it can spend is bounded by the pocket, at the mint.
 * Everything else (NWC, status, funding) still uses the daemon wallet.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { InsufficientBalanceError } from "@routstr/sdk";
import { logger } from "../../utils/logger";

/** The model of the request being routed, for the pocket's allow-list. */
export const pocketRequestContext = new AsyncLocalStorage<{ model?: string }>();

export interface PocketAdapterConfig {
  /** Key proxy base URL, e.g. http://127.0.0.1:8090 */
  url: string;
  /** File holding the sk-pocket-… API key (never logged). */
  apiKeyFile?: string;
  /** Or the key itself (prefer apiKeyFile). */
  apiKey?: string;
}

/** A refusal from the pocket, with the proxy's OpenAI-style code. */
export class PocketRefusalError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "PocketRefusalError";
  }
}

type WalletAdapterLike = {
  getBalances(): Promise<Record<string, number>>;
  getMintUnits(): Record<string, "sat" | "msat">;
  getActiveMintUrl(): string | null;
  sendToken(
    mintUrl: string,
    amount: number,
    p2pkPubkey?: string,
    persistToken?: (token: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<string>;
  receiveToken(token: string): Promise<{
    success: boolean;
    amount: number;
    unit: "sat" | "msat";
    message?: string;
  }>;
};

export function resolvePocketApiKey(config: PocketAdapterConfig): string {
  const key = config.apiKeyFile
    ? readFileSync(config.apiKeyFile, "utf8").trim()
    : (config.apiKey ?? "").trim();
  if (!key) throw new Error("pocket: set pocket.apiKeyFile (or pocket.apiKey) in config");
  return key;
}

/**
 * Wrap `base` so the SDK's payment calls use the pocket. Primes the mint URL
 * and balance once; a proxy that is down at startup is retried on use.
 */
export async function createPocketWalletAdapter<T extends WalletAdapterLike>(
  base: T,
  config: PocketAdapterConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const apiKey = resolvePocketApiKey(config);
  const root = config.url.replace(/\/+$/, "");
  let mintUrl: string | null = null;

  async function call(path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    const response = await fetchImpl(`${root}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const json: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new PocketRefusalError(
        json?.error?.message ?? `pocket proxy returned ${response.status}`,
        response.status,
        json?.error?.code ?? "pocket_error",
      );
    }
    return json;
  }

  async function getBalances(): Promise<Record<string, number>> {
    // Inside a request, ask for the model too: a key rule (allow-list,
    // per-request cap, revoked, expired) then fails with the key's own
    // reason instead of the SDK's generic "insufficient balance".
    const model = pocketRequestContext.getStore()?.model;
    const info = await call(model ? `/v1/pocket?model=${encodeURIComponent(model)}` : "/v1/pocket");
    mintUrl = info.mint_url ?? mintUrl;
    if (info.refusal) {
      throw new PocketRefusalError(info.refusal.message, info.refusal.status, info.refusal.code);
    }
    return mintUrl ? { [mintUrl]: Number(info.spendable_sat ?? info.balance_sat ?? 0) } : {};
  }

  try {
    await getBalances();
    logger.log(`[pocket] paying per request from pocket via ${root} (mint ${mintUrl})`);
  } catch (error) {
    logger.error("[pocket] key proxy not reachable yet:", (error as Error).message);
  }

  return {
    ...base,
    getBalances,
    getMintUnits: () => (mintUrl ? { [mintUrl]: "sat" as const } : {}),
    getActiveMintUrl: () => mintUrl,
    async sendToken(
      _mintUrl: string,
      amount: number,
      p2pkPubkey?: string,
      persistToken?: (token: string) => Promise<void>,
      signal?: AbortSignal,
    ): Promise<string> {
      if (p2pkPubkey) throw new Error("pocket: P2PK-locked sends are not supported");
      const model = pocketRequestContext.getStore()?.model;
      let out: any;
      try {
        out = await call("/v1/pocket/send", { amount_sat: Math.ceil(amount), model }, signal);
      } catch (error) {
        if (error instanceof PocketRefusalError && error.code === "budget_exhausted") {
          // The SDK maps this to a 402 with a balance message for the client.
          throw new InsufficientBalanceError(Math.ceil(amount), 0);
        }
        throw error;
      }
      if (persistToken) await persistToken(out.token);
      return out.token;
    },
    async receiveToken(token: string) {
      try {
        const out = await call("/v1/pocket/receive", { token });
        return {
          success: Boolean(out.received_sat > 0 || out.parked),
          amount: Number(out.received_sat ?? 0),
          unit: "sat" as const,
          message: out.parked ? "parked by the pocket proxy; it retries" : undefined,
        };
      } catch (error) {
        const message = (error as Error).message;
        logger.error("[pocket] receive failed:", message);
        return { success: false, amount: 0, unit: "sat" as const, message };
      }
    },
  };
}
