# Applied before root or Docker access. Containers on the host network are not
# covered by the job's own address rules, so block new LAN connections here too.
set -eu
device=$(ip route show default | awk 'NR==1 {print $5}')
for dest in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  for rule in "-p tcp -m conntrack --ctstate NEW ! --dport 53" "-p udp -m conntrack --ctstate NEW -m multiport ! --dports 53,67"; do
    # shellcheck disable=SC2086
    iptables -C OUTPUT -o "$device" -d "$dest" $rule -j REJECT 2>/dev/null ||
      iptables -A OUTPUT -o "$device" -d "$dest" $rule -j REJECT
  done
done
