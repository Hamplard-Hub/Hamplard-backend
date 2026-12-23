#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# check-secret-fallbacks.sh
#
# Fails CI when any TypeScript source file contains a config.get / configService.get
# call whose key ends in SECRET, KEY, or TOKEN and passes a non-empty string as
# the default value.
#
# Pattern matched:
#   config.get<...>('SOME_SECRET_KEY', 'any literal string')
#   config.get('SOME_TOKEN',           "any literal string")
#
# Lines marked with the annotation "nosec: dev fallback" are intentional
# development-only placeholders and are exempt from this check.
# Those lines must also be guarded by a production environment check in code.
# ---------------------------------------------------------------------------

set -euo pipefail

SEARCH_DIR="${1:-src}"

# Regex explanation:
#   config(?:Service)?\.get       -- config.get or configService.get
#   <[^>]*>                       -- optional generic type parameter
#   \(                            -- open paren
#   ['"][^'"]*(?:SECRET|KEY|TOKEN)[^'"]*['"]  -- key containing SECRET/KEY/TOKEN
#   ,\s*['"][^'"]+['"]            -- comma followed by a non-empty string literal default
# The nosec marker exempts deliberately allowed development-only placeholders.
PATTERN="config(?:Service)?\.get(?:<[^>]*>)?\(['\"][^'\"]*(?:SECRET|KEY|TOKEN)[^'\"]*['\"],\s*['\"][^'\"]+['\"]"

echo "Scanning $SEARCH_DIR for secret fallbacks..."

VIOLATIONS=$(grep -rn --include="*.ts" -P "$PATTERN" "$SEARCH_DIR" \
  | grep -v "nosec: dev fallback" \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo ""
  echo "ERROR: config.get() calls with literal string defaults found for SECRET/KEY/TOKEN variables."
  echo "Remove the literal default and use getOrThrow(), or add an explicit environment check."
  echo "If this is a development-only fallback that is guarded against production use,"
  echo "append '// nosec: dev fallback' to the offending line and confirm it is protected"
  echo "by a NODE_ENV !== 'production' guard."
  echo ""
  echo "$VIOLATIONS"
  echo ""
  exit 1
fi

echo "No secret fallbacks found. ✓"
exit 0
