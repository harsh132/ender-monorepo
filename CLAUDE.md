## Docs

`docs/` has four parts: `summary.md` (what Ender is and its state), `decisions.md` (dated decisions, and why some code looks unusual), `operations.md` (build, test, run) and `research/`. When a change makes one of them wrong, update it in the same commit. Do not add per-feature docs: the code shows the structure.

## SDK rule

`packages/sdk` runs in Hermes (mobile) and in a browser context (the extension's offscreen document). It must not import React, React Native, Expo or `chrome`. Platform code goes behind ports that the SDK defines, and each app gives the adapters.
