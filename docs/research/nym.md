# Nym against Nox (2026-12-13)

Nym ([nym.com](https://nym.com/)) has an Anon-RPC worker, `@nymproject/anon-rpc-worker` 0.1.5, for the same harness as Nox (`@anon-rpc/browser-harness`). Its specifier is `0x3aCD9742C68F6d993066Ae25533e09b9e1f60eD0` on Ethereum. The worker runs Nym's `mix-fetch` (5 hops: an entry gateway, 3 mix layers and an exit gateway, with Sphinx packets, cover traffic and a delay at each hop). TLS ends inside the worker.

## Benchmark

Both workers through the engine's `createNox`, in headless Chrome 151, from India. 5 rounds; each round started a new browser, so each boot was cold. Times are medians, with the p90 in brackets.

| Step | Nox | Nym |
|---|---|---|
| Cold boot to ready | 3.9 s (4.0 s) | 12.3 s (35.2 s) |
| First RPC call after boot | 2.4 s (3.4 s) | 20.8 s (22.5 s), 1 of 5 timed out |
| Single `eth_blockNumber`, warm (75 calls) | 1.0–1.2 s (1.6–1.9 s) | 0.9 s (7.8–9.9 s) |
| 10 calls in parallel | 4.1 s | 15.9 s (21.0 s) |
| `eth_getLogs`, about 100 KB reply | 0.7 s | 7.3 s (14.8 s) |
| HTTPS GET, `api.ipify.org` | 1.2 s | 10.4 s |
| HTTPS GET, `github.com/favicon.ico` | 1.1 s | 20.5 s |
| Worker bundle | 1.8 MB | 18.6 MB (6.5 MB gzipped) |

- A warm single call is equal. Nym's slow calls are much slower: 10–24 s, against 4.2 s at most for Nox.
- Nym opens a connection to a new host slowly (10–20 s). This makes its first call and its first GET to each host slow.
- Nym is about 4 times slower for parallel calls and about 10 times slower for a 100 KB reply. A private scan makes many of both.
- Both send any HTTPS request (a GET that is not JSON-RPC too). Nox used 3 exit IPs in 5 runs, which look like AWS addresses. Nym used 5 exit IPs on different hosting providers.

## In the extension

`poc/extension/scripts/e2e-nym.mjs` switches the built POC extension to Nym and back. Nym's worker loads from the extension's files in the sandbox frame (`nox-frame.html`, whose policy already allows it), boots in 11–14 s, and its requests answer.

Not measured: a full private scan through Nym, and the phone.

## Result

Nox stays the default. Nym is a third RPC mode (`nym`) that a user can choose ([decisions.md](../decisions.md), 2026-12-13).
