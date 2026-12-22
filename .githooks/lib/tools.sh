#!/usr/bin/env bash
# shellcheck shell=bash
# Shared helpers for the generic checks that call an external scanner
# (markdownlint-cli2, yamllint, taplo, actionlint, zizmor, osv-scanner,
# semgrep, bandit, lizard, jscpd). Copied from the shared hook template.
# Every such check must fail closed in the same way: a missing or too old
# binary blocks with an install hint, because a scan that did not run is not
# a scan that passed. Keeping that logic here stops each check from growing
# its own slightly different copy.

# require_tool <check> <binary> <min-version> <install-hint> <version-cmd...>
# Fail unless <binary> is on PATH and its version (the first dotted number in
# the output of <version-cmd>) is at least <min-version>. Old releases miss
# rules or flags the checks rely on, so they cannot be trusted to pass.
require_tool() {
	local check="$1" binary="$2" min="$3" hint="$4" out version
	shift 4
	if ! command -v "$binary" >/dev/null 2>&1; then
		echo >&2 "❌ $check: $binary not found; $hint"
		return 1
	fi
	# Some tools print their version with a non-zero status (for example
	# markdownlint-cli2 --help), so only the text is judged.
	out="$("$@" 2>&1 || true)"
	if ! [[ "$out" =~ ([0-9]+(\.[0-9]+)+) ]]; then
		echo >&2 "❌ $check: cannot read the $binary version from '$*'"
		return 1
	fi
	version="${BASH_REMATCH[1]}"
	if ! version_ge "$version" "$min"; then
		echo >&2 "❌ $check: $binary $version is older than the minimum $min; $hint"
		return 1
	fi
}

# has_extension <file-name> <list> -- true when the extension of the name is
# in the space-padded list, in any letter case. Tools on Windows and macOS
# often write .JS or .PY, and a file skipped for its case is code no scanner
# saw. Leaves the caller's nocasematch setting as it was.
has_extension() {
	local name="$1" list="$2" was=0 rc=1
	[[ "$name" == *.* ]] || return 1
	shopt -q nocasematch && was=1
	shopt -s nocasematch
	[[ "$list" == *" ${name##*.} "* ]] && rc=0
	[ "$was" -eq 1 ] || shopt -u nocasematch
	return "$rc"
}

# lower_extension <file-name> -- print its extension in lower case. Scanners
# pick a file's language from its extension, case-sensitively, so a copy
# handed to them needs the lower-case form.
lower_extension() {
	printf '%s' "${1##*.}" | LC_ALL=C tr '[:upper:]' '[:lower:]'
}

# version_ge <a> <b> -- true when dotted version <a> >= <b>. Pure bash, because
# `sort -V` is missing from some BSD and busybox builds. The dot separator is
# scoped to each `read`, so it cannot change word splitting elsewhere. A
# failed split (the here-string could not be set up) counts as too old: an
# empty <b> would pass every version, and the callers must fail closed.
version_ge() {
	local i
	local -a a b
	IFS=. read -r -a a <<<"$1" || return 1
	IFS=. read -r -a b <<<"$2" || return 1
	for ((i = 0; i < ${#a[@]} || i < ${#b[@]}; i++)); do
		if ((10#${a[i]:-0} > 10#${b[i]:-0})); then return 0; fi
		if ((10#${a[i]:-0} < 10#${b[i]:-0})); then return 1; fi
	done
	return 0
}

# range_changed_paths <rev-list args...>
# Print, NUL-separated and once each, every path that a commit in the range
# adds, changes or deletes; readers skip the one empty entry that the blank
# log format leaves. pre-push checks use it to skip a scan when the push does
# not touch what the scanner looks at. NUL, because a path may hold any byte
# but NUL. Callers run with pipefail, so a git failure is not an empty list.
# A merge is compared with its first parent: git log shows no paths for a
# merge by default, so a file added only while resolving it would skip every
# scan.
range_changed_paths() {
	git log --format= --name-only --no-renames --diff-merges=first-parent -z "$@" | LC_ALL=C sort -zu
}

# range_touches <glob>... -- <rev-list args...>
# Return 0 when a commit in the range adds, changes or deletes a path that
# matches one of the globs, 1 when none does, 2 when git fails (callers must
# block on 2). Globs match "/<path>", so "*/go.mod" finds go.mod at any depth
# and "/.github/workflows/*" only at the top.
range_touches() {
	local globs=() list path glob rc=1
	while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
		globs+=("$1")
		shift
	done
	shift
	list="$(mktemp "${TMPDIR:-/tmp}/hook-paths.XXXXXX")" || return 2
	if range_changed_paths "$@" >"$list"; then
		while IFS= read -r -d '' path; do
			[ -n "$path" ] || continue
			for glob in "${globs[@]}"; do
				# shellcheck disable=SC2053  # the glob must match as a pattern
				if [[ "/$path" == $glob ]]; then
					rc=0
					break 2
				fi
			done
		done <"$list"
	else
		rc=2
	fi
	# Only the mktemp file this call created.
	case "$list" in
	*/hook-paths.*) rm -f -- "$list" ;;
	esac
	return "$rc"
}

# YAML anchors, aliases, and merge keys that could smuggle unreviewed settings
# past line-oriented config validators (shared by yaml.sh and workflows.sh).
# shellcheck disable=SC2034  # sourced by check scripts
YAML_INDIRECTION_RE='(^|[[:space:]:,[{-])[&*][A-Za-z0-9_]|<<[[:space:]]*:'

# File extensions parsed by code-level pre-push scanners (shared by
# complexity.sh and duplication.sh).
# shellcheck disable=SC2034  # sourced by check scripts
SCANNED_EXTENSIONS=' c h cc cpp cxx hh hpp hxx m mm java cs js jsx mjs cjs ts tsx py rb php swift scala go lua rs kt kts sol erl zig vue pl pm r gd f90 f95 f03 '

# load_reasoned_kv_file <tip> <override_file> <allowed_keys> <unknown_hint> <reason_hint> <value_cb>
# Read a tracked regular `key=value` / `key_reason=<why>` override file from
# <tip>, invoke `<value_cb> <key> <value> <override_file> <lineno>` per value,
# and fail closed if the override is a symlink, contains unknown keys, or lacks
# a non-blank `<key>_reason` line.
# shellcheck disable=SC2329  # Sourced by pre-push check scripts.
load_reasoned_kv_file() {
	local tip="$1" override_file="$2" allowed_keys="$3" unknown_hint="$4" reason_hint="$5" value_cb="$6"
	local entry ov_mode reasons=' ' values=' ' lineno=0 line key value
	if ! entry="$(git ls-tree -z "$tip" -- "$override_file")" || [ -z "$entry" ]; then
		return 0
	fi
	ov_mode="${entry%% *}"
	case " $ov_mode " in
	' 100644 ' | ' 100755 ') ;;
	*)
		echo >&2 "❌ Push rejected: $override_file at ${tip:0:12} is not a regular file (mode $ov_mode)"
		exit 1
		;;
	esac
	while IFS= read -r line || [ -n "$line" ]; do
		lineno=$((lineno + 1))
		[[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
		if ! [[ "$line" =~ ^([a-z]+)(_reason)?=(.*)$ ]] || [[ "$allowed_keys" != *" ${BASH_REMATCH[1]} "* ]]; then
			echo >&2 "❌ Push rejected: $override_file:$lineno: $unknown_hint"
			exit 1
		fi
		key="${BASH_REMATCH[1]}"
		value="${BASH_REMATCH[3]}"
		if [ -n "${BASH_REMATCH[2]}" ]; then
			[[ "$value" =~ [^[:space:]] ]] && reasons+="$key "
			continue
		fi
		"$value_cb" "$key" "$value" "$override_file" "$lineno"
		values+="$key "
	done < <(git cat-file blob "$tip:$override_file")
	for key in $values; do
		if [[ "$reasons" != *" $key "* ]]; then
			echo >&2 "❌ Push rejected: $override_file sets $key without a reason"
			echo >&2 "   Fix: add a line ${key}_reason=${reason_hint}."
			exit 1
		fi
	done
}

# export_tip_lower_files <check> <index_file> <dest_dir> <files...>
# Check out <files...> from <index_file> into <dest_dir> and rename uppercase
# extensions to lowercase (refusing case collisions).
# shellcheck disable=SC2329  # Sourced by pre-push check scripts.
export_tip_lower_files() {
	local check="$1" index_file="$2" dest="$3" path name lower
	shift 3
	[ "$#" -gt 0 ] || return 0
	mkdir -p "$dest"
	printf '%s\0' "$@" | GIT_INDEX_FILE="$index_file" git checkout-index -f -z --stdin --prefix="$dest/"
	for path in "$@"; do
		name="${path##*/}"
		lower="$(lower_extension "$name")"
		[ "${name##*.}" != "$lower" ] || continue
		if [ -e "$dest/$path.$lower" ]; then
			echo >&2 "❌ $check: cannot scan $path: $path.$lower exists too; rename one of them"
			exit 1
		fi
		mv -- "$dest/$path" "$dest/$path.$lower"
	done
}
