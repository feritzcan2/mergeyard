# Starts with env.sh. Arguments: job directory, seconds, model, "resume" or "",
# "partial" or "". Stdin carries the token first, so that it never appears in
# an argument, a file or the journal.
read -r token
read -r system
read -r prompt
read -r server
export PATH="/opt/mergeyard:$PATH"
export CLAUDE_CODE_OAUTH_TOKEN="$token"
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export BASH_DEFAULT_TIMEOUT_MS=900000 BASH_MAX_TIMEOUT_MS=3600000
[ -z "$server" ] || export ANTHROPIC_BASE_URL="$server"
base64 -d <<<"$system" >"$1/logs/instructions"
base64 -d <<<"$prompt" >"$1/logs/prompt"
args=(--print --verbose --output-format stream-json --permission-mode bypassPermissions
  --append-system-prompt-file "$1/logs/instructions" --no-chrome)
[ "$3" = default ] || args+=(--model "$3")
[ -z "$4" ] || args+=(--continue)
[ -z "$5" ] || args+=(--include-partial-messages)
exec timeout -k 10 "$2" /opt/mergeyard/claude "${args[@]}" <"$1/logs/prompt"
