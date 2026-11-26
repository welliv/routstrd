import { describe, expect, test } from "bun:test";
import { InsufficientBalanceError } from "@routstr/sdk";
import {
  createPocketWalletAdapter,
  pocketRequestContext,
  PocketRefusalError,
} from "./pocket-adapter";

type Received = { success: boolean; amount: number; unit: "sat" | "msat"; message?: string };
const base = {
  getBalances: async (): Promise<Record<string, number>> => ({ "https://daemon.mint": 999 }),
  getMintUnits: (): Record<string, "sat" | "msat"> => ({ "https://daemon.mint": "sat" }),
  getActiveMintUrl: (): string | null => "https://daemon.mint",
  sendToken: async (..._args: unknown[]): Promise<string> => "daemon-token",
  receiveToken: async (_token: string): Promise<Received> => ({ success: true, amount: 1, unit: "sat" }),
  fundFromNWC: async () => ({ success: true }),
};

function fakeProxy(handler: (path: string, body: any, search: string) => [number, any]) {
  const calls: Array<{ path: string; body: any; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const { pathname: path, search } = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body, auth: new Headers(init.headers).get("authorization") });
    const [status, json] = handler(path, body, search);
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const info = { mint_url: "https://pocket.mint", balance_sat: 40, spendable_sat: 70 };

describe("pocket wallet adapter", () => {
  test("balances, sends and change go to the pocket; the rest stays on the daemon wallet", async () => {
    const { calls, fetchImpl } = fakeProxy((path) => {
      if (path === "/v1/pocket") return [200, info];
      if (path === "/v1/pocket/send") return [200, { token: "cashuB-pocket", amount_sat: 46 }];
      return [200, { received_sat: 43, parked: false }];
    });
    const adapter = await createPocketWalletAdapter(base, { url: "http://proxy/", apiKey: "sk-pocket-x" }, fetchImpl);
    expect(adapter.getActiveMintUrl()).toBe("https://pocket.mint");
    expect(await adapter.getBalances()).toEqual({ "https://pocket.mint": 70 });
    const token = await pocketRequestContext.run({ model: "gpt-4o-mini" }, () =>
      adapter.sendToken("https://pocket.mint", 44.2),
    );
    expect(token).toBe("cashuB-pocket");
    const send = calls.find((c) => c.path === "/v1/pocket/send")!;
    expect(send.body).toEqual({ amount_sat: 45, model: "gpt-4o-mini" });
    expect(send.auth).toBe("Bearer sk-pocket-x");
    expect(await adapter.receiveToken("cashuB-change")).toEqual({
      success: true, amount: 43, unit: "sat", message: undefined,
    });
    expect(adapter.fundFromNWC).toBe(base.fundFromNWC);
  });

  test("refusals surface with the proxy's code; an empty budget is an SDK balance error", async () => {
    let refusal: [number, any] = [403, { error: { code: "model_not_allowed", message: "pocket key 'b': model 'x' is not allowed" } }];
    const { fetchImpl } = fakeProxy((path) => (path === "/v1/pocket" ? [200, info] : refusal));
    const adapter = await createPocketWalletAdapter(base, { url: "http://proxy", apiKey: "k" }, fetchImpl);
    const denied = await adapter.sendToken("m", 10).catch((e) => e);
    expect(denied).toBeInstanceOf(PocketRefusalError);
    expect(denied.code).toBe("model_not_allowed");
    expect(denied.message).toContain("not allowed");
    refusal = [402, { error: { code: "budget_exhausted", message: "budget used up" } }];
    expect(await adapter.sendToken("m", 10).catch((e) => e)).toBeInstanceOf(InsufficientBalanceError);
    refusal = [401, { error: { code: "key_revoked", message: "revoked" } }];
    expect((await adapter.receiveToken("t")).success).toBe(false);
  });

  test("a key rule refuses before the SDK's balance check, with the key's reason", async () => {
    const { fetchImpl } = fakeProxy((_path, _body, search) =>
      search === "?model=gpt-4o"
        ? [200, { ...info, refusal: { status: 403, code: "model_not_allowed", message: "pocket key 'b': model 'gpt-4o' is not allowed for this key (allowed: gpt-4o-mini). No ecash was spent" } }]
        : [200, { ...info, price_sat: 45 }],
    );
    const adapter = await createPocketWalletAdapter(base, { url: "http://proxy", apiKey: "k" }, fetchImpl);
    const denied = await pocketRequestContext
      .run({ model: "gpt-4o" }, () => adapter.getBalances())
      .catch((e) => e);
    expect(denied).toBeInstanceOf(PocketRefusalError);
    expect(denied.status).toBe(403);
    expect(denied.message).toContain("not allowed");
    expect(await pocketRequestContext.run({ model: "gpt-4o-mini" }, () => adapter.getBalances())).toEqual({
      "https://pocket.mint": 70,
    });
  });
});
