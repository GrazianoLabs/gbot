# Firecracker host setup

`setup.sh` prepares a Linux x86_64 machine with KVM to run gbot's Firecracker microVMs, then boots one to prove it
works:

```bash
sudo apt install curl squashfs-tools e2fsprogs openssh-client iproute2 iptables fakeroot
infra/firecracker/setup.sh          # check, install, network, smoke
infra/firecracker/setup.sh help     # commands and environment variables
```

Pinned versions and SHA-256 sums are in `versions.env`. The full guide is
[Setting up the Firecracker host](../../docs/PROGRAMMERS_MANUAL.md#setting-up-the-firecracker-host) in the
Programmer's Manual.
