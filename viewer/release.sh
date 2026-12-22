#!/usr/bin/env bash
# Build the release files into dist/release: the programs for each platform, the data file and checksums.
set -euo pipefail
version=${1:?usage: release.sh <tag>}
cd "$(dirname "$0")"

data=../dist/cars.irpack
[ "$(head -c 4 "$data")" = IRPK ] || { echo "$data is not downloaded; run git lfs pull" >&2; exit 1; }

out=$(mkdir -p ../dist/release && cd ../dist/release && pwd)
stage=$(mktemp -d)
trap 'rm -r "$stage"' EXIT

for platform in linux-x64 linux-arm64 macos-arm64 windows-x64; do
  dir=$stage/$platform
  mkdir "$dir"
  cp ../LICENSE "$dir"
  for program in irpaint:src/cli/main.ts irpaint-web:src/web/server.ts; do
    bun build --compile --target="bun-${platform/macos/darwin}" --define "IRPAINT_VERSION=\"$version\"" \
      "${program#*:}" --outfile "$dir/${program%:*}"
  done
  if [ "$platform" = windows-x64 ]; then
    rm -f "$out/irpaint-$platform.zip"
    (cd "$dir" && zip -q "$out/irpaint-$platform.zip" ./*)
  else
    tar -czf "$out/irpaint-$platform.tar.gz" -C "$dir" .
  fi
done

cp "$data" "$out"
(cd "$out" && sha256sum irpaint-* cars.irpack > SHA256SUMS)
