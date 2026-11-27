# routstrd per-key pockets (fork notes)

This branch makes routstrd's `xcashu` mode (shown as "coming soon" upstream) pay **each request** from a per-key Cashu pocket instead of the daemon's shared wallet.

- **What changed** (`74cc2fc`, ~290 lines): `mode: "xcashu"` is selectable; with `pocket: { url, apiKeyFile }` in config, a WalletAdapter (`src/daemon/wallet/pocket-adapter.ts`) sends the SDK's `sendToken`/`receiveToken` to a local key proxy (`/v1/pocket/send|receive`). The proxy enforces the key's budget, model list, per-request cap and expiry, and the key's own refusal (401/402/403) is passed through. routstrd holds no float, so revoking the key stops spending at once.
- **The other half** (the key proxy and pockets) lives in cdk: [welliv/cdk `per-key-pockets`](https://github.com/welliv/cdk/tree/per-key-pockets), write-up in [`docs/nwc-policy/PER-KEY-POCKETS.md`](https://github.com/welliv/cdk/blob/per-key-pockets/docs/nwc-policy/PER-KEY-POCKETS.md).
- **Tested:** signet only (Mutinynet mint, test sats, stub LLM behind a real routstr-core), Hermes Agent → routstrd → pocket. Pocket 200 → 188 over 4 chats; routstrd's own wallet unchanged. 3 adapter tests; daemon tests and `tsc` pass. The `xcashu` path *without* a pocket (daemon wallet) is untested.
- **Status:** prototype for discussion, not reviewed, not for real funds.

**License:** upstream routstrd has no LICENSE file. The changes on this branch by welliv are offered under the MIT License.
