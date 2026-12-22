#!/usr/bin/env bash
# Generic check: copy-paste duplication with jscpd. Copied from the shared hook
# template.
# Duplicated blocks drift independently when bugs or security fixes land in
# only one copy.
# Usage: duplication.sh <tip-sha> <rev-list args...> (called by lib/checks/push.sh)
# Runs when range_changed_paths touches parsed source files (same language set
# as complexity.sh excluding hook templates and semgrep negative fixtures) or
# .jscpd-thresholds. Exports regular tracked source files at $tip into a clean
# temp tree and runs jscpd offline with lib/jscpd.json.
# A tracked .jscpd-thresholds may set threshold= (0..100) paired with a
# threshold_reason= line explaining why.

set -euo pipefail

lib_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source-path=SCRIPTDIR source=../tools.sh
. "$lib_dir/tools.sh"

CHECK=duplication
SCANNER=jscpd
SCANNER_MIN_VERSION=5.4.3
INSTALL_HINT='install jscpd (https://github.com/kucherenko/jscpd), e.g. mise use -g npm:jscpd or npm i -g jscpd'
BASE_CONFIG="$lib_dir/jscpd.json"
DEFAULT_THRESHOLD=0
OVERRIDE_FILE=.jscpd-thresholds
OVERRIDE_KEYS=' threshold '
REGULAR_MODES=' 100644 100755 '

tip="${1:?usage: duplication.sh <tip-sha> <rev-list args...>}"
shift

is_excluded_path() {
	local lower
	lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
	case "$lower" in
	.githooks/* | templates/githooks/* | templates/scripts/setup-hooks | \
		skills/project-git-hooks/assets/* | tests/semgrep/*)
		return 0
		;;
	*) return 1 ;;
	esac
}

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hook-duplication.XXXXXX")"
# Only the mktemp directory this run created, never a computed parent.
# shellcheck disable=SC2329  # invoked via EXIT trap
cleanup() {
	case "$tmp" in
	*/hook-duplication.*) rm -rf -- "$tmp" ;;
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
	if [ "$path" = "$OVERRIDE_FILE" ]; then
		triggered=1
		break
	fi
	is_excluded_path "$path" && continue
	if has_extension "${path##*/}" "$SCANNED_EXTENSIONS"; then
		triggered=1
		break
	fi
done <"$tmp/paths"
[ "$triggered" -eq 1 ] || exit 0

files=()
while IFS= read -r -d '' entry; do
	mode="${entry%% *}"
	path="${entry#*$'\t'}"
	[[ "$REGULAR_MODES" == *" $mode "* ]] || continue
	is_excluded_path "$path" && continue
	has_extension "${path##*/}" "$SCANNED_EXTENSIONS" || continue
	files+=("$path")
done < <(git ls-tree -r -z "$tip")
[ "${#files[@]}" -gt 0 ] || exit 0

require_tool "$CHECK" "$SCANNER" "$SCANNER_MIN_VERSION" "$INSTALL_HINT" "$SCANNER" --version

threshold="$DEFAULT_THRESHOLD"
set_jscpd_threshold() {
	local _key="$1" value="$2" ov_file="$3" lineno="$4"
	if ! [[ "$value" =~ ^([0-9]|[1-9][0-9]|100)(\.[0-9]+)?$ ]]; then
		echo >&2 "❌ Push rejected: $ov_file:$lineno: threshold must be a number from 0 to 100"
		exit 1
	fi
	if awk -v v="$value" 'BEGIN { exit (v + 0 > 100) ? 0 : 1 }'; then
		echo >&2 "❌ Push rejected: $ov_file:$lineno: threshold must be at most 100"
		exit 1
	fi
	threshold="$value"
}
load_reasoned_kv_file "$tip" "$OVERRIDE_FILE" "$OVERRIDE_KEYS" \
	'unknown setting; allowed: threshold and threshold_reason' \
	'<why this repo needs another threshold>' set_jscpd_threshold

tree="$tmp/tree"
GIT_INDEX_FILE="$tmp/index" git read-tree "$tip"
export_tip_lower_files "$CHECK" "$tmp/index" "$tree" "${files[@]}"

# When threshold is effectively 0, --exit-code 1 ensures even tiny percentages
# (< 0.05%) still fail rather than rounding down to 0.0%.
extra_args=(--threshold "$threshold")
if awk -v t="$threshold" 'BEGIN { exit (t + 0 == 0) ? 0 : 1 }'; then
	extra_args+=(--exit-code 1)
fi

echo "pre-push: $SCANNER (threshold <= ${threshold}%)"
if ! report="$(cd "$tree" && MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$tree" "$SCANNER" --no-gitignore --no-tips --config "$BASE_CONFIG" "${extra_args[@]}" . 2>&1)"; then
	echo >&2 "❌ Push rejected: code duplication exceeded ${threshold}% at ${tip:0:12}:"
	printf '%s\n' "$report" | sed 's/^/   /' >&2
	exit 1
fi
