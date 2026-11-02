# Firecracker host setup

`setup.sh` prepares a Linux x86_64 machine with KVM to run gbot's Firecracker microVMs, then boots one to prove it
works:

```bash
sudo apt install curl squashfs-tools e2fsprogs openssh-client iproute2 iptables fakeroot
infra/firecracker/setup.sh          # check, install, network, tools, smoke
infra/firecracker/setup.sh desktop  # the desktop image with Chrome; then: setup.sh smoke desktop
infra/firecracker/setup.sh jailer   # run VMs under Firecracker's jailer (sudoers rule for gbot-jail only)
infra/firecracker/setup.sh help     # commands and environment variables
```

Pinned versions and SHA-256 sums are in `versions.env`. `desktop/` holds the files the desktop image is built from:
`install.sh`, which runs in the build VM, the systemd units, `gbot-chrome`, and the panel's settings. To set up a new machine, follow
[On a new machine](../../docs/PROGRAMMERS_MANUAL.md#on-a-new-machine): requirements, KVM access, address
clashes, the jailer, bringing the network back after a reboot, and troubleshooting. The full reference is
[Setting up the Firecracker host](../../docs/PROGRAMMERS_MANUAL.md#setting-up-the-firecracker-host) in the
Programmer's Manual.
