# shellcheck shell=sh
# Shared TOML [tools] pin parser for scripts/lint-scripts and scripts/run-tool.
# Parsing X.Y.Z pins in one POSIX helper prevents tool-resolution drift across scripts.

parse_mise_pin() {
	mise_config_path="$1"
	tool_name="$2"
	if [ ! -f "$mise_config_path" ] || [ -L "$mise_config_path" ]; then
		echo "mise-pin: missing or symlinked $mise_config_path" >&2
		return 1
	fi
	# Scope pin lookup strictly to [tools] and strip trailing inline comments.
	pin=$(awk -v key="$tool_name" '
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
	' "$mise_config_path")
	if [ -z "$pin" ]; then
		echo "mise-pin: no exact $tool_name pin found in [tools] of $mise_config_path" >&2
		return 1
	fi
	printf '%s\n' "$pin"
}
