# $0 is the engine PID. The shell is the leader of a fresh process group.
# A surviving child must not keep an OAuth callback open after either exits.
leader=$$
(
  while kill -0 "$0" && kill -0 "$leader"; do /bin/sleep 0.25; done
  kill -KILL -- "-$leader"
) </dev/null >/dev/null 2>&1 &
exec "$@"
