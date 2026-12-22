#!/usr/bin/env bash
# Generic check: Python SAST with bandit. Copied from the shared hook template.
# Python code injection, unsafe subprocess/eval/pickle usage, hardcoded secrets,
# and weak crypto pass generic syntax checks unless a Python-specific AST
# security scanner inspects the tree.
# Usage: python-sast.sh <tip-sha> <rev-list args...> (called by lib/checks/push.sh)
# Runs when range_changed_paths touches *.py (excluding hook templates and
# semgrep negative fixtures) or .bandit. Exports regular tracked *.py files at
# $tip, splitting test files (B101 skipped only on tests) from production code,
# and validates any tracked .bandit config for written "# reason" comments.
# Fails closed on any Low/Medium/High finding or skipped/unparsed Python file.

set -euo pipefail

lib_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source-path=SCRIPTDIR source=../tools.sh
. "$lib_dir/tools.sh"

CHECK=python-sast
SCANNER=bandit
SCANNER_MIN_VERSION=1.9.4
INSTALL_HINT='install bandit (https://bandit.readthedocs.io/), e.g. mise use -g pipx:bandit or uv tool install bandit'
CONFIG_FILE=.bandit
REGULAR_MODES=' 100644 100755 '

tip="${1:?usage: python-sast.sh <tip-sha> <rev-list args...>}"
shift

is_excluded_py() {
	local lower
	lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
	case "$lower" in
	.githooks/* | templates/githooks/* | skills/project-git-hooks/assets/githooks/* | tests/semgrep/*)
		return 0
		;;
	*) return 1 ;;
	esac
}

is_test_py() {
	local lower base
	lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
	base="${lower##*/}"
	case "/$lower" in
	*/test_*.py | *_test.py | */tests/*) return 0 ;;
	*)
		case "$base" in
		test_*.py | *_test.py) return 0 ;;
		*) return 1 ;;
		esac
		;;
	esac
}

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hook-python-sast.XXXXXX")"
# Only the mktemp directory this run created, never a computed parent.
cleanup() {
	case "$tmp" in
	*/hook-python-sast.*) rm -rf -- "$tmp" ;;
	esac
}
trap cleanup EXIT

if ! range_changed_paths "$@" >"$tmp/paths"; then
	echo >&2 "❌ $CHECK: cannot list the paths changed by the push (try git fetch)"
	exit 1
fi

triggered=0
while IFS= read -r -d '' path; do
	[ -n "$path" ] || continue
	if [ "$path" = "$CONFIG_FILE" ]; then
		triggered=1
		break
	fi
	is_excluded_py "$path" && continue
	if has_extension "${path##*/}" ' py '; then
		triggered=1
		break
	fi
done <"$tmp/paths"
[ "$triggered" -eq 1 ] || exit 0

prod_files=()
test_files=()
while IFS= read -r -d '' entry; do
	mode="${entry%% *}"
	path="${entry#*$'\t'}"
	[[ "$REGULAR_MODES" == *" $mode "* ]] || continue
	is_excluded_py "$path" && continue
	has_extension "${path##*/}" ' py ' || continue
	if is_test_py "$path"; then
		test_files+=("$path")
	else
		prod_files+=("$path")
	fi
done < <(git ls-tree -r -z "$tip")
[ "${#prod_files[@]}" -gt 0 ] || [ "${#test_files[@]}" -gt 0 ] || exit 0

require_tool "$CHECK" "$SCANNER" "$SCANNER_MIN_VERSION" "$INSTALL_HINT" "$SCANNER" --version

ini_args=()
ini_skips=''
if cfg_entry="$(git ls-tree -z "$tip" -- "$CONFIG_FILE")" && [ -n "$cfg_entry" ]; then
	cfg_mode="${cfg_entry%% *}"
	if [[ "$REGULAR_MODES" != *" $cfg_mode "* ]]; then
		echo >&2 "❌ Push rejected: $CONFIG_FILE at ${tip:0:12} is not a regular file (mode $cfg_mode)"
		exit 1
	fi
	git cat-file blob "$tip:$CONFIG_FILE" >"$tmp/$CONFIG_FILE"
	problems="$(awk '
		/^[[:space:]]*$/ { reason = 0; next }
		/^[[:space:]]*[#;]/ { reason = ($0 ~ /^[[:space:]]*[#;][[:space:]]*[^[:space:]]/); next }
		/^[[:space:]]*\[bandit\][[:space:]]*([#;].*)?$/ { in_bandit = 1; reason = 0; next }
		/^[[:space:]]*\[/ { printf "line %d: only [bandit] section is allowed\n", NR; in_bandit = 0; reason = 0; next }
		{
			if (!in_bandit) {
				printf "line %d: setting outside [bandit] section\n", NR
			} else if ($0 !~ /^[[:space:]]*(skips|exclude)[[:space:]]*[:=]/) {
				printf "line %d: only skips and exclude are allowed in .bandit\n", NR
			} else if (!reason) {
				printf "line %d: setting requires a # reason comment on the line above\n", NR
			}
			reason = 0
		}
	' "$tmp/$CONFIG_FILE")"
	if [ -n "$problems" ]; then
		echo >&2 "❌ Push rejected: $CONFIG_FILE at ${tip:0:12} configures bandit without a reason or uses disallowed settings:"
		printf '%s\n' "$problems" | sed 's/^/   /' >&2
		exit 1
	fi
	ini_skips="$(awk -F'[:=]' '/^[[:space:]]*skips[[:space:]]*[:=]/ { v=$2; sub(/[[:space:]]*[#;].*$/, "", v); gsub(/[[:space:]]/, "", v); print v }' "$tmp/$CONFIG_FILE" | paste -sd, -)"
	ini_args=(--ini "$tmp/$CONFIG_FILE")
fi

GIT_INDEX_FILE="$tmp/index" git read-tree "$tip"

if [ "${#prod_files[@]}" -gt 0 ]; then
	export_tip_lower_files "$CHECK" "$tmp/index" "$tmp/prod" "${prod_files[@]}"
fi
if [ "${#test_files[@]}" -gt 0 ]; then
	export_tip_lower_files "$CHECK" "$tmp/index" "$tmp/tests" "${test_files[@]}"
fi

# Passing -s on CLI overrides .bandit skips, so merge B101 with any INI skips
# when scanning test files.
test_skips='B101'
if [ -n "$ini_skips" ]; then
	test_skips="B101,$ini_skips"
fi

run_bandit_dir() {
	local label="$1" dir="$2"
	shift 2
	local out="$tmp/out-$label" rc=0
	echo "pre-push: $SCANNER ($label)"
	(cd "$dir" && MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$dir" "$SCANNER" -r --severity-level all --confidence-level all ${ini_args[@]+"${ini_args[@]}"} "$@" .) >"$out" 2>&1 || rc=$?
	if [ "$rc" -ne 0 ] || grep -Eq 'Files skipped \([1-9][0-9]*\):|Test in comment:|Total lines skipped \(#nosec\):[[:space:]]*[1-9]' "$out"; then
		cat "$out" >&2
		return 1
	fi
}

status=0
if [ "${#prod_files[@]}" -gt 0 ]; then
	run_bandit_dir prod "$tmp/prod" || status=1
fi
if [ "${#test_files[@]}" -gt 0 ]; then
	run_bandit_dir tests "$tmp/tests" -s "$test_skips" || status=1
fi
if [ "$status" -ne 0 ]; then
	echo >&2 "❌ Push rejected: Python security scan (bandit) found issues, unparseable files, or blanket/invalid #nosec at ${tip:0:12}"
	exit 1
fi
