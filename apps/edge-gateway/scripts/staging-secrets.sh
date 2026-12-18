#!/usr/bin/env bash
# Sets the three secrets the staging gateway needs, each to a fresh random value made on this machine.
# The values are piped straight into Wrangler: they are never printed, written to a file, or shown to anyone.
# They are staging-only. Nothing here reads or changes a production secret.
#
# Usage (from apps/edge-gateway, after `node scripts/staging-config.mjs`):  bash scripts/staging-secrets.sh
# Running it again replaces all three, which signs everyone out of staging and is otherwise harmless.
set -euo pipefail
cd "$(dirname "$0")/.."

CONFIG=wrangler.staging.jsonc
if [ ! -f "$CONFIG" ]; then
  echo "staging-secrets: $CONFIG is missing. Run: node scripts/staging-config.mjs" >&2
  exit 1
fi
if ! grep -q '"name": "gitvise-edge-gateway-staging"' "$CONFIG"; then
  echo "staging-secrets: $CONFIG is not the staging gateway's config. Refusing to set secrets." >&2
  exit 1
fi

put() {
  # stdin carries the value; Wrangler reads it without echoing.
  npx wrangler secret put "$1" --config "$CONFIG" >/dev/null
  echo "staging-secrets: set $1"
}

openssl rand -hex 32 | put SESSION_SECRET
openssl rand -hex 32 | put INTERNAL_GATEWAY_SECRET
# Base64 DER PKCS#8 Ed25519 private key, the form apps/api expects for signing audit records.
openssl genpkey -algorithm ed25519 -outform DER | openssl base64 -A | put AUDIT_SIGNING_KEY
echo "staging-secrets: done. Deploy with: node scripts/deploy-cloudflare.mjs --env staging (from the gitvise repo)"
