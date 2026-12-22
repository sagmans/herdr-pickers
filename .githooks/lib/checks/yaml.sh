#!/usr/bin/env bash
# Generic check: yamllint on staged YAML files. Copied from the shared hook
# template.
# Broken indentation, duplicate keys, and unquoted truthy values silently
# corrupt CI workflows, rule definitions, and tool configs.
# Lints staged blobs in a temporary tree, never the dirty worktree, using
# lib/yamllint.yml unless tracked .yamllint* overrides exist with a written
# "# reason" comment above each rule and zero anchors/aliases/includes.
# Nothing staged: exits after one git call, without needing the binary.

set -euo pipefail

lib_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source-path=SCRIPTDIR source=../tools.sh
. "$lib_dir/tools.sh"
# shellcheck source-path=SCRIPTDIR source=../staged.sh
. "$lib_dir/staged.sh"

CHECK=yamllint
LINTER=yamllint
LINTER_MIN_VERSION=1.38.0
INSTALL_HINT='install yamllint (https://yamllint.readthedocs.io/), e.g. mise use -g yamllint or brew install yamllint'
YAML_PATHSPECS=(':(icase)*.yml' ':(icase)*.yaml')
YAML_CONFIG_NAMES=' .yamllint .yamllint.yml .yamllint.yaml '
CONFIG_PATHSPEC='*.yamllint*'
BASE_CONFIG_NAME=yamllint.yml
ROOT_CONFIG_FILE=.yamllint.yml

: "${PROJECT_HOOK_INDEX_FILE:?yaml.sh: run from the pre-commit hook}"

# Skip pnpm-lock.yaml: machine-generated dependency lockfiles are audited by
# deps.sh and routinely use non-standard formatting.
is_skipped_yaml() {
	local lower
	lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
	case "$lower" in
	pnpm-lock.yaml | */pnpm-lock.yaml) return 0 ;;
	*) return 1 ;;
	esac
}

collect_staged_files is_skipped_yaml "${YAML_PATHSPECS[@]}"
[ "${#STAGED_FILES[@]}" -gt 0 ] || exit 0

require_tool "$CHECK" "$LINTER" "$LINTER_MIN_VERSION" "$INSTALL_HINT" "$LINTER" --version

top="$(cd "$(git rev-parse --show-toplevel)" && pwd -P)"
cd "$top"

collect_staged_configs "$CHECK" YAML "$YAML_CONFIG_NAMES" "$CONFIG_PATHSPEC"
if [ "${#STAGED_ROOT_CONFIGS[@]}" -gt 1 ]; then
	echo >&2 "❌ Commit rejected: multiple root yamllint configs exist (${STAGED_ROOT_CONFIGS[*]}); keep one"
	exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hook-yaml.XXXXXX")"
# Only the mktemp directory this run created, never a computed parent.
# shellcheck disable=SC2329  # invoked via EXIT trap
cleanup() {
	case "$tmp" in
	*/hook-yaml.*) rm -rf -- "$tmp" ;;
	esac
}
trap cleanup EXIT

checkout_staged_tree "$tmp"

# Validate every tracked .yamllint* config before running yamllint.
yaml_config_violations() {
	awk -v indirection="$YAML_INDIRECTION_RE" '
		function indent_of(line) { match(line, /^ */); return RLENGTH }
		/^[[:space:]]*$/ { reason = 0; next }
		/^[[:space:]]*#/ { reason = ($0 ~ /^[[:space:]]*#[[:space:]]*[^[:space:]]/); next }
		/^---[[:space:]]*(#.*)?$/ || /^\.\.\.[[:space:]]*(#.*)?$/ { reason = 0; next }
		$0 ~ indirection { printf "line %d: anchors, aliases and merge keys are not allowed\n", NR; reason = 0; next }
		{
			ind = indent_of($0)
			if (ind == 0) {
				in_rules = 0
				in_ignore_list = 0
				in_ignore_scalar = 0
				if ($0 !~ /^(extends|rules|ignore|ignore-from-file|yaml-files|locale):([[:space:]]|$)/) {
					printf "line %d: top-level key must be an unquoted allowed yamllint setting\n", NR
					reason = 0; next
				}
				if ($0 ~ /^extends:[[:space:]]*/) {
					val = $0
					sub(/^extends:[[:space:]]*/, "", val)
					sub(/[[:space:]]*#.*$/, "", val)
					gsub(/["\047[:space:]]/, "", val)
					if (val != "default" && val != ".githooks/lib/yamllint.yml") {
						printf "line %d: extends must be default or .githooks/lib/yamllint.yml (got %s)\n", NR, val
					}
				} else if ($0 ~ /^rules:[[:space:]]*(#.*)?$/) {
					in_rules = 1
					rules_child = 0
				} else if ($0 ~ /^rules:/) {
					printf "line %d: write rules: as a block-style mapping\n", NR
				} else if ($0 ~ /^(ignore|ignore-from-file):/) {
					if (!reason) printf "line %d: %s requires a # reason comment on the line above\n", NR, $1
					if ($0 ~ /^ignore:[[:space:]]*\|[+-]?[[:space:]]*(#.*)?$/) in_ignore_scalar = 1
					else if ($0 ~ /^ignore:[[:space:]]*(#.*)?$/) in_ignore_list = 1
				} else {
					if (!reason) printf "line %d: setting requires a # reason comment on the line above\n", NR
				}
			} else if (in_rules) {
				if (!rules_child) rules_child = ind
				if (ind < rules_child) {
					printf "line %d: unexpected indentation under rules:\n", NR
				} else if (ind == rules_child) {
					if ($0 !~ /^ *[A-Za-z0-9_-]+:[[:space:]]*/) {
						printf "line %d: write each rule as a block-style key\n", NR
					} else if (!reason) {
						name = $0; sub(/^ */, "", name); sub(/:.*/, "", name)
						printf "line %d: rule %s needs a # reason comment on the line above\n", NR, name
					}
				}
			} else if (in_ignore_list && !reason && $0 !~ /^[[:space:]]*#/) {
				printf "line %d: ignore entry needs a # reason comment on the line above\n", NR
			} else if (in_ignore_scalar) {
				# Patterns inside a literal block scalar already carry the parent ignore: reason.
			}
			reason = 0
		}
	' "$1"
}

for cfg in ${STAGED_CONFIGS[@]+"${STAGED_CONFIGS[@]}"}; do
	problems="$(yaml_config_violations "$STAGED_TREE/$cfg")"
	if [ -n "$problems" ]; then
		echo >&2 "❌ Commit rejected — $cfg relaxes yamllint without a reason or uses disallowed syntax:"
		printf '%s\n' "$problems" | sed 's/^/   /' >&2
		exit 1
	fi
done

prepare_staged_base_config "$top" "$lib_dir" "$BASE_CONFIG_NAME" "$tmp" "$STAGED_TREE" \
	yaml_config_violations "relaxes yamllint without a reason or uses disallowed syntax:"
if [ "${#STAGED_ROOT_CONFIGS[@]}" -eq 0 ]; then
	cp "$STAGED_BASE_SRC" "$STAGED_TREE/$ROOT_CONFIG_FILE"
fi

args=()
for path in "${STAGED_FILES[@]}"; do
	args+=("./$path")
done
if ! report="$(cd "$STAGED_TREE" && MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$STAGED_TREE" "$LINTER" --strict -- "${args[@]}" 2>&1)"; then
	echo >&2 "❌ Commit rejected — yamllint failed on the staged YAML files:"
	printf '%s\n' "$report" | sed 's/^/   /' >&2
	echo >&2 "   Fix: correct the lines above, then restage. To adjust a rule, extend"
	echo >&2 "   .githooks/lib/yamllint.yml in a root .yamllint.yml with a # reason above each rule."
	exit 1
fi
