#!/usr/bin/env bash
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
#
# Runs as root inside the build VM that `setup.sh desktop` boots on a copy of the tools image. setup.sh copies this
# directory to /var/tmp/gbot-desktop, with Chrome for Testing's chrome-linux64.zip next to this script.
# Usage: install.sh SCREEN PACKAGE...   (SCREEN is WIDTHxHEIGHT, such as 1280x800)
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCREEN=$1
shift

apt_install() {
	apt-get install -y -q --no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}

echo "== Ubuntu packages: $*"
apt-get update -q
apt_install "$@"

echo "== Chrome for Testing in /opt/chrome"
rm -rf /opt/chrome "$HERE/chrome-linux64"
unzip -q "$HERE/chrome-linux64.zip" -d "$HERE"
mkdir -p /opt
mv "$HERE/chrome-linux64" /opt/chrome
# Chrome sandboxes its renderers with user namespaces when the kernel allows them, and otherwise with this setuid helper,
# which it looks for next to its binary under this name.
mv /opt/chrome/chrome_sandbox /opt/chrome/chrome-sandbox
chown root:root /opt/chrome/chrome-sandbox
chmod 4755 /opt/chrome/chrome-sandbox

# Chrome lists the Debian packages it needs in deb.deps. An empty package that depends on them lets apt choose this
# release's packages for them, such as libasound2t64 for libasound2.
mkdir -p "$HERE/chrome-deps/DEBIAN"
cat >"$HERE/chrome-deps/DEBIAN/control" <<EOF
Package: gbot-chrome-deps
Version: 1
Architecture: amd64
Maintainer: gbot
Description: The packages that Chrome for Testing in /opt/chrome needs
Depends: $(paste -sd, /opt/chrome/deb.deps | sed 's/,/, /g')
EOF
dpkg-deb --build "$HERE/chrome-deps" "$HERE/gbot-chrome-deps.deb" >/dev/null
apt_install "$HERE/gbot-chrome-deps.deb"
apt-get clean
missing=$(ldd /opt/chrome/chrome | grep 'not found' || true)
if [ -n "$missing" ]; then
	printf 'Chrome cannot find these libraries:\n%s\n' "$missing" >&2
	exit 1
fi

# gbot-cdp.service passes the host's DevTools connections to Chrome with systemd's own proxy.
[ -x /usr/lib/systemd/systemd-socket-proxyd ] || { echo "this image has no systemd-socket-proxyd" >&2; exit 1; }

echo "== Playwright's MCP server"
# Against the desktop's own Chrome (gbot-playwright-mcp), so it downloads no browser.
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --global --no-fund --no-audit "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION:?}"
command -v playwright-mcp >/dev/null || { echo "npm installed no playwright-mcp" >&2; exit 1; }

echo "== The agent user and its desktop"
id agent >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --comment "gbot desktop" agent
cp -R "$HERE/files/." /
mkdir -p /etc/gbot
printf 'GBOT_SCREEN=%s\n' "$SCREEN" >/etc/gbot/desktop.env
cp -R "$HERE/home/." /home/agent/
# Openbox's default settings, with one workspace instead of four, so no window is ever out of sight on another one.
mkdir -p /home/agent/.config/openbox
sed 's#<number>4</number>#<number>1</number>#' /etc/xdg/openbox/rc.xml >/home/agent/.config/openbox/rc.xml
chown -R agent:agent /home/agent
systemctl enable gbot-display.service gbot-wm.service gbot-panel.service gbot-vnc.service gbot-cdp.socket

echo "== Done: $(/opt/chrome/chrome --version | sed 's/ *$//'), screen $SCREEN, $(df -h / | awk 'NR == 2 {print $4}') free on /"
