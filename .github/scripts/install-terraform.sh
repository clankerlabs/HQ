#!/usr/bin/env bash
# install-terraform.sh <terraform|tofu> <x.y.z> <folder>
#
# Puts one exact version of Terraform or OpenTofu in <folder> for a host whose server a Terraform folder holds
# (`machine.provider: terraform`). The vendor's list of checksums must be signed by the vendor's key, whose
# fingerprint is written here, and the archive must match its line in that list. Anything else installs nothing.
set -euo pipefail
command="$1" version="$2" into="$3"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "the version is x.y.z (got '$version')" >&2
  exit 1
}
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *)
    echo "no build for $(uname -m)" >&2
    exit 1
    ;;
esac
case "$command" in
  terraform)
    from="https://releases.hashicorp.com/terraform/$version" signature=sig
    key="https://www.hashicorp.com/.well-known/pgp-key.txt"
    fingerprint="C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F"
    ;;
  tofu)
    from="https://github.com/opentofu/opentofu/releases/download/v$version" signature=gpgsig
    key="https://get.opentofu.org/opentofu.asc"
    fingerprint="E3E6 E43D 84CB 852E ADB0 051D 0C0A F313 E5FD 9F80"
    ;;
  *)
    echo "terraform or tofu (got '$command')" >&2
    exit 1
    ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sums="${command}_${version}_SHA256SUMS" zip="${command}_${version}_linux_${arch}.zip"
for file in "$sums" "$sums.$signature" "$zip"; do
  curl -fsSL --retry 3 -o "$tmp/$file" "$from/$file"
done
curl -fsSL --retry 3 -o "$tmp/key.asc" "$key"
# A file may hold more than one key: only the one with this fingerprint is taken out of it.
gpg --homedir "$tmp" --quiet --import "$tmp/key.asc"
gpg --homedir "$tmp" --quiet --output "$tmp/key.gpg" --export "${fingerprint// /}"
[[ -s "$tmp/key.gpg" ]] || {
  echo "$key does not hold the key $fingerprint" >&2
  exit 1
}
gpgv --quiet --keyring "$tmp/key.gpg" "$tmp/$sums.$signature" "$tmp/$sums"
(cd "$tmp" && grep -E "^[0-9a-f]{64}  $zip\$" "$sums" | sha256sum --check --strict -)
mkdir -p "$into"
unzip -q -o "$tmp/$zip" "$command" -d "$into"
"$into/$command" version
