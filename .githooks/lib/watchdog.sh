#!/bin/sh
# shellcheck shell=bash
# shellcheck disable=SC3043  # `local` is supported by every sh we target
# Process-tree timeout watchdog sourced by lib/helpers.sh. Copied from the
# shared hook template.
# Stops hung network checks, test suites, and daemonized worker processes by
# snapping the full process tree and escalating TERM -> KILL after a grace window.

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
