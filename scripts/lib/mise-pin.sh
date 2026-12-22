# shellcheck shell=sh
# Shared TOML [tools] pin parser and pinned-PATH resolver for scripts/lint-scripts,
# scripts/run-tool, and scripts/run-smoke. Keeping pin lookup and strict bin-path
# resolution in one helper prevents silent fallback to shims or ambient PATH.

parse_mise_pin() {
	_mp_config_path="$1"
	_mp_tool_name="$2"
	if [ ! -f "$_mp_config_path" ] || [ -L "$_mp_config_path" ]; then
		echo "mise-pin: missing or symlinked $_mp_config_path" >&2
		return 1
	fi
	# Scope pin lookup strictly to [tools] and strip trailing inline comments.
	_mp_pin=$(awk -v key="$_mp_tool_name" '
		/^\[/ { in_tools = ($0 ~ /^\[tools\][[:space:]]*(#.*)?$/); next }
		in_tools {
			line = $0
			sub(/[[:space:]]*#.*/, "", line)
			if (line ~ "^\"?" key "\"?[[:space:]]*=[[:space:]]*\"[0-9]+\\.[0-9]+\\.[0-9]+\"[[:space:]]*$") {
				sub(/^[^=]*=[[:space:]]*"/, "", line)
				sub(/".*$/, "", line)
				val = line
				count++
			}
		}
		END { if (count == 1) print val }
	' "$_mp_config_path")
	if [ -z "$_mp_pin" ]; then
		echo "mise-pin: no exact $_mp_tool_name pin found in [tools] of $_mp_config_path" >&2
		return 1
	fi
	printf '%s\n' "$_mp_pin"
}

# Derives the `mise install` hint from any `mise.<env>.toml` filename without
# hardcoding repository-specific config names in this shared library.
mise_install_hint() {
	_mih_name=${1##*/}
	case "$_mih_name" in
	mise.toml | mise.local.toml)
		printf '%s\n' 'mise install'
		;;
	mise.*.toml)
		_mih_env=${_mih_name#mise.}
		_mih_env=${_mih_env%.local.toml}
		_mih_env=${_mih_env%.toml}
		printf 'MISE_ENV=%s mise install\n' "$_mih_env"
		;;
	*)
		printf '%s\n' 'mise install'
		;;
	esac
}

_require_mise_and_ignore_root() {
	_rm_caller="$1"
	_rm_repo_root="$2"
	if ! command -v mise >/dev/null 2>&1; then
		echo "$_rm_caller: mise is required for pinned tools" >&2
		return 1
	fi
	export MISE_IGNORED_CONFIG_PATHS="${MISE_IGNORED_CONFIG_PATHS:+$MISE_IGNORED_CONFIG_PATHS:}$_rm_repo_root"
}

# Resolves one tool@version spec, preserves mise's exit code and single stderr
# emission, rejects empty PATH segments, and checks the binary in isolation.
_resolve_mise_spec() {
	_rms_caller="$1"
	_rms_spec="$2"
	_rms_bin="$3"
	_rms_hint="$4"
	if ! _rms_raw=$(MISE_NO_CONFIG=1 mise --no-config bin-paths "$_rms_spec" </dev/null); then
		echo "$_rms_caller: failed to resolve pinned $_rms_spec (run: $_rms_hint)" >&2
		return 1
	fi
	_rms_paths=''
	while IFS= read -r _rms_dir || [ -n "$_rms_dir" ]; do
		[ -n "$_rms_dir" ] || continue
		case "$_rms_dir" in
		*:*)
			echo "$_rms_caller: unexpected ':' in mise bin path for $_rms_spec: $_rms_dir" >&2
			return 1
			;;
		esac
		_rms_paths="${_rms_paths:+$_rms_paths:}$_rms_dir"
	done <<EOF
$_rms_raw
EOF
	if [ -z "$_rms_paths" ]; then
		echo "$_rms_caller: failed to resolve pinned $_rms_spec (run: $_rms_hint)" >&2
		return 1
	fi
	if ! PATH="$_rms_paths" command -v "$_rms_bin" >/dev/null 2>&1; then
		echo "$_rms_caller: $_rms_bin binary missing from resolved $_rms_spec path ($_rms_paths)" >&2
		return 1
	fi
	printf '%s\n' "$_rms_paths"
}

# Prepends pinned install directories for explicit <spec> <bin> <hint> triplets.
# Usage: prepend_mise_specs <caller> <repo_root> <spec> <bin> <hint>...
prepend_mise_specs() {
	if [ "$#" -lt 5 ] || [ "$((($# - 2) % 3))" -ne 0 ]; then
		echo "mise-pin: prepend_mise_specs requires <caller> <repo_root> and <spec> <bin> <hint> triplets" >&2
		return 2
	fi
	_pms_caller="$1"
	_pms_repo_root="$2"
	shift 2
	_require_mise_and_ignore_root "$_pms_caller" "$_pms_repo_root" || return 1
	_pms_all=''
	while [ "$#" -gt 0 ]; do
		_pms_spec="$1"
		_pms_bin="$2"
		_pms_hint="$3"
		shift 3
		_pms_one=$(_resolve_mise_spec "$_pms_caller" "$_pms_spec" "$_pms_bin" "$_pms_hint") || return 1
		_pms_all="${_pms_all:+$_pms_all:}$_pms_one"
	done
	PATH="$_pms_all:$PATH"
	export PATH
}

# Parses pinned versions from <config> <tool> pairs and prepends each install dir.
# Usage: prepend_mise_tools <caller> <repo_root> <config> <tool>...
prepend_mise_tools() {
	if [ "$#" -lt 4 ] || [ "$((($# - 2) % 2))" -ne 0 ]; then
		echo "mise-pin: prepend_mise_tools requires <caller> <repo_root> and <config> <tool> pairs" >&2
		return 2
	fi
	_pmt_caller="$1"
	_pmt_repo_root="$2"
	shift 2
	_require_mise_and_ignore_root "$_pmt_caller" "$_pmt_repo_root" || return 1
	_pmt_all=''
	while [ "$#" -gt 0 ]; do
		_pmt_config="$1"
		_pmt_tool="$2"
		shift 2
		_pmt_pin=$(parse_mise_pin "$_pmt_config" "$_pmt_tool") || return 1
		_pmt_hint=$(mise_install_hint "$_pmt_config")
		_pmt_one=$(_resolve_mise_spec "$_pmt_caller" "$_pmt_tool@$_pmt_pin" "$_pmt_tool" "$_pmt_hint") || return 1
		_pmt_all="${_pmt_all:+$_pmt_all:}$_pmt_one"
	done
	PATH="$_pmt_all:$PATH"
	export PATH
}
