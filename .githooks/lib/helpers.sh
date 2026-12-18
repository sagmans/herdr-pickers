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

# Status of a step the watchdog stopped, as GNU timeout returns it, so a caller
# can tell a hang from a failed check.
TIMEOUT_EXIT_STATUS=124
# Status for a limit that is not a positive whole number. A limit that cannot
# be read must block the step, because an unbounded step is the fault that the
# watchdog exists to stop.
TIMEOUT_USAGE_STATUS=125
# Time for a stopped step to clean up (temporary files, containers) after TERM.
# A step that is still alive after this gets KILL, so a step that ignores TERM
# cannot hold the push.
TIMEOUT_KILL_GRACE_SECONDS=5
# A signal ends the shell with 128 + its number; the same status for a step
# that the user or the session stopped.
SIGNAL_STATUS_HUP=129
SIGNAL_STATUS_INT=130
SIGNAL_STATUS_TERM=143
# Limit for one read of the remote's default branch. It is a small request, and
# a hang here means that the push cannot reach the remote at all.
PUSH_BASE_READ_TIMEOUT_SECONDS=30

# Print a process and all its descendants, one PID per line. One `ps` snapshot,
# so the list is taken before any signal: a child of a stopped parent moves to
# init and could not be found afterwards. POSIX `ps`, because `pgrep` is not on
# every machine.
process_tree() {
	ps -A -o pid= -o ppid= | awk -v root="$1" '
		{ parent[$1] = $2 }
		END {
			tree[root] = 1
			print root
			do {
				grew = 0
				for (pid in parent) {
					if (!(pid in tree) && (parent[pid] in tree)) {
						tree[pid] = 1
						print pid
						grew = 1
					}
				}
			} while (grew)
		}'
}

# True while a PID in the list is alive. One at a time, because `kill -0` with
# several PIDs returns a different status in bash and in dash.
any_alive() {
	local alive_pid
	for alive_pid in $1; do
		kill -0 "$alive_pid" 2>/dev/null && return 0
	done
	return 1
}

# The body of the watchdog process: at the limit, write the flag, send TERM to
# the step's process tree, then KILL what is alive after the grace time. The
# signals reach the whole tree because a package manager or test runner dies
# first and leaves the real worker hung behind it. The flag comes first, so the
# step counts as stopped however it exits.
#   watch_step <pid> <seconds> <flag-file>
watch_step() {
	local waited tree
	waited=0
	while [ "$waited" -lt "$2" ]; do
		sleep 1
		kill -0 "$1" 2>/dev/null || exit 0
		waited=$((waited + 1))
	done
	tree=$(process_tree "$1")
	echo timeout >"$3"
	# shellcheck disable=SC2086  # one PID per word
	kill -TERM $tree 2>/dev/null || true
	waited=0
	while [ "$waited" -lt "$TIMEOUT_KILL_GRACE_SECONDS" ] && any_alive "$tree"; do
		sleep 1
		waited=$((waited + 1))
	done
	# shellcheck disable=SC2086  # one PID per word
	kill -KILL $tree 2>/dev/null || true
}

# Trap action of run_with_timeout: the user or the session stopped the hook. The
# step does not get a terminal signal itself: an asynchronous command starts
# with SIGINT ignored. The status comes back to at_sha, which then removes its
# worktree. Globals, because a trap runs outside the scope of `local`.
stop_step() {
	local stop_tree
	stop_tree=$(process_tree "$STEP_PID")
	kill "$STEP_WATCHER" 2>/dev/null || true
	# shellcheck disable=SC2086  # one PID per word
	kill -TERM $stop_tree 2>/dev/null || true
	rm -f -- "$STEP_FLAG"
	exit "$1"
}

# run_with_timeout <seconds> <cmd...>
# Run a command and stop it when it hangs, so a dead connection or daemon blocks
# the push instead of freezing it. Plain shell, because GNU timeout is not on
# stock macOS. Returns the command's status, 124 on timeout, or 125 for a bad
# limit. A stopped command returns 124 whatever its own status is: one that
# exits 0 on TERM has still not finished its check.
# The command runs asynchronously, so its stdin is /dev/null. A redirect on this
# call does not reach it: to feed it a file, wrap the command and the redirect
# in a function. The INT, TERM and HUP traps of the caller end here.
run_with_timeout() {
	local seconds rc
	seconds=$1
	shift
	case "$seconds" in
	'' | *[!0-9]* | 0 | 00*)
		echo "run_with_timeout: the limit must be a positive whole number, got '$seconds'" >&2
		return "$TIMEOUT_USAGE_STATUS"
		;;
	esac
	STEP_FLAG=$(mktemp "${TMPDIR:-/tmp}/hook-timeout.XXXXXX") || return 1
	"$@" &
	STEP_PID=$!
	# The watchdog must not hold the caller's stdout or stderr open, or a
	# caller that captures output would wait for it.
	watch_step "$STEP_PID" "$seconds" "$STEP_FLAG" </dev/null >/dev/null 2>&1 &
	STEP_WATCHER=$!
	trap 'stop_step "$SIGNAL_STATUS_HUP"' HUP
	trap 'stop_step "$SIGNAL_STATUS_INT"' INT
	trap 'stop_step "$SIGNAL_STATUS_TERM"' TERM
	rc=0
	wait "$STEP_PID" || rc=$?
	if [ -s "$STEP_FLAG" ]; then
		# The step can be gone while its workers still run: let the watchdog
		# finish them, so nothing that the hook started outlives the hook.
		wait "$STEP_WATCHER" 2>/dev/null || true
		rc=$TIMEOUT_EXIT_STATUS
	else
		kill "$STEP_WATCHER" 2>/dev/null || true
		wait "$STEP_WATCHER" 2>/dev/null || true
	fi
	trap - HUP INT TERM
	# Only the mktemp file this call created.
	case "$STEP_FLAG" in
	*/hook-timeout.*) rm -f -- "$STEP_FLAG" ;;
	esac
	return "$rc"
}

# Run one pre-push step under a limit, and name it when it hangs: the reader
# must see which step blocked the push and for how long, not only that the hook
# failed. Put each limit in a named constant at the top of the check.
#   run_step 'pnpm audit' "$NETWORK_TIMEOUT_SECONDS" pnpm audit --audit-level high || return 1
run_step() {
	local name limit started rc
	name=$1
	limit=$2
	shift 2
	started=$(date +%s)
	rc=0
	run_with_timeout "$limit" "$@" || rc=$?
	if [ "$rc" -eq "$TIMEOUT_EXIT_STATUS" ]; then
		echo "❌ Push rejected: step '$name' timed out after $(($(date +%s) - started))s (limit ${limit}s)" >&2
	fi
	return "$rc"
}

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
	# git's per-repo variables would point the command back at this worktree.
	(cd "$tmp/wt" && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE && "$@") || rc=$?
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
