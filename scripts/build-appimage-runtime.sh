#!/bin/sh
set -eu

case "${1:-}" in
  arm64) platform=arm64; machine=aarch64 ;;
  x64) platform=amd64; machine=x86_64 ;;
  *) echo '用法为 sh scripts/build-appimage-runtime.sh <arm64|x64> <产物目录>' >&2; exit 2 ;;
esac
output=${2:?请指定产物目录}
revision=fedfad51acc2860b2916a1eef32ba4a500ff31ef
digest=e27ea3c837e9c660e1a9a2993b673ae93bbb53077330efba8654031e302d4e8e
stage=$(mktemp -d "${TMPDIR:-/tmp}/inkletter-appimage-runtime.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/source" "$stage/built" "$output"
curl -fLsS --connect-timeout 10 --max-time 75 \
  "https://codeload.github.com/AppImage/type2-runtime/tar.gz/$revision" -o "$stage/source.tar.gz"
printf '%s  %s\n' "$digest" "$stage/source.tar.gz" | shasum -a 256 -c -
tar -xzf "$stage/source.tar.gz" --strip-components=1 -C "$stage/source"
mkdir -p "$stage/source/out"

# 沿用上游的静态运行时构建，补上 squashfuse 解包 xz 所需的 liblzma。
dockerfile="$stage/source/scripts/docker/Dockerfile"
makefile="$stage/source/src/runtime/Makefile"
sed 's/zlib-dev zlib-static/zlib-dev zlib-static xz-dev xz-static/' "$dockerfile" > "$stage/Dockerfile"
sed 's/-lzstd -lz -lfuse3/-lzstd -lz -llzma -lfuse3/' "$makefile" > "$stage/Makefile"
mv "$stage/Dockerfile" "$dockerfile"
mv "$stage/Makefile" "$makefile"
printf '%s\n' 'fedfad51acc2+inkletter-xz' > "$stage/source/src/runtime/version"

image="inkletter-type2-xz:${revision}-$1"
docker build --platform "linux/$platform" -f "$dockerfile" -t "$image" "$stage/source"
docker run --rm --platform "linux/$platform" --entrypoint bash --workdir /ws \
  --mount "type=bind,source=$stage/source,target=/ws,readonly" \
  --mount "type=bind,source=$stage/built,target=/ws/out" \
  "$image" scripts/build-runtime.sh
install -m 755 "$stage/built/runtime-$machine" "$output/runtime-$machine"
