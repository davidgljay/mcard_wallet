#!/usr/bin/env bash
# Builds the SDK packages from a local checkout of membership_card_protocol and
# packs them into ./vendor (gitignored). The npm packages are stale (last
# publish 2026-08-10), so the spike consumes local builds. Switch the
# package.json deps to the npm `next` dist-tag once publishing works (step 1.9).
#
#   MCP_REPO=/path/to/membership_card_protocol bash scripts/build-sdk-tarballs.sh
set -euo pipefail
MCP_REPO="${MCP_REPO:-/home/user/mcp-1.10}"
OUT="$(cd "$(dirname "$0")/.." && pwd)/vendor"
mkdir -p "$OUT"
echo "building from $MCP_REPO @ $(git -C "$MCP_REPO" rev-parse --short HEAD)"
for p in membership_card_verifier/packages/verifier \
         membership_card_verifier/packages/verifier-ipfs-provider \
         app-sdk/packages/app-sdk \
         sdk-providers-web/packages/sdk-providers-web \
         wallet-sdk/packages/wallet-sdk; do
  (cd "$MCP_REPO/$p" && npx tsc --project tsconfig.json && npm pack --pack-destination "$OUT")
done
ls -la "$OUT"
