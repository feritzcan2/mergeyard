# One command of a coding agent. The unit around it is the security boundary.
# Starts with env.sh. Arguments: job directory, seconds. The command line arrives on stdin.
log="$1/logs/$(date +%s%N)"
cat >"$log.sh"
timeout -k 10 "$2" bash -o pipefail "$log.sh" </dev/null >"$log.log" 2>&1
status=$?
# The first line belongs to the engine. Everything after it is untrusted text.
echo "status=$status"
size=$(stat -c %s "$log.log")
if [ "$size" -le 24000 ]; then
  cat "$log.log"
else
  head -c 6000 "$log.log"
  printf '\n[%s bytes omitted. Full output: %s]\n' "$((size - 24000))" "$log.log"
  tail -c 18000 "$log.log"
fi
exit 0
