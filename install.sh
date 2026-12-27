#!/bin/sh
set -eu
repo=leeguooooo/session-flow
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Darwin-x86_64) platform=darwin-x64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) echo "unsupported platform (tmux runtime requires macOS/Linux)" >&2; exit 1 ;;
esac
requested="${SFLOW_VERSION:-}"
if [ -n "$requested" ]; then
  requested="${requested#v}"
  printf '%s\n' "$requested" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "invalid SFLOW_VERSION" >&2; exit 1; }
  base="https://github.com/$repo/releases/download/v$requested"
else
  base="https://github.com/$repo/releases/latest/download"
fi
stage=$(mktemp -d)
next=""
trap 'rm -rf "$stage"; [ -z "$next" ] || rm -f "$next"' EXIT HUP INT TERM
archive="sflow-$platform.tar.gz"
curl -fsSL "$base/$archive" -o "$stage/$archive"
curl -fsSL "$base/$archive.sha256" -o "$stage/$archive.sha256"
(
  cd "$stage"
  # Check the downloaded archive itself, never a path selected by the sidecar.
  expected=$(awk -v name="$archive" '
    NR != 1 || NF != 2 || length($1) != 64 || $1 ~ /[^0-9a-fA-F]/ || ($2 != name && $2 != "*" name) {exit 1}
    {print tolower($1)}
    END {if (NR != 1) exit 1}
  ' "$archive.sha256") || { echo "invalid SHA-256 record for $archive" >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    result=$(sha256sum "$archive")
  else
    result=$(shasum -a 256 "$archive")
  fi
  [ "${result%% *}" = "$expected" ] || { echo "SHA-256 mismatch for $archive" >&2; exit 1; }
  tar -xzf "$archive"
)
destination="${SFLOW_INSTALL_DIR:-$HOME/.local/bin}"
mkdir -p "$destination"
actual=$("$stage/sflow" version)
[ -z "$requested" ] || [ "$actual" = "$requested" ] || { echo "downloaded version $actual, expected $requested" >&2; exit 1; }
# Same-filesystem rename: existing processes keep their executable, and a failed
# download/check never truncates the installed binary.
next=$(mktemp "$destination/.sflow.XXXXXX")
install -m 755 "$stage/sflow" "$next"
mv -f "$next" "$destination/sflow"
next=""
echo "installed $destination/sflow"
"$destination/sflow" version
# The skill is embedded in the binary, so it always matches this version.
if [ "${SFLOW_INSTALL_SKILLS:-1}" != "0" ]; then
  "$destination/sflow" skill install </dev/null || echo "warning: skill setup failed; rerun: sflow skill install" >&2
fi
echo "remote hosts are unchanged; inspect: sflow hosts upgrade --check; align them: sflow hosts upgrade"
# sflow itself is installed; say what a first run will still need.
missing=0
command -v tmux >/dev/null 2>&1 || { missing=1; echo "note: tmux not found; install it with 'brew install tmux' (macOS) or 'sudo apt install tmux' (Debian/Ubuntu)"; }
command -v ocs >/dev/null 2>&1 || { missing=1; echo "note: ocs not found; install it with: curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh"; }
command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1 || { missing=1; echo "note: neither claude nor codex found; install and sign in to the agent CLIs your workflows use"; }
[ "$missing" = 0 ] && echo "tmux, ocs and an agent CLI found"
exit 0
