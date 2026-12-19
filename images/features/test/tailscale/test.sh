#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "tailscale is at the minimum or newer" bash -c 'min=1.106; have=$(dpkg-query -W -f="\${Version}" tailscale); [ "$(printf "%s\n%s\n" "$min" "$have" | sort -V | head -n1)" = "$min" ]'
check "tailscaled is installed" command -v tailscaled
check "the front door has iptables and ip6tables" bash -c 'command -v iptables && command -v ip6tables'

reportResults
