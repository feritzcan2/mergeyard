#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null || ! docker compose version >/dev/null; then
  apt-get -o Acquire::Retries=2 update -qq
  apt-get install -y --no-install-recommends git curl ca-certificates docker.io docker-compose-v2 libicu74 libssl3t64 libkrb5-3
fi
systemctl enable --now docker
# The daemon belongs to this project VM. Drop routes to the host LAN.
install -d /etc/docker /etc/systemd/system
cat > /etc/systemd/system/mergeyardcontainers.slice <<'UNIT'
[Slice]
MemoryMax=3G
CPUQuota=150%
UNIT
systemctl daemon-reload
systemctl start mergeyardcontainers.slice
if [[ ! -e /etc/docker/daemon.json ]]; then
  echo '{"cgroup-parent":"mergeyardcontainers.slice"}' >/etc/docker/daemon.json
  systemctl restart docker
fi
grep -q mergeyardcontainers.slice /etc/docker/daemon.json
cat >/usr/local/sbin/mergeyard-network <<'NET'
#!/bin/bash
set -eu
for dest in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  iptables -C DOCKER-USER -o "$(ip route show default | awk 'NR==1 {print $5}')" -d "$dest" -j REJECT 2>/dev/null || iptables -I DOCKER-USER -o "$(ip route show default | awk 'NR==1 {print $5}')" -d "$dest" -j REJECT
done
NET
chmod 755 /usr/local/sbin/mergeyard-network
/usr/local/sbin/mergeyard-network
docker version --format '{{.Server.Version}}'
if [[ ! -x /opt/mergeyard/dotnet/dotnet ]]; then
  case "$(uname -m)" in
   aarch64) arch=arm64;digest=9e409c14e00686d661c78fa4dd9ad0e4dcf695c328bd5ff777d05b4a9c34b42cf89b12573b92e9fb2f565dbe12016b4835f77c7d9a42b55a7494df21634cd5d6;;
   x86_64) arch=x64;digest=10069bec8783596484a610332f090d562802a41b9b40e3327a5a5688b572e10c296ae300f940d40461f23c157ed1b0843c2f8e6b3f20d8d8d9d83432d8143bac;;
   *) exit 2;;
  esac
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 2 -o "$tmp/sdk" "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.302/dotnet-sdk-10.0.302-linux-$arch.tar.gz"
  echo "$digest  $tmp/sdk" | sha512sum -c
  mkdir -p /opt/mergeyard/dotnet
  tar -xzf "$tmp/sdk" -C /opt/mergeyard/dotnet
fi
ln -sfn /opt/mergeyard/dotnet/dotnet /usr/local/bin/dotnet
git --version
dotnet --version
