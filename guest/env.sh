# Shared start of every coding process. $1 is the job directory.
set -u
umask 022
export HOME="$1/home" TMPDIR=/tmp LANG=C.UTF-8 CI=true DEBIAN_FRONTEND=noninteractive
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$HOME/go/bin:$HOME/.dotnet/tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_ROOT=/opt/mergeyard/dotnet
export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
export GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=MergeYard
export GIT_CONFIG_KEY_2=user.email GIT_CONFIG_VALUE_2=agent@mergeyard.invalid
export GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat
