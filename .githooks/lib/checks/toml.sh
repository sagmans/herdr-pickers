#!/usr/bin/env bash
# Generic check: taplo syntax lint and formatting check on staged TOML files.
# Copied from the shared hook template.
# Broken TOML or formatting drift silently breaks tool configs (mise, ruff,
# stylua, Cargo). Lints staged blobs strictly offline (--no-schema) in a
# temporary tree using lib/taplo.toml unless a tracked .taplo.toml/taplo.toml
# override carries a written "# reason" comment above every rule/setting.
# Nothing staged: exits after one git call, without needing the binary.

set -euo pipefail

lib_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source-path=SCRIPTDIR source=../tools.sh
. "$lib_dir/tools.sh"
# shellcheck source-path=SCRIPTDIR source=../staged.sh
. "$lib_dir/staged.sh"

CHECK=taplo
LINTER=taplo
LINTER_MIN_VERSION=0.10.0
INSTALL_HINT='install taplo (https://taplo.tamasfe.dev/), e.g. mise use -g taplo or brew install taplo'
TOML_PATHSPECS=(':(icase)*.toml')
TOML_CONFIG_NAMES=' .taplo.toml taplo.toml '
CONFIG_PATHSPEC='*taplo.toml'
BASE_CONFIG_NAME=taplo.toml

: "${PROJECT_HOOK_INDEX_FILE:?toml.sh: run from the pre-commit hook}"

collect_staged_files '' "${TOML_PATHSPECS[@]}"
[ "${#STAGED_FILES[@]}" -gt 0 ] || exit 0

require_tool "$CHECK" "$LINTER" "$LINTER_MIN_VERSION" "$INSTALL_HINT" "$LINTER" --version

top="$(cd "$(git rev-parse --show-toplevel)" && pwd -P)"
cd "$top"

collect_staged_configs "$CHECK" TOML "$TOML_CONFIG_NAMES" "$CONFIG_PATHSPEC"
if [ "${#STAGED_ROOT_CONFIGS[@]}" -gt 1 ]; then
	echo >&2 "❌ Commit rejected: multiple root taplo configs exist (${STAGED_ROOT_CONFIGS[*]}); keep one"
	exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hook-toml.XXXXXX")"
# Only the mktemp directory this run created, never a computed parent.
# shellcheck disable=SC2329  # invoked via EXIT trap
cleanup() {
	case "$tmp" in
	*/hook-toml.*) rm -rf -- "$tmp" ;;
	esac
}
trap cleanup EXIT

checkout_staged_tree "$tmp"

# Require a # reason comment directly above every rule/setting override and
# block schema/catalog keys so offline checks cannot be weakened.
toml_config_violations() {
	awk '
		/^[[:space:]]*$/ { reason = 0; next }
		/^[[:space:]]*#/ { reason = ($0 ~ /^[[:space:]]*#[[:space:]]*[^[:space:]]/); next }
		/^[[:space:]]*\[\[?[[:space:]]*(schema|catalog)([[:space:].\]]|$)/ {
			printf "line %d: schema/catalog settings are not allowed in offline hooks\n", NR
			reason = 0; next
		}
		/^[[:space:]]*\[\[[[:space:]]*rule[[:space:]]*\]\]/ {
			if (!reason) printf "line %d: [[rule]] requires a # reason comment on the line above\n", NR
			reason = 0; next
		}
		/^[[:space:]]*\[/ { reason = 0; next }
		/^[[:space:]]*(schema|catalog)[[:space:]]*([.=]|$)/ {
			printf "line %d: schema/catalog settings are not allowed in offline hooks\n", NR
			reason = 0; next
		}
		{
			if (!in_array && !reason) printf "line %d: setting requires a # reason comment on the line above\n", NR
			# Track multi-line array literals so individual array elements in
			# include/exclude lists carry or follow the key-level reason.
			opens = gsub(/\[/, "[", $0)
			closes = gsub(/\]/, "]", $0)
			if (in_array) {
				if (closes > opens) in_array = 0
			} else if (opens > closes) {
				in_array = 1
			}
			reason = 0
		}
	' "$1"
}

for cfg in ${STAGED_CONFIGS[@]+"${STAGED_CONFIGS[@]}"}; do
	problems="$(toml_config_violations "$STAGED_TREE/$cfg")"
	if [ -n "$problems" ]; then
		echo >&2 "❌ Commit rejected — $cfg configures taplo without a reason or uses disallowed settings:"
		printf '%s\n' "$problems" | sed 's/^/   /' >&2
		exit 1
	fi
done

prepare_staged_base_config "$top" "$lib_dir" "$BASE_CONFIG_NAME" "$tmp" "$STAGED_TREE" \
	toml_config_violations "configures taplo without a reason or uses disallowed settings:"

active_config="$STAGED_BASE_SRC"
if [ "${#STAGED_ROOT_CONFIGS[@]}" -eq 1 ]; then
	active_config="$STAGED_TREE/${STAGED_ROOT_CONFIGS[0]}"
fi

args=()
for path in "${STAGED_FILES[@]}"; do
	args+=("./$path")
done

status=0
if ! check_out="$(cd "$STAGED_TREE" && RUST_LOG=warn MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$STAGED_TREE" "$LINTER" check --no-auto-config --no-schema --config "$active_config" -- "${args[@]}" 2>&1)"; then
	echo >&2 "❌ Commit rejected — taplo check failed on the staged TOML files:"
	printf '%s\n' "$check_out" | { grep -v '^[[:space:]]*INFO ' || true; } | sed 's/^/   /' >&2
	status=1
fi
if ! fmt_out="$(cd "$STAGED_TREE" && RUST_LOG=warn MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$STAGED_TREE" "$LINTER" fmt --no-auto-config --check --config "$active_config" -- "${args[@]}" 2>&1)"; then
	echo >&2 "❌ Commit rejected — taplo fmt --check failed on the staged TOML files:"
	printf '%s\n' "$fmt_out" | { grep -v '^[[:space:]]*INFO ' || true; } | sed 's/^/   /' >&2
	echo >&2 "   Fix: run 'taplo fmt --config <config> <files...>' and restage."
	status=1
fi
exit "$status"
