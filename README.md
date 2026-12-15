# mcard_wallet

My Cards: one Expo / React Native codebase for the web app, iOS and Android. Plan: `card_protocol/plans/wallet-site-strategic-plan.md` ("Platform approach").

## Layout

| Path | Package | Role |
|---|---|---|
| `packages/core` | `@mcard/core` | Layer 1. Plain TypeScript (`WalletCore`, later `SdkCore`, `MockCore`). Tested in Node. |
| `packages/adapters` | `@mcard/adapters` | Layer 2. One interface per platform concern, with `.web.ts` / `.native.ts` implementations (example: `secure-random`). The native one is a stub for now. |
| `packages/ui` | `@mcard/ui` | Layer 3. React Native components and the theme (`ThemeProvider`, `useTheme`, `Hello`, `TokenTest`). |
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
| `pnpm test` | Core, ui and adapters tests (vitest, Node), including the theme drift test, plus the CSP checker's own tests (`node --test`) |
| `pnpm theme:sync --from <card_protocol checkout>` | Copy tokens from a local card_protocol checkout and pin its commit (see Theme) |
| `pnpm theme:check` | Download the pinned upstream files and fail if the vendored copies differ (needs network) |
| `pnpm fonts:check` | Fail if the committed font files differ from the npm font packages |
| `pnpm check:font-budget` | After `build:web`: first-load web fonts must fit `tokens.font.budgetKB` |
| `pnpm build:web` | `expo export -p web` into `apps/my-cards/dist` (static output), then writes `dist/_headers` (see Web security headers). `MCARD_ENV=prod` picks the prod service addresses. |
| `pnpm check:csp` | Parse `dist/_headers`, fail on unsafe or missing directives, and fail if any exported page has inline script/style the policy does not cover |
| `pnpm check:csp:browser` | The same, then serve `dist` with those exact headers and load pages in headless Chrome: fails on any CSP violation, uncaught error or blank page (needs Chrome; `CHROME_BIN` to point at one) |

Run the app: `pnpm --filter @mcard/my-cards start` (or `web`, `ios`, `android`).

## Theme

All colours, type sizes, spacing and radii come from the visual guide's tokens, never from hardcoded values. `packages/ui/src/theme/tokens.json` and `tokens.generated.ts` are vendored, byte for byte, from `design_briefs/visual_guide/tokens/` in `davidgljay/membership_card_protocol`, at the commit pinned in `tools/theme-source.json`. Do not edit them here.

To change a token:

1. Edit `tokens.json` in card_protocol (`design_briefs/visual_guide/tokens/`).
2. Run `python3 build.py` there (it re-checks contrast and regenerates `theme.ts` and `tokens.css`).
3. Commit and push in card_protocol.
4. Here, run `pnpm theme:sync --from <path to card_protocol checkout>`. It refuses if the tokens folder has uncommitted changes, copies both files and pins the checkout's HEAD commit.
5. Commit the three changed files. CI runs `pnpm theme:check` and fails if the vendored files differ from the pinned commit, and `pnpm test` fails if the generated file disagrees with `tokens.json`.

Fonts: Overpass 400 and 700 and Overpass Mono 400. Family names (`Overpass-Regular`, `Overpass-Bold`, `OverpassMono-Regular`) are one contract across `packages/ui` (`fonts`), the `expo-font` plugin in `apps/my-cards/app.json` (TTFs embedded at build time on iOS and Android) and the `@font-face` rules in `apps/my-cards/app/+html.tsx` (self-hosted woff2, Latin preloaded, Latin Extended by `unicode-range`). The font files are committed (`assets/fonts`, `public/fonts`, SIL OFL text alongside); `pnpm --filter @mcard/my-cards fonts:copy` refreshes them from the npm packages. The `/tokens` route is the token test screen.

## CI (`.github/workflows/ci.yml`)

- `check`: frozen install, typecheck, lint, lint:selftest, `theme:check`, `fonts:check`, core and ui tests, `build:web`, `check:font-budget`.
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

## Web security headers

`pnpm build:web` runs `tools/csp/write-headers.mjs` after `expo export`. It hashes the inline `<script>` and `<style>` elements in the exported HTML and writes `dist/_headers` (Cloudflare Pages format) with a CSP built by `tools/csp/csp-lib.mjs`, plus `Referrer-Policy: no-referrer`, `X-Content-Type-Options`, `X-Frame-Options`, COOP/CORP, HSTS (1 year, no `preload`) and a Permissions-Policy that switches off everything the wallet does not use. Change the policy in `csp-lib.mjs`, never in `dist`.

Policy, and what Expo forces:

- `script-src 'self'` plus one sha256 hash: Expo's one inline script (`globalThis.__EXPO_ROUTER_HYDRATE__=true;`). No `'unsafe-inline'`, no `'unsafe-eval'`. Expo's bundles contain two `eval(` calls (a Node-only `require` guard and the native split-bundle loader); neither ran in headless Chrome, which loads four pages with no violation. If a later Expo upgrade or lazy-loaded route starts to need `'unsafe-eval'`, the check fails; do not add it without finding out why.
- `style-src 'self'` plus four sha256 hashes (our `@font-face` and background rules, the `expo-reset` and `react-native-stylesheet` elements). Hashes are per build and cover every page.
- `style-src-attr 'unsafe-inline'`: the static render writes `style="..."` attributes (react-native-web; hundreds on the kit screens), and hashing each is not workable. An attribute cannot run script, and with `img-src`, `font-src` and `connect-src` closed it cannot send data out. Nothing else may use `'unsafe-inline'`.
- `connect-src 'self'` plus the origins of the service addresses in `packages/core/src/config/environment.ts` (every `*Url` except the login router, which is navigated to, not fetched; the relay also gets `wss://`). A null address adds nothing.
- `form-action https:`: card login answers by form POST to the site's own `response_uri`, so the target is any https site.
- `default-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `frame-src 'none'`, `upgrade-insecure-requests`.

Not yet allowed, add only with a stated reason: `'wasm-unsafe-eval'` (a WebAssembly crypto runtime), broader `connect-src` (see below), `worker-src` blobs.

## Adapters on web

- `incoming-links`: reads the page URL (the login router forwards with `#request_uri=` or `#offer=`) and returns a route from `parseIncomingLink` in core; `consume()` strips the fragment from the address bar and history.
- `instance-lock`: `navigator.locks` with a `localStorage` lease and `BroadcastChannel` fallback; native uses an in-process mutex.
- `error-hooks` plus core's `createErrorReporter`: window `error` and `unhandledrejection` go through `sanitizeError`, which keeps the error type and `file:line` frames and nothing else. No transport is configured (no-op).

Each adapter keeps its logic in a suffix-less `*-core.ts` that takes the browser objects as arguments, so Node tests can run it with fakes; the `.web.ts` file only binds the real globals.
