#!/bin/sh
# shellcheck disable=SC3043  # `local` is supported by every sh we target
# Helpers for a repo's own checks in .githooks/<hook>.d/. Copied from the shared
# hook template so the repo needs nothing outside itself.
# The hook runner (lib/run-local.sh) exports HOOK_HELPERS with this path and,
# where relevant, PROJECT_HOOK_INDEX_FILE (pre-commit) and HOOK_STDIN_FILE
# (pre-push). Source it from a .d script:
#   . "${HOOK_HELPERS:?run from .githooks (scripts/setup-hooks)}"
# POSIX sh plus `local`, so it works with bash 3.2, dash, zsh and macOS sh.

# Run git against the index being committed. `commit -a`, `commit <paths>`
# and `--only` use a temporary index, so this follows the one git chose.
#   staged_git diff --cached --check
staged_git() {
	: "${PROJECT_HOOK_INDEX_FILE:?staged_git: pre-commit only}"
	GIT_INDEX_FILE=$PROJECT_HOOK_INDEX_FILE git "$@"
}

# True when the object ID is all zeros: git's "no object" in pre-push ref
# lines (a deletion, or a ref the remote does not have yet). Any length, so a
# SHA-256 repository (64 hex characters) is handled like a SHA-1 one (40).
#   is_null_oid "$local_sha" && continue
is_null_oid() {
	case "$1" in
	'' | *[!0]*) return 1 ;;
	esac
	return 0
}

# Object ID lengths in hex: SHA-1 and SHA-256 repositories.
OID_HEX_LENGTHS=' 40 64 '

# True when $1 is a valid lowercase hex object ID (SHA-1 or SHA-256), so parsed
# remote output and pre-push ref lines cannot smuggle non-OID tokens.
is_oid() {
	case "$1" in
	'' | *[!0-9a-f]*) return 1 ;;
	esac
	case "$OID_HEX_LENGTHS" in
	*" ${#1} "*) return 0 ;;
	esac
	return 1
}

# True when <local-sha> and <remote-sha> are valid OIDs of matching hash length.
# Shared by lib/checks/push.sh and pushed_shas so both reject malformed lines.
is_valid_ref_oids() {
	is_oid "$1" && is_oid "$2" && [ "${#1}" = "${#2}" ]
}

# True when $1 can safely name a remote-tracking namespace under refs/remotes/.
# Bare URLs, paths, globs, spaces and traversal components (`..`) fail here, so
# tracking lookups and `--remotes=` filters never match another remote or split
# into stray git arguments.
is_remote_ref_name() {
	[ -n "$1" ] || return 1
	git check-ref-format "refs/remotes/$1/HEAD" >/dev/null 2>&1
}

# Resolve <remote> [push-url] into two outputs for this shell:
#   PUSH_TARGET          - argument for `git ls-remote` (<remote> when the push
#                          destination matches its fetch URL so per-remote
#                          uploadpack/proxy/vcs config applies, else the URL)
#   PUSH_TRACKING_REMOTE - <remote> when refs/remotes/<remote>/* describe the
#                          push destination, else empty (deny by default for
#                          unconfigured names, bare paths, and split push URLs)
resolve_push_target() {
	local remote url fetch_url push_url
	remote=$1
	url=${2:-}
	PUSH_TARGET=${url:-$remote}
	PUSH_TRACKING_REMOTE=''
	is_remote_ref_name "$remote" || return 0
	git config --get-all "remote.$remote.url" >/dev/null 2>&1 || return 0
	fetch_url=$(git ls-remote --get-url -- "$remote" 2>/dev/null) || return 0
	if [ -n "$url" ]; then
		if [ "$fetch_url" = "$url" ]; then
			PUSH_TARGET=$remote
			PUSH_TRACKING_REMOTE=$remote
		fi
		return 0
	fi
	if push_url=$(git config --get "remote.$remote.pushurl" 2>/dev/null); then
		if [ "$push_url" != "$fetch_url" ]; then
			PUSH_TARGET=$push_url
			return 0
		fi
	fi
	PUSH_TARGET=$remote
	PUSH_TRACKING_REMOTE=$remote
	return 0
}

# Load the process-tree timeout watchdog beside helpers.sh across hook runs and
# standalone POSIX sh test invocations without relying on bash-only variables.
if ! command -v run_step >/dev/null 2>&1; then
	_helpers_dir=''
	if [ -n "${HOOK_WATCHDOG:-}" ] && [ -f "$HOOK_WATCHDOG" ]; then
		_helpers_dir=$(dirname -- "$HOOK_WATCHDOG")
	elif [ -n "${HOOK_HELPERS:-}" ]; then
		_helpers_dir=$(dirname -- "$HOOK_HELPERS")
	elif [ -n "${BASH_SOURCE:-}" ]; then
		_helpers_dir=$(dirname -- "$BASH_SOURCE")
	elif [ -f ".githooks/lib/watchdog.sh" ]; then
		_helpers_dir=".githooks/lib"
	elif [ -f "templates/githooks/lib/watchdog.sh" ]; then
		_helpers_dir="templates/githooks/lib"
	else
		_helpers_top=$(git rev-parse --show-toplevel 2>/dev/null || true)
		if [ -n "$_helpers_top" ] && [ -f "$_helpers_top/.githooks/lib/watchdog.sh" ]; then
			_helpers_dir="$_helpers_top/.githooks/lib"
		fi
	fi
	if [ -n "$_helpers_dir" ] && [ -f "$_helpers_dir/watchdog.sh" ]; then
		# shellcheck source-path=SCRIPTDIR source=watchdog.sh
		. "$_helpers_dir/watchdog.sh"
	else
		echo "helpers.sh: cannot locate watchdog.sh (export HOOK_HELPERS or HOOK_WATCHDOG)" >&2
		return 1
	fi
	unset _helpers_dir _helpers_top
fi

# Limit for one read of the remote's default branch. It is a small request, and
# a hang here means that the push cannot reach the remote at all.
PUSH_BASE_READ_TIMEOUT_SECONDS=30

# `git ls-remote` for run_step: its errors stay quiet, because a remote that
# answers with an error only sends push_base_for_target to its fallback, while
# run_step still prints a timeout.
ls_remote_quiet() {
	git ls-remote "$@" 2>/dev/null
}

# Query <target> for its default-branch tip SHA (HEAD, else refs/heads/main).
# A clean empty answer returns nothing without consulting local tracking refs.
# On a non-timeout error, falls back to refs/remotes/<tracking-remote>/{HEAD,main}
# when <tracking-remote> is non-empty. Exits 124 on timeout (step name omits the
# target URL to avoid leaking credentials).
#   push_base_for_target <target> [tracking-remote]
push_base_for_target() {
	local target tracking_remote answer sha candidate rc
	target=$1
	tracking_remote=${2:-}
	[ -n "$target" ] || return 0
	rc=0
	answer=$(run_step "read the default branch of the remote" "$PUSH_BASE_READ_TIMEOUT_SECONDS" \
		ls_remote_quiet -- "$target" HEAD refs/heads/main) || rc=$?
	[ "$rc" -ne "$TIMEOUT_EXIT_STATUS" ] || return "$rc"
	if [ "$rc" -eq 0 ]; then
		# Heredoc avoids SIGPIPE under pipefail from an early-exiting reader.
		# Compare against "" so numeric-looking SHAs are not treated as false.
		sha=$(
			awk '
			NF == 2 && $2 == "HEAD" && head == "" { head = $1 }
			NF == 2 && $2 == "refs/heads/main" && main == "" { main = $1 }
			END {
				if (head != "") print head
				else if (main != "") print main
			}
		' <<EOF
$answer
EOF
		)
		if is_oid "$sha"; then
			printf '%s\n' "$sha"
		fi
		return 0
	fi
	[ -n "$tracking_remote" ] || return 0
	for candidate in "refs/remotes/$tracking_remote/HEAD" "refs/remotes/$tracking_remote/main"; do
		if sha=$(git rev-parse --verify --quiet "$candidate^{commit}" 2>/dev/null); then
			printf '%s\n' "$sha"
			return 0
		fi
	done
	return 0
}

# pre-push: resolve <remote> [push-url] into PUSH_BASE_SHA and
# PUSH_TRACKING_REMOTE for this shell. Reuses HOOK_PUSH_BASE_SHA and
# HOOK_PUSH_TRACKING_REMOTE exported by pre-push only when called with one
# argument for HOOK_PUSH_REMOTE and the cached values pass boundary checks
# (valid OID / same valid remote name). Passing a second [push-url] argument
# (including empty, as pre-push does) always resolves fresh.
#   push_destination <remote> [push-url]
push_destination() {
	local remote PUSH_TARGET
	remote=${1:-}
	if [ "$#" -lt 2 ] && [ -n "$remote" ] &&
		[ "${HOOK_PUSH_REMOTE:-}" = "$remote" ] &&
		[ -n "${HOOK_PUSH_BASE_SHA+set}" ] &&
		[ -n "${HOOK_PUSH_TRACKING_REMOTE+set}" ]; then
		if [ -z "$HOOK_PUSH_BASE_SHA" ] || is_oid "$HOOK_PUSH_BASE_SHA"; then
			if [ -z "$HOOK_PUSH_TRACKING_REMOTE" ] ||
				{ [ "$HOOK_PUSH_TRACKING_REMOTE" = "$remote" ] && is_remote_ref_name "$remote"; }; then
				PUSH_BASE_SHA=$HOOK_PUSH_BASE_SHA
				PUSH_TRACKING_REMOTE=$HOOK_PUSH_TRACKING_REMOTE
				return 0
			fi
		fi
	fi
	resolve_push_target "$remote" "${2:-}"
	PUSH_BASE_SHA=$(push_base_for_target "$PUSH_TARGET" "$PUSH_TRACKING_REMOTE") || return $?
	return 0
}

# pre-push: print the `git rev-list` arguments, one per line, for one
# already-validated ref line: <base>..<local> when <base> exists locally, else
# <remote-sha>..<local> when the remote's old tip exists locally, else
# <local> --not --remotes=<tracking-remote> when <base> and <tracking-remote>
# are both non-empty, else <local> (all reachable commits).
# Callers validate OIDs with is_valid_ref_oids and resolve <base> and
# <tracking-remote> once via push_destination. lib/checks/push.sh and
# pushed_shas share this so generic and repo checks judge the same commit set.
#   push_range_args <local-sha> <remote-sha> <base-sha> <tracking-remote>
push_range_args() {
	local local_sha remote_sha base tracking_remote
	local_sha=$1
	remote_sha=$2
	base=$3
	tracking_remote=$4
	if [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
		printf '%s\n' "$base..$local_sha"
	elif ! is_null_oid "$remote_sha" &&
		git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
		printf '%s\n' "$remote_sha..$local_sha"
	elif [ -n "$base" ] && [ -n "$tracking_remote" ]; then
		# The destination advertised a default-branch commit not fetched
		# locally; exclude commits already known under its tracking refs.
		printf '%s\n' "$local_sha" --not "--remotes=$tracking_remote"
	else
		printf '%s\n' "$local_sha"
	fi
}

# pre-push: print every new commit the push adds (deletions skipped), one
# SHA per line, oldest first, each once, from git's ref lines on stdin.
# Reuses HOOK_PUSH_BASE_SHA and HOOK_PUSH_TRACKING_REMOTE exported by pre-push
# when called with no explicit [push-url] for the same remote; otherwise
# resolves the destination directly. Fails closed when a range cannot be
# listed. Use a for loop, never `pushed_shas | while`: a failure inside a piped
# loop only ends the subshell, so the push passes.
#   shas=$(pushed_shas <"$HOOK_STDIN_FILE") || exit 1
#   for sha in $shas; do at_sha "$sha" make test || exit 1; done
#   pushed_shas [remote] [push-url]
pushed_shas() {
	local remote _lr local_sha _rr remote_sha args arg shas all nl PUSH_BASE_SHA PUSH_TRACKING_REMOTE
	remote=${1:-${HOOK_PUSH_REMOTE:-}}
	if [ -z "$remote" ]; then
		echo "pushed_shas: no remote (pass it as \$1 or run from pre-push)" >&2
		return 1
	fi
	push_destination "$remote" ${2+"$2"} || return $?
	nl='
'
	all=''
	while read -r _lr local_sha _rr remote_sha; do
		[ -n "$local_sha" ] || continue
		if ! is_valid_ref_oids "$local_sha" "$remote_sha"; then
			echo "pushed_shas: malformed ref line" >&2
			return 1
		fi
		is_null_oid "$local_sha" && continue
		args=$(push_range_args "$local_sha" "$remote_sha" "$PUSH_BASE_SHA" "$PUSH_TRACKING_REMOTE") || return 1
		# One argument per line. The positional parameters keep each line
		# whole without globbing (POSIX sh has no arrays), and IFS changes
		# only for the read, never for the caller. $1 is already in $remote.
		set --
		while IFS= read -r arg; do
			set -- "$@" "$arg"
		done <<-ARGS
			$args
		ARGS
		if ! shas=$(git rev-list --reverse "$@"); then
			echo "pushed_shas: cannot list the commits of $local_sha (try git fetch)" >&2
			return 1
		fi
		[ -z "$shas" ] || all="$all$shas$nl"
	done
	printf '%s' "$all" | awk 'NF && !seen[$0]++'
	return 0
}

# pre-push: run a command against exactly the pushed commit, so a push of
# several commits or of a branch that is not checked out tests what leaves
# the machine. In place when the commit is a clean HEAD; otherwise in a
# temporary detached worktree that is removed afterwards.
at_sha() {
	local sha tmp rc
	sha=$1
	shift
	git rev-parse --verify -q "$sha^{commit}" >/dev/null || {
		echo "at_sha: unknown commit $sha" >&2
		return 1
	}
	if [ "$(git rev-parse HEAD)" = "$(git rev-parse "$sha^{commit}")" ] &&
		git diff --quiet HEAD -- && [ -z "$(git ls-files --others --exclude-standard)" ]; then
		"$@"
		return
	fi
	tmp=$(mktemp -d "${TMPDIR:-/tmp}/hook-at-sha.XXXXXX") || return 1
	git worktree add -q --detach "$tmp/wt" "$sha" || {
		rmdir "$tmp"
		return 1
	}
	rc=0
	# git's per-repo variables would point the command back at this worktree, and
	# mise must ignore the untrusted temp worktree's mise.toml under MISE_PARANOID=1.
	(
		cd "$tmp/wt" && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE &&
			MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$tmp/wt" "$@"
	) || rc=$?
	git worktree remove --force "$tmp/wt" >/dev/null 2>&1 || true
	# Only the mktemp directory this call created, never a computed parent.
	case "$tmp" in
	*/hook-at-sha.*) rm -rf -- "$tmp" ;;
	esac
	return "$rc"
}

# Steps that need the macOS SDK print a skip notice elsewhere instead of
# blocking commits on Linux machines.
darwin_only() {
	if [ "$(uname -s)" != Darwin ]; then
		echo "skip (macOS only): $*" >&2
		return 0
	fi
	"$@"
}
