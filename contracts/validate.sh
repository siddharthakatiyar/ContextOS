#!/usr/bin/env bash
# Validate the context-pack contract examples.
#
# Every file in examples/valid/ must satisfy contracts/context-pack.v1.json and
# every file in examples/invalid/ must fail it. Exits non-zero on any mismatch.
#
# The repository does not vendor a JSON Schema validator, so this script uses
# ajv-cli 5 through npx. It needs network access the first time; afterwards npm
# serves it from its cache. ContextOS's own test suite is unaffected.
#
#   contracts/validate.sh
#
# If a pinned ajv is ever added to devDependencies, replace the AJV array with
# `node_modules/.bin/ajv`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCHEMA="$ROOT/context-pack.v1.json"
AJV=(npx --yes ajv-cli@5)

failures=0
checked=0

for file in "$ROOT"/examples/valid/*.json; do
  checked=$((checked + 1))
  if output=$("${AJV[@]}" validate --spec=draft2020 -s "$SCHEMA" -d "$file" 2>&1); then
    echo "PASS  valid   $(basename "$file")"
  else
    echo "FAIL  valid   $(basename "$file")"
    echo "$output" | sed 's/^/      /'
    failures=$((failures + 1))
  fi
done

for file in "$ROOT"/examples/invalid/*.json; do
  checked=$((checked + 1))
  if output=$("${AJV[@]}" test --spec=draft2020 -s "$SCHEMA" -d "$file" --invalid 2>&1); then
    echo "PASS  invalid $(basename "$file")"
  else
    echo "FAIL  invalid $(basename "$file") was accepted or the schema errored"
    echo "$output" | sed 's/^/      /'
    failures=$((failures + 1))
  fi
done

echo
if [ "$failures" -ne 0 ]; then
  echo "$failures failure(s) across $checked examples" >&2
  exit 1
fi
echo "$checked examples validated: all valid examples pass, all invalid examples fail."
