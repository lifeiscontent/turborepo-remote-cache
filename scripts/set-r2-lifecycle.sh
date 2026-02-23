#!/usr/bin/env bash
set -euo pipefail

BUCKET="${1:-${R2_BUCKET:-turbo-remote-cache}}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
ABORT_MULTIPART_DAYS="${ABORT_MULTIPART_DAYS:-7}"
RULE_ID="${RULE_ID:-turbo-cache-retention}"
PREFIX="${PREFIX:-artifacts/}"
JURISDICTION="${JURISDICTION:-}"

if ! [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || [[ "$RETENTION_DAYS" -lt 1 ]]; then
  echo "RETENTION_DAYS must be a positive integer (current: $RETENTION_DAYS)" >&2
  exit 1
fi

if ! [[ "$ABORT_MULTIPART_DAYS" =~ ^[0-9]+$ ]] || [[ "$ABORT_MULTIPART_DAYS" -lt 1 ]]; then
  echo "ABORT_MULTIPART_DAYS must be a positive integer (current: $ABORT_MULTIPART_DAYS)" >&2
  exit 1
fi

args_jurisdiction=()
if [[ -n "$JURISDICTION" ]]; then
  args_jurisdiction+=(--jurisdiction "$JURISDICTION")
fi

echo "Applying lifecycle rule to bucket '$BUCKET' (prefix '$PREFIX')."
echo "Retention: $RETENTION_DAYS days, abort multipart after: $ABORT_MULTIPART_DAYS days."

# Keep this idempotent: remove the existing rule id if it exists.
npx wrangler r2 bucket lifecycle remove "$BUCKET" --id "$RULE_ID" "${args_jurisdiction[@]}" >/dev/null 2>&1 || true

npx wrangler r2 bucket lifecycle add "$BUCKET" "$RULE_ID" "$PREFIX" \
  --expire-days "$RETENTION_DAYS" \
  --abort-multipart-days "$ABORT_MULTIPART_DAYS" \
  "${args_jurisdiction[@]}" \
  --force

echo
echo "Current lifecycle rules:"
npx wrangler r2 bucket lifecycle list "$BUCKET" "${args_jurisdiction[@]}"
