#!/usr/bin/env bash
set -euo pipefail

delays=(1 1 2 3 5 8 13 21)
delay_index=0
if [[ ! -t 0 ]]; then
	printf 'Run just debug in an interactive terminal.\n' >&2
	exit 1
fi
trap 'printf "\nStopped watching backend sessions.\n"; exit 0' INT

bridge_socket() {
	if [[ -n "${LLM_CLI_TMUX_SOCKET:-}" ]]; then
		printf '%s' "$LLM_CLI_TMUX_SOCKET"
		return 0
	fi
	local port pid
	if [[ ! -f data/runtime/server.json ]]; then
		printf 'data/runtime/server.json is missing. Copy server.template.json there and fill it in.\n' >&2
		return 1
	fi
	port=$(node -e 'const c=JSON.parse(require("node:fs").readFileSync("data/runtime/server.json","utf8"));process.stdout.write(String(c.port))')
	if ! pid=$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN); then
		printf 'Bridge is not listening on port %s. Run just start first.\n' "$port" >&2
		return 1
	fi
	if [[ ! "$pid" =~ ^[0-9]+$ ]]; then
		printf 'Expected one bridge listener, found: %s\n' "$pid" >&2
		return 1
	fi
	node -e 'const c=require("node:crypto");process.stdout.write("llm-cli-"+c.createHash("sha256").update(process.argv[1]).digest("hex").slice(0,20))' "$pid"
}

while true; do
	socket=$(bridge_socket)
	if sessions=$(tmux -L "$socket" -f /dev/null list-sessions -F '#{session_created} #{session_name} #{session_attached}' 2>&1); then
		session=$(printf '%s\n' "$sessions" | sort -rn -k1,1 | awk '$3 == 0 { print $2; exit }')
	else
		case "$sessions" in
		*'no server running'* | *'No such file or directory'*) session='' ;;
		*)
			printf 'Cannot inspect backend tmux socket %s: %s\n' "$socket" "$sessions" >&2
			exit 1
			;;
		esac
	fi

	if [[ -n "$session" ]]; then
		printf 'Inspecting %s read-only. Detach with Ctrl-b d.\n' "$session"
		tmux -L "$socket" -f /dev/null attach-session -r -t "$session"
		printf 'Detached from %s.\n' "$session"
		exit 0
	fi

	delay=${delays[$delay_index]}
	printf 'No unattached backend session; retrying in %ss. Press q to quit.\n' "$delay"
	if IFS= read -r -s -n1 -t "$delay" key && [[ "$key" == q || "$key" == Q ]]; then
		printf 'Stopped watching backend sessions.\n'
		exit 0
	fi
	if ((delay_index < ${#delays[@]} - 1)); then
		delay_index=$((delay_index + 1))
	fi
done
