#!/bin/bash
# Builds the Rust core (libmd_editor.a) for the architectures Xcode is building and puts the
# result in $DERIVED_FILE_DIR/rust/. Run from the MDEditorHelper target's "Build Rust core" phase.
set -euo pipefail

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v cargo >/dev/null 2>&1; then
  echo "error: cargo not found. Install Rust (https://rustup.rs) and rebuild." >&2
  exit 1
fi

# Xcode exports its own SDK/compiler settings; Rust should use its defaults.
unset SDKROOT CC CXX LD LDPLUSPLUS 2>/dev/null || true

cd "$SRCROOT"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"
OUT="$DERIVED_FILE_DIR/rust"
mkdir -p "$OUT"

libs=()
for arch in ${ARCHS:-$(uname -m)}; do
  case "$arch" in
    arm64)  triple="aarch64-apple-darwin" ;;
    x86_64) triple="x86_64-apple-darwin" ;;
    *) echo "error: unsupported architecture $arch" >&2; exit 1 ;;
  esac
  if command -v rustup >/dev/null 2>&1; then
    rustup target list --installed | grep -qx "$triple" || rustup target add "$triple"
  fi
  cargo build --locked --release --lib --target "$triple" --target-dir "$SRCROOT/target"
  libs+=("$SRCROOT/target/$triple/release/libmd_editor.a")
done

if [ "${#libs[@]}" -eq 1 ]; then
  cp -f "${libs[0]}" "$OUT/libmd_editor.a"
else
  lipo -create "${libs[@]}" -output "$OUT/libmd_editor.a"
fi
echo "Rust core: $OUT/libmd_editor.a"
