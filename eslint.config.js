// Layer rules for the My Cards monorepo (strategic plan, "Platform approach").
//
//   core     : no React / React Native / DOM / Expo / platform code, no UI or adapter imports
//   ui, apps : never import a protocol SDK; ui never imports adapters directly
//   platform : `.web.ts` / `.native.ts` files live only in packages/adapters and are never imported by suffix
//
// `tools/lint-fixtures/*` mirror the scopes below (core, ui, apps, adapters) so `pnpm lint:selftest`
// can prove that each rule still bites. They are ignored by the normal `pnpm lint`.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const fx = "tools/lint-fixtures";
const scope = (dir, pkgGlob) => [`${pkgGlob}/**/*.{ts,tsx,js,jsx,mjs,cjs}`, `${fx}/${dir}/**/*.{ts,tsx,js,jsx,mjs,cjs}`];

const CORE = scope("core", "packages/core");
const UI = scope("ui", "packages/ui");
const APPS = scope("apps", "apps/*");
const ADAPTERS = scope("adapters", "packages/adapters");

const ERR = "error";

// Protocol SDK packages. Only `core` (SdkCore) and `adapters` (SDK providers) may import these.
const sdkPatterns = [
  "*-sdk",
  "*-sdk/*",
  "@*/app-sdk*",
  "@*/wallet-sdk*",
  "*sdk-providers*",
  "*verifier*",
].map((p) => ({
  group: [p],
  message: "Protocol SDKs may only be imported from packages/core or packages/adapters.",
}));

// Platform files are picked by the bundler from the bare name; never import one by its suffix.
const suffixPattern = {
  regex: "\\.(web|native)(\\.[cm]?[jt]sx?)?$",
  message: "Do not import .web / .native files by suffix. Import the bare name and let the bundler choose.",
};

const adaptersPattern = {
  group: ["@mcard/adapters", "@mcard/adapters/*"],
  message: "@mcard/adapters may only be imported by apps (the shell). ui and core must not import it.",
};

const platformSyntax = [
  {
    selector: "MemberExpression[object.name='Platform']",
    message: "Platform checks belong only in .web.ts / .native.ts files in packages/adapters.",
  },
  {
    selector: "MemberExpression[property.name='Platform']",
    message: "Platform checks belong only in .web.ts / .native.ts files in packages/adapters.",
  },
];

const platformImport = {
  name: "react-native",
  importNames: ["Platform"],
  message: "Platform checks belong only in .web.ts / .native.ts files in packages/adapters.",
};

const coreForbiddenImports = [
  "react",
  "react/*",
  "react-dom",
  "react-dom/*",
  "react-native",
  "react-native-*",
  "react-native/*",
  "expo",
  "expo/*",
  "expo-*",
  "@react-native",
  "@react-native/*",
  "@react-native-*",
  "@react-native-*/*",
  "@expo/*",
].map((p) => ({ group: [p], message: "packages/core must stay plain TypeScript: no React, React Native, DOM or Expo imports." }));

export default tseslint.config(
  // spikes/ holds throwaway experiments (step 0.1) outside the pnpm workspace; they don't ship and don't follow the layer rules.
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.expo/**", `${fx}/**`, "spikes/**"] },

  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: { ...globals.es2022 } } },

  // Node-side config and tooling files.
  {
    files: ["*.config.{js,cjs,mjs}", "apps/*/*.config.{js,cjs,mjs}", "apps/*/scripts/**/*.mjs", "tools/**/*.mjs"],
    languageOptions: { globals: { ...globals.node } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },

  // Everywhere: no importing platform files by suffix.
  {
    files: ["**/*.{ts,tsx,js,jsx,mjs,cjs}", `${fx}/**/*.{ts,tsx}`],
    rules: { "no-restricted-imports": [ERR, { patterns: [suffixPattern] }] },
  },

  // Layer 1: core
  {
    files: CORE,
    rules: {
      "no-restricted-imports": [ERR, { patterns: [...coreForbiddenImports, adaptersPattern, { group: ["@mcard/ui", "@mcard/ui/*"], message: "core must not import ui." }, suffixPattern] }],
      "no-restricted-globals": [
        ERR,
        { name: "window", message: "core runs in Node too: no DOM globals." },
        { name: "document", message: "core runs in Node too: no DOM globals." },
        { name: "navigator", message: "core runs in Node too: no DOM globals." },
      ],
      "no-restricted-syntax": [ERR, ...platformSyntax],
    },
  },

  // Layer 3: ui
  {
    files: UI,
    rules: {
      "no-restricted-imports": [
        ERR,
        {
          paths: [platformImport, { name: "@mcard/core/mock", message: "ui may import types from @mcard/core, never the mock. Only the app shell creates a MockCore." }],
          patterns: [...sdkPatterns, adaptersPattern, suffixPattern, { group: ["@mcard/core/mock/*", "**/core/src/mock", "**/core/src/mock/*"], message: "ui must not import the mock core. Only the app shell creates a MockCore." }],
        },
      ],
      "no-restricted-syntax": [ERR, ...platformSyntax],
    },
  },

  // Layer 4: apps (may import core and adapters, never SDKs)
  {
    files: APPS,
    rules: {
      "no-restricted-imports": [ERR, { patterns: [...sdkPatterns, suffixPattern] }],
    },
  },

  // Layer 2: adapters keep only the suffix rule (inherited from the "Everywhere" block).
  { files: ADAPTERS, rules: {} },
);
