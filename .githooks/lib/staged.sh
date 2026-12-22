#!/usr/bin/env bash
# Shared staged-snapshot, config-discovery, and index-base extraction helpers
# for generic pre-commit checks (markdown.sh, yaml.sh, toml.sh). Copied from
# the shared hook template.
#
# Callers export `index="${PROJECT_HOOK_INDEX_FILE:?...}"` before invoking
# these helpers so staged blobs are always isolated from dirty worktrees.

STAGED_REGULAR_MODES=' 100644 100755 '
STAGED_FILES=()
STAGED_CONFIGS=()
STAGED_ROOT_CONFIGS=()
STAGED_EXTRA_CONFIGS=()
STAGED_TREE=''
STAGED_BASE_SRC=''

# collect_staged_files <skip_fn> <pathspec...>
# Populate global array STAGED_FILES with regular staged file paths (added,
# copied, or modified) matching <pathspec...>. When <skip_fn> is non-empty,
# paths where `"$skip_fn" "$path"` exits 0 are skipped.
collect_staged_files() {
	local skip_fn="$1" meta mode path idx="${PROJECT_HOOK_INDEX_FILE:?run from pre-commit}"
	shift
	STAGED_FILES=()
	while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
		read -r _ mode _ <<<"$meta"
		[[ "$STAGED_REGULAR_MODES" == *" $mode "* ]] || continue
		if [ -n "$skip_fn" ] && "$skip_fn" "$path"; then
			continue
		fi
		STAGED_FILES+=("$path")
	done < <(GIT_INDEX_FILE="$idx" git diff --cached --raw -z --no-renames --diff-filter=ACM -- "$@")
}

# collect_staged_configs <check> <kind_label> <config_names> <pathspec> [<root_names>] [<extra_names>] [<guard_fn>]
# Populate STAGED_CONFIGS, STAGED_ROOT_CONFIGS, and STAGED_EXTRA_CONFIGS from
# tracked regular config files matching <pathspec>; reject symlinked configs.
collect_staged_configs() {
	local check="$1" kind_label="$2" config_names="$3" pathspec="$4"
	local root_names="${5:-$config_names}" extra_names="${6:-}" guard_fn="${7:-}"
	local entry mode path name idx="${PROJECT_HOOK_INDEX_FILE:?run from pre-commit}"
	STAGED_CONFIGS=()
	STAGED_ROOT_CONFIGS=()
	STAGED_EXTRA_CONFIGS=()
	while IFS= read -r -d '' entry; do
		mode="${entry%% *}"
		path="${entry#*$'\t'}"
		name="${path##*/}"
		if [ -n "$guard_fn" ]; then
			"$guard_fn" "$path" "$name" || exit 1
		fi
		if [[ "$config_names" == *" $name "* ]]; then
			if [[ "$STAGED_REGULAR_MODES" != *" $mode "* ]]; then
				echo >&2 "❌ $check: $path is not a regular file (mode $mode); symlinked $kind_label configs are not allowed"
				exit 1
			fi
			STAGED_CONFIGS+=("$path")
			if [[ "$path" == "$name" && "$root_names" == *" $name "* ]]; then
				STAGED_ROOT_CONFIGS+=("$path")
			fi
			if [ -n "$extra_names" ] && [[ "$extra_names" == *" $name "* ]]; then
				STAGED_EXTRA_CONFIGS+=("$path")
			fi
		fi
	done < <(GIT_INDEX_FILE="$idx" git ls-files -s -z -- "$pathspec")
}

# checkout_staged_tree <prefix_tmp_dir>
# Materialize STAGED_FILES and STAGED_CONFIGS from the commit index into STAGED_TREE.
checkout_staged_tree() {
	local idx="${PROJECT_HOOK_INDEX_FILE:?run from pre-commit}"
	STAGED_TREE="$1/tree"
	mkdir "$STAGED_TREE"
	printf '%s\0' "${STAGED_FILES[@]}" ${STAGED_CONFIGS[@]+"${STAGED_CONFIGS[@]}"} |
		GIT_INDEX_FILE="$idx" git checkout-index -f -z --stdin --prefix="$STAGED_TREE/"
}

# prepare_staged_base_config <top> <lib_dir> <base_name> <tmp_dir> <tree_dir> [validator_fn] [reject_desc]
# Resolve <base_name> from the commit index when tracked inside <top> (falling
# back to <lib_dir>/<base_name> otherwise), optionally validate it with
# <validator_fn>, materialize it into <tree_dir> without clobbering already-staged
# files, and export its resolved path in STAGED_BASE_SRC.
prepare_staged_base_config() {
	local top="$1" lib_dir="$2" base_name="$3" tmp_dir="$4" tree_dir="$5"
	local validator_fn="${6:-}" reject_desc="${7:-relaxes rules without a reason:}"
	local base_rel problems idx="${PROJECT_HOOK_INDEX_FILE:?run from pre-commit}"
	STAGED_BASE_SRC="$lib_dir/$base_name"
	case "$lib_dir" in
	"$top"/*)
		base_rel="${lib_dir#"$top"/}/$base_name"
		if GIT_INDEX_FILE="$idx" git ls-files --error-unmatch -- "$base_rel" >/dev/null 2>&1; then
			GIT_INDEX_FILE="$idx" git cat-file blob ":$base_rel" >"$tmp_dir/$base_name"
			STAGED_BASE_SRC="$tmp_dir/$base_name"
			if [ -n "$validator_fn" ]; then
				problems="$("$validator_fn" "$STAGED_BASE_SRC")"
				if [ -n "$problems" ]; then
					echo >&2 "❌ Commit rejected — $base_rel $reject_desc"
					printf '%s\n' "$problems" | sed 's/^/   /' >&2
					exit 1
				fi
			fi
		fi
		mkdir -p "$tree_dir/${lib_dir#"$top"/}"
		if [ ! -e "$tree_dir/$base_rel" ]; then
			cp "$STAGED_BASE_SRC" "$tree_dir/$base_rel"
		fi
		;;
	esac
}
