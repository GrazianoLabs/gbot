#!/usr/bin/env bash
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
#
# Prepare a Linux host with KVM (such as nucbox) to run gbot's Firecracker microVMs, then boot one to prove it works.
# Run it as your normal user; it calls sudo only for the network step. See "On a new machine" in docs/PROGRAMMERS_MANUAL.md, section 10.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=versions.env
. "$HERE/versions.env"

FC_HOME="${GBOT_FC_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/gbot/firecracker}"
KVM_DEVICE="${GBOT_FC_KVM_DEVICE:-/dev/kvm}"
# 'network' makes TAPS tap devices, TAP_PREFIX0 to TAP_PREFIX<TAPS-1>, one microVM each. Device i has the /30 that is
# i * 4 addresses after HOST_IP's: host 172.16.0.1 and guest .2 for the first, then .5 and .6, and so on. The build and
# smoke-test VMs use the first.
TAP_PREFIX="${GBOT_FC_TAP_PREFIX:-gbot-tap}"
TAPS="${GBOT_FC_TAPS:-4}"
TAP="${TAP_PREFIX}0"
HOST_IP="${GBOT_FC_HOST_IP:-172.16.0.1}"
GUEST_IP="${GBOT_FC_GUEST_IP:-172.16.0.2}"
ROOTFS_SIZE="${GBOT_FC_ROOTFS_SIZE:-4G}"
DNS="${GBOT_FC_DNS:-1.1.1.1 8.8.8.8}"
VCPUS="${GBOT_FC_VCPUS:-2}"
MEM_MIB="${GBOT_FC_MEM_MIB:-1024}"
# Ubuntu packages baked into the tools image, on top of Node.js from versions.env.
PACKAGES="${GBOT_FC_PACKAGES:-git build-essential python3-pip python3-venv jq ripgrep unzip zip wget xz-utils less vim-tiny file procps ca-certificates}"
# Ubuntu packages for the desktop image, on top of the tools image and Chrome for Testing from versions.env.
DESKTOP_PACKAGES="${GBOT_FC_DESKTOP_PACKAGES:-xvfb x11-utils x11-xserver-utils openbox tint2 xterm xdotool imagemagick x11vnc fonts-dejavu-core fonts-liberation fonts-noto-cjk fonts-noto-color-emoji}"
SCREEN="${GBOT_FC_SCREEN:-1280x800}"

S3="https://s3.amazonaws.com/spec.ccfc.min"
RELEASES="https://github.com/firecracker-microvm/firecracker/releases/download"
NODE_DIST="https://nodejs.org/dist"
CHROME_DIST="https://storage.googleapis.com/chrome-for-testing-public"
SELF="$HERE/$(basename "${BASH_SOURCE[0]}")"
KEY="$FC_HOME/keys/id_ed25519"
KNOWN_HOSTS="$FC_HOME/keys/known_hosts"
BASE_IMAGE="$FC_HOME/images/${GUEST_ROOTFS%.squashfs}.ext4"
TOOLS_IMAGE="$FC_HOME/images/${GUEST_ROOTFS%.squashfs}-tools.ext4"
DESKTOP_IMAGE="$FC_HOME/images/${GUEST_ROOTFS%.squashfs}-desktop.ext4"
DESKTOP_DIR="$HERE/desktop"
# What 'jailer' installs. gbot-jail and packages/computer/src/firecracker.ts name the same paths.
JAIL_HELPER=/usr/local/sbin/gbot-jail
JAIL_LIB=/usr/local/lib/gbot-jail
JAIL_BASE=/srv/gbot
JAIL_SUDOERS=/etc/sudoers.d/gbot-jail
JAIL_CGROUP=/sys/fs/cgroup/gbot

usage() {
	cat <<EOF
Usage: $0 [command]

Commands (default: all):
  all           check, install, network, tools, then smoke
  check         report whether this host can run Firecracker; changes nothing
  install       download Firecracker $FIRECRACKER_VERSION, the jailer, guest kernel and rootfs into GBOT_FC_HOME,
                verify each SHA-256, and build the guest disk image with an SSH key (no sudo needed with fakeroot)
  network       create $TAPS tap devices (${TAP_PREFIX}0 and up) owned by $(id -un), one per microVM; turn on IPv4
                forwarding and add NAT rules (uses sudo)
  network-down  undo what 'network' did
  jailer        let $(id -un) run microVMs under Firecracker's jailer, for firecrackerComputer({ jailer: true }): install
                the gbot-jail helper, root-owned copies of Firecracker and the jailer, the jails' directory $JAIL_BASE,
                and a sudoers rule that lets $(id -un) run gbot-jail, and nothing else, without a password (uses sudo)
  jailer-down   undo what 'jailer' did
  tools         build the tools image that agents' VMs start from: boot the guest image once, install git, build
                tools, Python tooling, ripgrep, jq and Node.js $NODE_VERSION inside it, and save it (no sudo)
  desktop       build the desktop image from the tools image: a ${SCREEN} virtual screen, Openbox, Tint2, xdotool,
                ImageMagick, x11vnc and Chrome for Testing $CHROME_VERSION, run by an unprivileged 'agent' user, with
                Chrome's DevTools on the guest's port 9223 for browser use (no sudo)
  smoke         boot one microVM, run a command in it over SSH, and shut it down
  smoke desktop the same on the desktop image; also open Chrome, reach its DevTools and save a screenshot
  help          show this text

Environment:
  GBOT_FC_HOME         where everything is installed (now: $FC_HOME)
  GBOT_FC_TAPS         how many tap devices 'network' makes, so how many microVMs can run at once (default 4)
  GBOT_FC_TAP_PREFIX   tap device names, followed by 0, 1, ... (default gbot-tap)
  GBOT_FC_HOST_IP      host side of the first tap device's /30 (default 172.16.0.1); each next device takes the
                       next /30
  GBOT_FC_GUEST_IP     guest address in the same /30 (default 172.16.0.2)
  GBOT_FC_HOST_IFACE   interface to NAT out of (default: the one with the default route)
  GBOT_FC_ROOTFS_SIZE  guest disk size, sparse (default 4G)
  GBOT_FC_DNS          nameservers written into the guest (default "1.1.1.1 8.8.8.8")
  GBOT_FC_VCPUS        vCPUs for the smoke-test and build VMs (default 2)
  GBOT_FC_MEM_MIB      memory for the smoke-test and build VMs in MiB (default 1024, and 2048 for 'smoke desktop')
  GBOT_FC_PACKAGES     Ubuntu packages for the tools image (default: $PACKAGES)
  GBOT_FC_DESKTOP_PACKAGES
                       Ubuntu packages for the desktop image (default: $DESKTOP_PACKAGES)
  GBOT_FC_SCREEN       the desktop's screen size, WIDTHxHEIGHT (default 1280x800)
EOF
}

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
is_root() { [ "$(id -u)" -eq 0 ]; }
as_root() {
	if is_root; then "$@"; else sudo -- "$@"; fi
}

# Debian and Ubuntu package for each command the script uses.
package_for() {
	case "$1" in
	unsquashfs) echo squashfs-tools ;;
	mkfs.ext4 | e2fsck) echo e2fsprogs ;;
	xz) echo xz-utils ;;
	ssh | ssh-keygen) echo openssh-client ;;
	ip) echo iproute2 ;;
	sha256sum) echo coreutils ;;
	*) echo "$1" ;;
	esac
}

need() {
	local missing=() tool
	for tool in "$@"; do have "$tool" || missing+=("$tool"); done
	[ "${#missing[@]}" -eq 0 ] && return 0
	local packages=() m
	for m in "${missing[@]}"; do packages+=("$(package_for "$m")"); done
	die "missing ${missing[*]}; install with: sudo apt install ${packages[*]}"
}

require_host() {
	if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then die "needs Linux on x86_64 (found $(uname -sm))"; fi
	if is_root && [ -n "${SUDO_USER:-}" ]; then
		die "run this as your normal user, not with sudo; it calls sudo itself where it must"
	fi
}

ip_valid() { [[ $1 =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; }
ip_to_int() {
	local a b c d
	IFS=. read -r a b c d <<<"$1"
	echo $(((a << 24) | (b << 16) | (c << 8) | d))
}
int_to_ip() { echo "$((($1 >> 24) & 255)).$((($1 >> 16) & 255)).$((($1 >> 8) & 255)).$(($1 & 255))"; }
# The guest's MAC encodes its IP, which is what the image's fcnet service expects (06:00 + four address bytes).
mac_for() {
	local a b c d
	IFS=. read -r a b c d <<<"$1"
	printf '06:00:%02x:%02x:%02x:%02x' "$a" "$b" "$c" "$d"
}
check_addresses() {
	ip_valid "$HOST_IP" || die "GBOT_FC_HOST_IP is not an IPv4 address: $HOST_IP"
	ip_valid "$GUEST_IP" || die "GBOT_FC_GUEST_IP is not an IPv4 address: $GUEST_IP"
	[[ $TAPS =~ ^[1-9][0-9]?$ ]] || die "GBOT_FC_TAPS must be a number from 1 to 99, got $TAPS"
	[[ $TAP_PREFIX =~ ^[a-z][a-z0-9-]{0,11}$ ]] || die "GBOT_FC_TAP_PREFIX must be a short lowercase name, got $TAP_PREFIX"
	local host guest
	host=$(ip_to_int "$HOST_IP")
	guest=$(ip_to_int "$GUEST_IP")
	if [ $((host & 0xFFFFFFFC)) -ne $((guest & 0xFFFFFFFC)) ] || [ "$host" -eq "$guest" ]; then
		die "GBOT_FC_HOST_IP ($HOST_IP) and GBOT_FC_GUEST_IP ($GUEST_IP) must be two addresses in one /30"
	fi
}

# tap_owner [NAME]: the uid that owns tap device NAME (default the first), or "none".
tap_owner() { cat "/sys/class/net/${1:-$TAP}/owner" 2>/dev/null || echo none; }
default_iface() { ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}'; }

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# fetch URL DEST SHA256: download once, verify, and keep the verified file.
fetch() {
	local url=$1 dest=$2 sum=$3 progress=-sS
	if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$sum" ]; then
		ok "$(basename "$dest") (already downloaded, SHA-256 matches)"
		return
	fi
	[ -t 2 ] && progress=--progress-bar
	curl -fL --retry 3 "$progress" -o "$dest.part" "$url"
	if [ "$(sha256_of "$dest.part")" != "$sum" ]; then
		rm -f "$dest.part"
		die "SHA-256 mismatch for $url (expected $sum)"
	fi
	mv "$dest.part" "$dest"
	ok "$(basename "$dest") (SHA-256 matches)"
}

cmd_check() {
	step "Checking whether this host can run Firecracker"
	local failed=0 user
	user=$(id -un)
	if [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ]; then
		ok "Linux on x86_64"
	else
		bad "needs Linux on x86_64 (found $(uname -sm))"
		failed=1
	fi
	if grep -qwE 'vmx|svm' /proc/cpuinfo 2>/dev/null; then
		ok "CPU reports hardware virtualization (vmx or svm)"
	else
		bad "the CPU does not report vmx or svm; turn on VT-x or AMD-V in the firmware"
		failed=1
	fi
	if [ ! -e "$KVM_DEVICE" ]; then
		bad "$KVM_DEVICE not found; load kvm_intel or kvm_amd (on a cloud VM, use one with nested virtualization)"
		failed=1
	elif [ -r "$KVM_DEVICE" ] && [ -w "$KVM_DEVICE" ]; then
		ok "$KVM_DEVICE is readable and writable by $user"
	else
		bad "$user cannot open $KVM_DEVICE read-write; run: sudo usermod -aG kvm $user (then log in again)"
		failed=1
	fi
	if [ -r /dev/net/tun ] && [ -w /dev/net/tun ]; then
		ok "/dev/net/tun is usable by $user"
	else
		bad "$user cannot open /dev/net/tun read-write, which the microVM's network needs; load the tun module"
		failed=1
	fi

	local tools=(curl tar sha256sum unsquashfs mkfs.ext4 ssh ssh-keygen ip iptables) missing=() packages=() t
	for t in "${tools[@]}"; do have "$t" || missing+=("$t"); done
	if [ "${#missing[@]}" -eq 0 ]; then
		ok "tools: ${tools[*]}"
	else
		for t in "${missing[@]}"; do packages+=("$(package_for "$t")"); done
		bad "missing ${missing[*]}; install with: sudo apt install ${packages[*]}"
		failed=1
	fi
	if is_root || have fakeroot; then
		ok "can build the guest image without sudo"
	elif have sudo; then
		note "note  install fakeroot to build the guest image without sudo (sudo apt install fakeroot)"
	else
		bad "building the guest image needs root, fakeroot or sudo"
		failed=1
	fi
	if [ -x "$JAIL_HELPER" ]; then
		ok "the jailer is set up ($JAIL_HELPER)"
	else
		note "note  '$0 jailer' sets up the jailer, for firecrackerComputer({ jailer: true })"
	fi

	local dir=$FC_HOME avail_kib
	while [ ! -d "$dir" ]; do dir=$(dirname "$dir"); done
	avail_kib=$(df -Pk "$dir" | awk 'NR == 2 {print $4}')
	if [ "$avail_kib" -ge $((3 * 1024 * 1024)) ]; then
		ok "$((avail_kib / 1024 / 1024)) GiB free for $FC_HOME"
	else
		bad "only $((avail_kib / 1024)) MiB free at $dir; the install and the tools image need about 3 GiB"
		failed=1
	fi

	if [ "$failed" -eq 0 ]; then
		note "This host is ready."
	else
		note "Fix the failures above, then run '$0 check' again."
	fi
	return "$failed"
}

cmd_install() {
	require_host
	need curl tar sha256sum unsquashfs mkfs.ext4 ssh-keygen
	mkdir -p "$FC_HOME/bin" "$FC_HOME/kernels" "$FC_HOME/images" "$FC_HOME/keys" "$FC_HOME/downloads"

	step "Firecracker $FIRECRACKER_VERSION and jailer"
	local tgz="firecracker-$FIRECRACKER_VERSION-x86_64.tgz"
	fetch "$RELEASES/$FIRECRACKER_VERSION/$tgz" "$FC_HOME/downloads/$tgz" "$FIRECRACKER_TGZ_SHA256"
	local unpack
	unpack=$(mktemp -d)
	tar -xzf "$FC_HOME/downloads/$tgz" -C "$unpack"
	local release="$unpack/release-$FIRECRACKER_VERSION-x86_64"
	install -m 0755 "$release/firecracker-$FIRECRACKER_VERSION-x86_64" "$FC_HOME/bin/firecracker"
	install -m 0755 "$release/jailer-$FIRECRACKER_VERSION-x86_64" "$FC_HOME/bin/jailer"
	rm -rf "$unpack"
	ok "$("$FC_HOME/bin/firecracker" --version | head -n 1) in $FC_HOME/bin"

	step "Guest kernel $GUEST_KERNEL"
	fetch "$S3/$FC_CI_ARTIFACTS/x86_64/$GUEST_KERNEL" "$FC_HOME/kernels/$GUEST_KERNEL" "$GUEST_KERNEL_SHA256"
	ln -sfn "kernels/$GUEST_KERNEL" "$FC_HOME/vmlinux"

	step "SSH key for the guest"
	if [ -f "$KEY" ]; then
		ok "$KEY (kept)"
	else
		ssh-keygen -q -t ed25519 -N '' -C "gbot-firecracker@$(hostname)" -f "$KEY"
		ok "$KEY (new)"
	fi

	step "Guest root filesystem from $GUEST_ROOTFS"
	local squashfs="$FC_HOME/downloads/$GUEST_ROOTFS"
	fetch "$S3/$FC_CI_ARTIFACTS/x86_64/$GUEST_ROOTFS" "$squashfs" "$GUEST_ROOTFS_SHA256"
	local image=$BASE_IMAGE stamp
	stamp="$GUEST_ROOTFS_SHA256 $(ssh-keygen -lf "$KEY.pub" | awk '{print $2}') $ROOTFS_SIZE $DNS"
	if [ -f "$image" ] && [ -f "$KNOWN_HOSTS" ] && [ "$(cat "$image.stamp" 2>/dev/null)" = "$stamp" ]; then
		ok "$image (already built)"
	else
		build_image "$squashfs" "$image"
		printf '%s\n' "$stamp" >"$image.stamp"
	fi
	point_rootfs >/dev/null
	note "Installed in $FC_HOME. Next: '$0 network', then '$0 tools' and '$0 smoke'."
}

# What the tools image is built from: the base image's stamp, Node.js and the package list. 'tools' builds it again when
# any of them changes.
tools_stamp() {
	cat "$BASE_IMAGE.stamp"
	printf 'node %s %s\npackages %s\n' "$NODE_VERSION" "$NODE_TARBALL_SHA256" "$PACKAGES"
}

# Whether the tools image exists and was built on the current base image.
tools_current() {
	[ -f "$TOOLS_IMAGE" ] && [ -f "$TOOLS_IMAGE.stamp" ] && [ -f "$BASE_IMAGE.stamp" ] &&
		[ "$(head -n 1 "$TOOLS_IMAGE.stamp")" = "$(cat "$BASE_IMAGE.stamp")" ]
}

# rootfs.ext4 is the image new microVM disks are copied from: the tools image if it was built on the current base
# image, else the base image.
point_rootfs() {
	local image=$BASE_IMAGE
	if tools_current; then image=$TOOLS_IMAGE; fi
	ln -sfn "images/$(basename "$image")" "$FC_HOME/rootfs.ext4"
	echo "$image"
}

# Unpacking the squashfs and packing the ext4 image must keep root ownership inside the guest, so this part runs as
# root: for real, under fakeroot, or with sudo.
build_image() {
	local squashfs=$1 image=$2 work owner=""
	work=$(mktemp -d "$FC_HOME/build.XXXXXX")
	if is_root; then
		"$SELF" _build-image "$squashfs" "$work" "$KEY.pub" "$ROOTFS_SIZE" "$DNS" ""
	elif have fakeroot; then
		fakeroot -- "$SELF" _build-image "$squashfs" "$work" "$KEY.pub" "$ROOTFS_SIZE" "$DNS" ""
	else
		need sudo
		owner="$(id -u):$(id -g)"
		note "Using sudo to build the image (install fakeroot to avoid this)."
		sudo -- "$SELF" _build-image "$squashfs" "$work" "$KEY.pub" "$ROOTFS_SIZE" "$DNS" "$owner"
	fi
	mv "$work/rootfs.ext4" "$image"
	printf 'gbot-vm %s\n' "$(cut -d' ' -f1,2 "$work/ssh_host_ed25519_key.pub")" >"$KNOWN_HOSTS"
	rm -rf "$work"
	ok "$image ($ROOTFS_SIZE sparse, root key and fresh SSH host keys baked in)"
}

cmd_build_image() {
	local squashfs=$1 work=$2 pub=$3 size=$4 dns=$5 owner=$6 root="$2/root" ns
	unsquashfs -q -d "$root" "$squashfs" >/dev/null
	install -d -m 0700 "$root/root/.ssh"
	install -m 0600 "$pub" "$root/root/.ssh/authorized_keys"
	# The published image ships the same SSH host keys to everyone, so make new ones.
	rm -f "$root"/etc/ssh/ssh_host_*
	ssh-keygen -q -A -f "$root" >/dev/null
	: >"$root/etc/resolv.conf"
	for ns in $dns; do printf 'nameserver %s\n' "$ns" >>"$root/etc/resolv.conf"; done
	echo gbot-vm >"$root/etc/hostname"
	cp "$root/etc/ssh/ssh_host_ed25519_key.pub" "$work/ssh_host_ed25519_key.pub"
	truncate -s "$size" "$work/rootfs.ext4"
	mkfs.ext4 -q -F -L gbot-root -d "$root" "$work/rootfs.ext4"
	rm -rf "$root"
	if [ -n "$owner" ]; then chown "$owner" "$work/rootfs.ext4" "$work/ssh_host_ed25519_key.pub"; fi
}

cmd_network() {
	require_host
	check_addresses
	need ip iptables
	is_root || need sudo
	local user iface state="$FC_HOME/network.env" forward_before i name host guest net names="" nets="" links=""
	user=$(id -un)
	iface=${GBOT_FC_HOST_IFACE:-$(default_iface)}
	[ -n "$iface" ] || die "no default route found; set GBOT_FC_HOST_IFACE to the interface that reaches the internet"

	step "Network: $TAPS tap devices for $user, from $TAP ($HOST_IP/30), NAT to the internet through $iface"
	note "This creates the tap devices, turns on IPv4 forwarding and adds three iptables rules per device, tagged 'gbot'."
	note "They last until the host reboots. '$0 network-down' removes them."
	is_root || note "sudo may ask for your password."

	if [ -f "$state" ]; then
		forward_before=$(sed -n 's/^IP_FORWARD_BEFORE=//p' "$state")
	else
		forward_before=$(cat /proc/sys/net/ipv4/ip_forward)
	fi
	as_root sysctl -q -w net.ipv4.ip_forward=1
	ok "IPv4 forwarding is on"

	for ((i = 0; i < TAPS; i++)); do
		name=$TAP_PREFIX$i
		host=$(int_to_ip $(($(ip_to_int "$HOST_IP") + 4 * i)))
		guest=$(int_to_ip $(($(ip_to_int "$GUEST_IP") + 4 * i)))
		net=$(int_to_ip $(($(ip_to_int "$host") & 0xFFFFFFFC)))
		if ! ip link show "$name" >/dev/null 2>&1; then
			as_root ip tuntap add dev "$name" mode tap user "$user"
		fi
		[ "$(tap_owner "$name")" = "$(id -u)" ] ||
			die "$name exists but is owned by uid $(tap_owner "$name"), not $user; remove it with: sudo ip link del $name"
		if ! ip -4 -o addr show dev "$name" | grep -qF "inet $host/30"; then
			as_root ip addr add "$host/30" dev "$name"
		fi
		as_root ip link set "$name" up
		ok "$name is up with $host/30 (guest $guest) and owned by $user"
		add_rule nat POSTROUTING -s "$net/30" -o "$iface" -j MASQUERADE
		add_rule filter FORWARD -i "$name" -o "$iface" -j ACCEPT
		add_rule filter FORWARD -i "$iface" -o "$name" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
		names+="${names:+ }$name"
		nets+="${nets:+ }$net"
		links+="$name $host $guest"$'\n'
	done

	mkdir -p "$FC_HOME"
	printf 'TAPS=%s\nIFACE=%s\nNETS=%s\nIP_FORWARD_BEFORE=%s\n' "$names" "$iface" "$nets" "$forward_before" >"$state"
	# What firecrackerComputer() picks from: one line per device, "name host-address guest-address".
	printf '%s' "$links" >"$FC_HOME/taps"
	note "Wrote $FC_HOME/taps. Each microVM takes a free device from it. Next: '$0 smoke'."
}

add_rule() {
	local table=$1 chain=$2
	shift 2
	if as_root iptables -t "$table" -C "$chain" "$@" -m comment --comment gbot 2>/dev/null; then
		ok "iptables $table $chain $* (already there)"
	else
		as_root iptables -t "$table" -I "$chain" 1 "$@" -m comment --comment gbot
		ok "iptables $table $chain $*"
	fi
}

delete_rule() {
	local table=$1 chain=$2
	shift 2
	while as_root iptables -t "$table" -C "$chain" "$@" -m comment --comment gbot 2>/dev/null; do
		as_root iptables -t "$table" -D "$chain" "$@" -m comment --comment gbot
	done
}

cmd_network_down() {
	require_host
	need ip iptables
	is_root || need sudo
	local state="$FC_HOME/network.env" names IFACE nets IP_FORWARD_BEFORE name net
	[ -f "$state" ] || die "no $state; nothing to undo"
	# TAP and NET are what 'network' wrote before it made several devices.
	names=$(sed -n 's/^TAPS=//p; s/^TAP=//p' "$state")
	nets=$(sed -n 's/^NETS=//p; s/^NET=//p' "$state")
	IFACE=$(sed -n 's/^IFACE=//p' "$state")
	IP_FORWARD_BEFORE=$(sed -n 's/^IP_FORWARD_BEFORE=//p' "$state")

	step "Removing the gbot network on $names"
	for net in $nets; do delete_rule nat POSTROUTING -s "$net/30" -o "$IFACE" -j MASQUERADE; done
	for name in $names; do
		delete_rule filter FORWARD -i "$name" -o "$IFACE" -j ACCEPT
		delete_rule filter FORWARD -i "$IFACE" -o "$name" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
		if ip link show "$name" >/dev/null 2>&1; then as_root ip link del "$name"; fi
		ok "$name and its iptables rules removed"
	done
	if [ "$IP_FORWARD_BEFORE" = 0 ]; then
		as_root sysctl -q -w net.ipv4.ip_forward=0
		ok "IPv4 forwarding is off again, as it was before"
	fi
	rm -f "$state" "$FC_HOME/taps"
}

cmd_jailer() {
	require_host
	is_root || need sudo
	local user firecracker="$FC_HOME/bin/firecracker" jailer="$FC_HOME/bin/jailer" rule version
	user=$(id -un)
	if [ ! -x "$firecracker" ] || [ ! -x "$jailer" ]; then die "no Firecracker in $FC_HOME/bin; run '$0 install' first"; fi
	[ "$(id -u)" -ne 0 ] || die "run this as the user that runs gbot; the jailed microVMs run as that user"
	[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] ||
		die "/sys/fs/cgroup is not cgroup v2, which the jailed microVMs' memory cap needs"
	version=$("$firecracker" --version | head -n 1)

	step "Jailer: let $user run microVMs under Firecracker's jailer"
	note "This copies $version and its jailer to $JAIL_LIB, installs $JAIL_HELPER, makes $JAIL_BASE for the"
	note "jails, and adds $JAIL_SUDOERS, which lets $user run $JAIL_HELPER, and nothing else, as root"
	note "without a password. '$0 jailer-down' removes them. sudo may ask for your password."

	as_root install -d -o root -g root -m 0755 "$JAIL_LIB" "$JAIL_BASE"
	as_root install -o root -g root -m 0755 "$firecracker" "$JAIL_LIB/firecracker"
	as_root install -o root -g root -m 0755 "$jailer" "$JAIL_LIB/jailer"
	as_root install -o root -g root -m 0755 "$HERE/gbot-jail" "$JAIL_HELPER"
	ok "$JAIL_LIB/firecracker, $JAIL_LIB/jailer and $JAIL_HELPER, owned by root"

	rule=$(mktemp)
	{
		echo "# Written by gbot's infra/firecracker/setup.sh jailer; 'setup.sh jailer-down' removes it."
		echo "# $user may start jailed Firecracker microVMs. gbot-jail runs each one as $user, never as root."
		echo "Defaults!$JAIL_HELPER !use_pty"
		echo "$user ALL=(root) NOPASSWD: $JAIL_HELPER"
	} >"$rule"
	if ! as_root visudo -cqf "$rule"; then
		rm -f "$rule"
		die "visudo rejected the sudoers rule; nothing was added to /etc/sudoers.d"
	fi
	as_root install -o root -g root -m 0440 "$rule" "$JAIL_SUDOERS"
	rm -f "$rule"
	ok "$JAIL_SUDOERS lets $user run $JAIL_HELPER"

	if [ "$(sudo -n "$JAIL_HELPER" check)" = "$version" ]; then
		ok "sudo -n $JAIL_HELPER check runs $version"
	else
		die "sudo -n $JAIL_HELPER check failed; see the message above"
	fi
	ok "$(sudo -n "$JAIL_HELPER" sweep)"
	note "Pass jailer: true to firecrackerComputer(). Run '$0 jailer' again after '$0 install' updates Firecracker."
}

cmd_jailer_down() {
	require_host
	is_root || need sudo
	step "Removing the jailer setup"
	if pgrep -f '^/firecracker --id gbot-' >/dev/null; then
		die "jailed microVMs are still running; stop them first (pgrep -af '^/firecracker --id gbot-')"
	fi
	as_root rm -f "$JAIL_SUDOERS" "$JAIL_HELPER"
	as_root rm -rf --one-file-system "$JAIL_LIB" "$JAIL_BASE"
	ok "removed $JAIL_SUDOERS, $JAIL_HELPER, $JAIL_LIB and $JAIL_BASE"
	if [ -d "$JAIL_CGROUP" ]; then
		# Empty cgroups only; rmdir refuses one that still has processes.
		as_root find "$JAIL_CGROUP" -mindepth 1 -depth -type d -exec rmdir {} + 2>/dev/null || true
		as_root rmdir "$JAIL_CGROUP" 2>/dev/null || true
		ok "removed the cgroups in $JAIL_CGROUP"
	fi
}

ssh_vm() {
	ssh -F /dev/null -i "$KEY" -o BatchMode=yes -o ConnectTimeout=2 -o LogLevel=ERROR -o HostKeyAlias=gbot-vm \
		-o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" "root@$GUEST_IP" "$@"
}

# Everything a microVM boot needs: an install, KVM, and the tap device.
require_vm_host() {
	require_host
	check_addresses
	need ssh
	if [ ! -x "$FC_HOME/bin/firecracker" ] || [ ! -e "$FC_HOME/vmlinux" ] || [ ! -e "$FC_HOME/rootfs.ext4" ]; then
		die "nothing installed in $FC_HOME; run '$0 install' first"
	fi
	if [ ! -r "$KVM_DEVICE" ] || [ ! -w "$KVM_DEVICE" ]; then die "$(id -un) cannot use $KVM_DEVICE; run '$0 check'"; fi
	[ "$(tap_owner)" = "$(id -u)" ] || die "$TAP is missing or not owned by $(id -un); run '$0 network' first"
}

# start_vm KIND IMAGE: boot a microVM on a copy of IMAGE in a new run directory, and wait until it answers SSH.
# Sets RUN, FC_PID and BOOT_MS. finish_vm removes the run directory; if the script exits before that, vm_cleanup stops
# the VM and keeps the directory for its logs.
start_vm() {
	local kind=$1 image=$2 started now
	mkdir -p "$FC_HOME/runs"
	RUN=$(mktemp -d "$FC_HOME/runs/$kind.XXXXXX")
	FC_PID=""
	trap vm_cleanup EXIT
	# Each VM writes to its own copy of the disk, so the installed image stays clean.
	cp --sparse=always "$(readlink -f "$image")" "$RUN/rootfs.ext4"
	cat >"$RUN/vm.json" <<EOF
{
  "boot-source": {
    "kernel_image_path": "$(readlink -f "$FC_HOME/vmlinux")",
    "boot_args": "console=ttyS0 reboot=k panic=1 ip=$GUEST_IP::$HOST_IP:255.255.255.252::eth0:off"
  },
  "drives": [
    { "drive_id": "rootfs", "path_on_host": "$RUN/rootfs.ext4", "is_root_device": true, "is_read_only": false }
  ],
  "network-interfaces": [
    { "iface_id": "eth0", "guest_mac": "$(mac_for "$GUEST_IP")", "host_dev_name": "$TAP" }
  ],
  "machine-config": { "vcpu_count": $VCPUS, "mem_size_mib": $MEM_MIB }
}
EOF
	started=$(date +%s%N)
	"$FC_HOME/bin/firecracker" --no-api --config-file "$RUN/vm.json" </dev/null >"$RUN/console.log" 2>&1 &
	FC_PID=$!

	local deadline=$((SECONDS + 60))
	until ssh_vm true 2>/dev/null; do
		kill -0 "$FC_PID" 2>/dev/null || die "firecracker exited during boot; console output is in $RUN/console.log"
		[ "$SECONDS" -lt "$deadline" ] || die "no SSH answer from $GUEST_IP within 60 s; console output is in $RUN/console.log"
		sleep 0.2
	done
	now=$(date +%s%N)
	BOOT_MS=$(((now - started) / 1000000))
}

# stop_vm SECONDS: shut the guest down from inside (with reboot=k, Firecracker then exits). Fails if it is still running
# after SECONDS.
stop_vm() {
	local tries=$(($1 * 5)) _
	ssh_vm 'sync; reboot' 2>/dev/null || true
	for _ in $(seq 1 "$tries"); do
		kill -0 "$FC_PID" 2>/dev/null || return 0
		sleep 0.2
	done
	return 1
}

kill_vm() {
	if [ -n "${FC_PID:-}" ] && kill -0 "$FC_PID" 2>/dev/null; then
		kill "$FC_PID" 2>/dev/null || true
		wait "$FC_PID" 2>/dev/null || true
	fi
	FC_PID=""
}

finish_vm() {
	kill_vm
	rm -rf "$RUN"
	RUN=""
}

vm_cleanup() {
	kill_vm
	if [ -n "${RUN:-}" ]; then
		rm -f "$RUN/rootfs.ext4"
		printf 'Kept %s for its logs and VM config.\n' "$RUN" >&2
	fi
}

cmd_tools() {
	require_vm_host
	need curl sha256sum xz e2fsck
	if [ ! -f "$BASE_IMAGE" ] || [ ! -f "$BASE_IMAGE.stamp" ]; then die "no $BASE_IMAGE; run '$0 install' first"; fi
	local stamp
	stamp=$(tools_stamp)
	if [ -f "$TOOLS_IMAGE" ] && [ "$(cat "$TOOLS_IMAGE.stamp" 2>/dev/null)" = "$stamp" ]; then
		step "Tools image"
		ok "$TOOLS_IMAGE (already built)"
		note "rootfs.ext4 points to $(basename "$(point_rootfs)")."
		return
	fi

	step "Node.js $NODE_VERSION for the guest"
	local node="node-$NODE_VERSION-linux-x64.tar.xz"
	mkdir -p "$FC_HOME/downloads"
	fetch "$NODE_DIST/$NODE_VERSION/$node" "$FC_HOME/downloads/$node" "$NODE_TARBALL_SHA256"

	step "Building the tools image from ${GUEST_ROOTFS%.squashfs} ($VCPUS vCPUs, $MEM_MIB MiB)"
	start_vm tools "$BASE_IMAGE"
	ok "booted the build VM in $BOOT_MS ms"
	local log="$RUN/build.log"
	note "installing $PACKAGES (output in $log)"
	# The guest image ships without dpkg's database and apt's directories, so apt sees nothing installed and also
	# installs the requested packages' dependencies, over the copies already in the image.
	# shellcheck disable=SC2086 # one argument per package
	ssh_vm 'bash -s' -- $PACKAGES >"$log" 2>&1 <<'GUEST' || die "installing the packages failed; the end of $log says why"
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
mkdir -p /var/cache/apt/archives/partial /var/lib/apt/lists/partial /var/lib/dpkg/info /var/lib/dpkg/updates /var/log
[ -e /var/lib/dpkg/status ] || : >/var/lib/dpkg/status
apt-get update -q
apt-get install -y -q --no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
apt-get clean
GUEST
	ok "installed $(grep -c '^Setting up ' "$log") packages, with dependencies"

	# Unpacked into /usr/local, so node, npm and npx are on the default PATH and global npm installs land there too.
	xz -dc "$FC_HOME/downloads/$node" |
		ssh_vm 'tar -xf - -C /usr/local --strip-components=1 --no-same-owner &&
			mkdir -p /usr/local/share/doc/node && mv /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md /usr/local/share/doc/node/' \
			>>"$log" 2>&1 || die "installing Node.js failed; the end of $log says why"
	ok "Node.js $(ssh_vm 'node --version'), npm $(ssh_vm 'npm --version')"

	# A record of what is in the image, in the guest and next to the image.
	local manifest="$RUN/manifest"
	{
		printf 'gbot tools image, built %s by infra/firecracker/setup.sh tools\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
		printf 'base: %s (sha256 %s)\n' "$GUEST_ROOTFS" "$GUEST_ROOTFS_SHA256"
		printf 'node: %s (sha256 %s)\n' "$NODE_VERSION" "$NODE_TARBALL_SHA256"
		printf 'packages:\n'
		ssh_vm "dpkg-query -W -f='  \${Package} \${Version}\n' $PACKAGES"
	} >"$manifest"
	ssh_vm 'cat >/etc/gbot-image' <"$manifest"

	stop_vm 30 || die "the build VM did not shut down in 30 s, so its disk may be incomplete"
	e2fsck -fn "$RUN/rootfs.ext4" >>"$log" 2>&1 || die "the built disk failed e2fsck; see $log"
	ok "the build VM shut down and its disk is clean"

	mv "$RUN/rootfs.ext4" "$TOOLS_IMAGE"
	cp "$manifest" "$TOOLS_IMAGE.manifest"
	printf '%s\n' "$stamp" >"$TOOLS_IMAGE.stamp"
	finish_vm
	ok "$TOOLS_IMAGE (what is in it: $TOOLS_IMAGE.manifest)"
	note "rootfs.ext4 points to $(basename "$(point_rootfs)"). An agent's disk is copied from it when the agent's VM"
	note "first boots, so agents started before now keep their old disk until you delete its disk.ext4."
}

# What the desktop image is built from: the tools image's stamp, Chrome, the package list, the screen size and the
# files in infra/firecracker/desktop. 'desktop' builds it again when any of them changes.
desktop_stamp() {
	local files
	files=$(cd "$DESKTOP_DIR" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
	cat "$TOOLS_IMAGE.stamp"
	printf 'chrome %s %s\ndesktop-packages %s\nscreen %s\ndesktop-files %s\nplaywright-mcp %s\n' \
		"$CHROME_VERSION" "$CHROME_ZIP_SHA256" "$DESKTOP_PACKAGES" "$SCREEN" "$files" "$PLAYWRIGHT_MCP_VERSION"
}

cmd_desktop() {
	require_vm_host
	need curl sha256sum tar e2fsck
	[[ $SCREEN =~ ^[1-9][0-9]{2,3}x[1-9][0-9]{2,3}$ ]] || die "GBOT_FC_SCREEN must be WIDTHxHEIGHT, such as 1280x800, not $SCREEN"
	tools_current || die "no tools image built on the current base image; run '$0 tools' first"
	local stamp
	stamp=$(desktop_stamp)
	if [ -f "$DESKTOP_IMAGE" ] && [ "$(cat "$DESKTOP_IMAGE.stamp" 2>/dev/null)" = "$stamp" ]; then
		step "Desktop image"
		ln -sfn "images/$(basename "$DESKTOP_IMAGE")" "$FC_HOME/desktop.ext4"
		ok "$DESKTOP_IMAGE (already built)"
		return
	fi

	step "Chrome for Testing $CHROME_VERSION for the guest"
	local zip="$FC_HOME/downloads/chrome-linux64-$CHROME_VERSION.zip"
	mkdir -p "$FC_HOME/downloads"
	fetch "$CHROME_DIST/$CHROME_VERSION/linux64/chrome-linux64.zip" "$zip" "$CHROME_ZIP_SHA256"

	step "Building the desktop image from the tools image ($VCPUS vCPUs, $MEM_MIB MiB)"
	start_vm desktop "$TOOLS_IMAGE"
	ok "booted the build VM in $BOOT_MS ms"
	local log="$RUN/build.log" work=/var/tmp/gbot-desktop
	ssh_vm "rm -rf $work && mkdir -p $work"
	tar -C "$DESKTOP_DIR" -cf - . | ssh_vm "tar -xf - -C $work --no-same-owner"
	ssh_vm "cat >$work/chrome-linux64.zip" <"$zip"
	note "installing $DESKTOP_PACKAGES, Chrome and the desktop services (output in $log)"
	# shellcheck disable=SC2086 # one argument per package
	ssh_vm env PLAYWRIGHT_MCP_VERSION="$PLAYWRIGHT_MCP_VERSION" bash "$work/install.sh" "$SCREEN" $DESKTOP_PACKAGES >"$log" 2>&1 ||
		die "building the desktop failed; the end of $log says why"
	ok "installed $(grep -c '^Setting up ' "$log") packages, with dependencies"
	ok "$(ssh_vm '/opt/chrome/chrome --version' | sed 's/ *$//') in /opt/chrome, for user agent"
	ok "Playwright MCP $(ssh_vm 'playwright-mcp --version' | sed 's/ *$//'), as gbot-playwright-mcp"

	local manifest="$RUN/manifest"
	{
		cat "$TOOLS_IMAGE.manifest"
		printf '\ngbot desktop image, built %s by infra/firecracker/setup.sh desktop\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
		printf 'chrome: Chrome for Testing %s (sha256 %s), in /opt/chrome\n' "$CHROME_VERSION" "$CHROME_ZIP_SHA256"
		printf 'screen: %s\n' "$SCREEN"
		printf 'playwright-mcp: @playwright/mcp %s, as /usr/local/bin/gbot-playwright-mcp\n' "$PLAYWRIGHT_MCP_VERSION"
		printf 'desktop packages:\n'
		ssh_vm "dpkg-query -W -f='  \${Package} \${Version}\n' $DESKTOP_PACKAGES"
	} >"$manifest"
	ssh_vm 'cat >/etc/gbot-image' <"$manifest"
	ssh_vm "rm -rf $work"
	note "$(ssh_vm "df -h / | awk 'NR == 2 {print \$4}'") free on the guest's disk"

	stop_vm 30 || die "the build VM did not shut down in 30 s, so its disk may be incomplete"
	e2fsck -fn "$RUN/rootfs.ext4" >>"$log" 2>&1 || die "the built disk failed e2fsck; see $log"
	ok "the build VM shut down and its disk is clean"

	mv "$RUN/rootfs.ext4" "$DESKTOP_IMAGE"
	cp "$manifest" "$DESKTOP_IMAGE.manifest"
	printf '%s\n' "$stamp" >"$DESKTOP_IMAGE.stamp"
	finish_vm
	ln -sfn "images/$(basename "$DESKTOP_IMAGE")" "$FC_HOME/desktop.ext4"
	ok "$DESKTOP_IMAGE (what is in it: $DESKTOP_IMAGE.manifest)"
	note "Agents use it with firecrackerComputer({ image: \"desktop\", memMib: 2048 }). Next: '$0 smoke desktop'."
}

# The desktop part of 'smoke desktop': the desktop services, the screen, input, VNC, and Chrome, with a screenshot.
smoke_desktop() {
	local services="gbot-display gbot-wm gbot-panel gbot-vnc" shot="$FC_HOME/desktop-smoke.png"
	# The services start at boot alongside SSH, so give them a few seconds.
	# shellcheck disable=SC2086 # one argument per service
	if ! ssh_vm 'bash -s' -- $services <<'GUEST'; then
for _ in $(seq 1 100); do
	down=""
	for unit in "$@"; do systemctl is-active --quiet "$unit" || down="$down $unit"; done
	[ -z "$down" ] && exit 0
	sleep 0.1
done
echo "  not running:$down" >&2
exit 1
GUEST
		ssh_vm "journalctl --no-pager -n 40 -u ${services// / -u }" >"$RUN/desktop.log" 2>&1 || true
		die "the desktop services did not start; their journal is in $RUN/desktop.log"
	fi
	ok "desktop services running: $services"

	local want got
	# shellcheck disable=SC2016 # expanded in the guest
	want=$(ssh_vm '. /etc/gbot/desktop.env && echo "$GBOT_SCREEN"')
	got=$(ssh_vm "DISPLAY=:0 xdpyinfo | awk '/dimensions:/ {print \$2}'")
	[ "$got" = "$want" ] || die "display :0 is $got, but /etc/gbot/desktop.env says $want"
	ok "display :0 is $got"
	got=$(ssh_vm 'DISPLAY=:0 xdotool mousemove 320 240 && DISPLAY=:0 xdotool getmouselocation')
	[[ $got == "x:320 y:240 "* ]] || die "xdotool moved the pointer, but it reports: $got"
	ok "xdotool moves the pointer"

	local banner
	# shellcheck disable=SC2016 # $0 is expanded by the inner bash
	banner=$(timeout 5 bash -c 'exec 3<>"/dev/tcp/$0/5900" && head -c 12 <&3' "$GUEST_IP" 2>/dev/null || true)
	if [[ $banner == RFB* ]]; then
		ok "VNC answers on $GUEST_IP:5900 (${banner%$'\n'})"
	else
		die "nothing answered VNC on $GUEST_IP:5900"
	fi

	ssh_vm 'gbot-chrome https://example.com'
	# shellcheck disable=SC2016 # expanded in the guest
	ssh_vm 'for _ in $(seq 1 150); do DISPLAY=:0 xdotool search --onlyvisible --name "Chrome for Testing" >/dev/null 2>&1 && exit 0; sleep 0.2; done; exit 1' ||
		die "Chrome opened no window in 30 s; see 'journalctl -u run-*' in the guest"
	ok "Chrome opened a window as $(ssh_vm "ps -o user= -C chrome | sort -u | paste -sd,")"
	local version
	version=$(curl -fsS --max-time 10 "http://$GUEST_IP:9223/json/version" 2>/dev/null | sed -n 's/.*"Browser": *"\([^"]*\)".*/\1/p')
	[ -n "$version" ] || die "Chrome's DevTools did not answer on $GUEST_IP:9223; see 'systemctl status gbot-cdp.socket' in the guest"
	ok "Chrome's DevTools answer on $GUEST_IP:9223 ($version), for browser use"
	# Give the page a moment to load and paint.
	sleep 5
	ssh_vm 'DISPLAY=:0 import -window root png:-' >"$shot"
	if [ "$(head -c 4 "$shot" | tail -c 3)" != PNG ]; then die "the screenshot $shot is not a PNG"; fi
	ok "screenshot saved: $shot ($(du -k "$shot" | cut -f1) KiB)"
	note "guest memory in use with Chrome open: $(ssh_vm "free -m | awk '/^Mem:/ {print \$3}'") MiB of $MEM_MIB"
}

cmd_smoke() {
	local which=${1:-} image
	require_vm_host
	case "$which" in
	"") image=$(readlink -f "$FC_HOME/rootfs.ext4") ;;
	desktop)
		[ -e "$FC_HOME/desktop.ext4" ] || die "no desktop image in $FC_HOME; run '$0 desktop' first"
		image=$(readlink -f "$FC_HOME/desktop.ext4")
		MEM_MIB=${GBOT_FC_MEM_MIB:-2048}
		;;
	*) die "'smoke' takes no argument, or 'desktop'; not '$which'" ;;
	esac
	step "Booting a microVM ($VCPUS vCPUs, $MEM_MIB MiB, $GUEST_KERNEL, $(basename "$image" .ext4))"
	start_vm smoke "$image"
	ok "booted and answered SSH in $BOOT_MS ms"

	# shellcheck disable=SC2016 # expanded in the guest
	ssh_vm 'uname -srm; . /etc/os-release; echo "$PRETTY_NAME"; echo "$(nproc) vCPUs, $(($(awk "/MemTotal/ {print \$2}" /proc/meminfo) / 1024)) MiB"; df -h / | awk "NR == 2 {print \$2 \" disk, \" \$4 \" free\"}"' |
		sed 's/^/  guest /'
	# shellcheck disable=SC2016 # expanded in the guest
	ssh_vm 'found=""; for t in git gcc make python3 pip3 node npm rg jq; do command -v "$t" >/dev/null && found="$found $t"; done; echo "tools:${found:- none beyond the base image}"' |
		sed 's/^/  guest /'
	if ssh_vm 'curl -fsS -o /dev/null --max-time 10 https://github.com'; then
		ok "the guest reached https://github.com through NAT"
	else
		note "warn  the guest could not reach https://github.com; check DNS ($DNS) and the host firewall"
	fi
	if [ "$which" = desktop ]; then smoke_desktop; fi

	if stop_vm 10; then
		ok "the microVM shut down"
	else
		note "warn  the guest did not shut down in 10 s; stopping firecracker"
	fi
	finish_vm
	note "Firecracker works on this host."
}

cmd_all() {
	cmd_check || exit 1
	cmd_install
	cmd_network
	cmd_tools
	cmd_smoke
}

case "${1:-all}" in
all) cmd_all ;;
check) cmd_check ;;
install) cmd_install ;;
network) cmd_network ;;
network-down) cmd_network_down ;;
jailer) cmd_jailer ;;
jailer-down) cmd_jailer_down ;;
tools) cmd_tools ;;
desktop) cmd_desktop ;;
smoke) cmd_smoke "${2:-}" ;;
help | -h | --help) usage ;;
_build-image)
	shift
	cmd_build_image "$@"
	;;
*)
	usage >&2
	exit 2
	;;
esac
