# mcard_wallet

My Cards: one Expo / React Native codebase for the web app, iOS and Android. Plan: `card_protocol/plans/wallet-site-strategic-plan.md` ("Platform approach").

## Layout

| Path | Package | Role |
|---|---|---|
| `packages/core` | `@mcard/core` | Layer 1. Plain TypeScript (`WalletCore`, later `SdkCore`, `MockCore`). Tested in Node. |
| `packages/adapters` | `@mcard/adapters` | Layer 2. One interface per platform concern, with `.web.ts` / `.native.ts` implementations (example: `secure-random`). The native one is a stub for now. |
| `packages/ui` | `@mcard/ui` | Layer 3. React Native components (`Hello` for now). |
| `apps/my-cards` | `@mcard/my-cards` | Layer 4. Expo shell (expo-router): static web export, iOS and Android builds. |

Packages export their TypeScript source (`main` points at `src/index.ts`); there are no path aliases and no build step for libraries.

## Layer rules (ESLint errors, root `eslint.config.js`)

1. `core` imports no React, React Native, DOM, Expo or `@react-native*` packages, nothing from `@mcard/ui` or `@mcard/adapters`, and uses no `window` / `document` / `navigator` or `Platform`.
2. `ui` and `apps/*` never import a protocol SDK (`*-sdk`, `@*/app-sdk*`, `@*/wallet-sdk*`, `*sdk-providers*`, `*verifier*`). `ui` never imports `@mcard/adapters`; apps may import adapters and core.
3. Platform code lives only in `.web.ts` / `.native.ts` files in `packages/adapters`. `Platform` from `react-native` is blocked in `core` and `ui`, and nothing may import a `.web` / `.native` file by its suffix.

`pnpm lint:selftest` lints the deliberately bad files in `tools/lint-fixtures/` and fails if any of them does not produce an error (plus control files that must stay clean). `pnpm lint` ignores that folder. Each fixture's first line says which rule it expects (`// expect: ...`). If you change a rule, update the fixtures; never loosen a fixture to make it pass.

## Scripts (run from the repo root)

| Script | What it does |
|---|---|
| `pnpm install` | Install (Node 22 via `.nvmrc`, pnpm 9 via `packageManager`) |
| `pnpm typecheck` | `tsc` in every package, strict |
| `pnpm lint` | ESLint, layer rules as errors |
| `pnpm lint:selftest` | Prove the layer rules still fail on bad code |
| `pnpm test` | Core tests (vitest, Node) |
| `pnpm build:web` | `expo export -p web` into `apps/my-cards/dist` (static output) |

Run the app: `pnpm --filter @mcard/my-cards start` (or `web`, `ios`, `android`).

## CI (`.github/workflows/ci.yml`)

- `check`: frozen install, typecheck, lint, lint:selftest, core tests, `build:web`.
- `eas-pr` (pull requests, needs `check`): EAS builds, iOS `simulator` and Android `emulator` profiles, `--non-interactive --no-wait`.
- `eas-main` (push to `main`): `device` profile for iOS and Android (internal distribution).
- `web-preview` (needs `check`): deploys `apps/my-cards/dist` to the Cloudflare Pages project `my-cards-dev` (a branch deploy per PR; production branch `main`). The custom domain `my-dev.membershipcard.io` is attached to that Pages project by David in the Cloudflare dashboard; CI does not touch DNS.

Fork PRs skip the jobs that need secrets.

## Required repository secrets

| Secret | Used by |
|---|---|
| `EXPO_TOKEN` | `eas-pr`, `eas-main` |
| `CLOUDFLARE_API_TOKEN` | `web-preview` (needs Pages edit permission) |
| `CLOUDFLARE_ACCOUNT_ID` | `web-preview` |

Never commit keys. `eas.json` contains no secrets.

## One-off setup still to do by hand

- Run `eas init` in `apps/my-cards` to link the Expo project (this adds `extra.eas.projectId` to `app.json`), and set up iOS / Android credentials in EAS.
- Create the Cloudflare Pages project `my-cards-dev` (or let the first deploy create it) and attach `my-dev.membershipcard.io`.
- Native builds need real icons and splash art; the ones in `apps/my-cards/assets` are Expo placeholders.
