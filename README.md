# awesome-os/cap-installer

Native Awesome-OS system installer capability (`io.github.awesome-os.cap-installer`), adapting deterministic GPT partitioning, chroot OCI-CAS hydration, and guarded bare-metal installation workflows into a zero-dependency Node.js `.mts` capability.

## Provided Capability Methods

- `installer.listDisks` — Enumerates candidate block devices (NVMe, VirtIO, SATA, MMC) with partition naming metadata.
- `installer.planPartition` — Builds deterministic GPT layouts (ESP + `ext4` / `btrfs` / `erofs` root) for `desktop`, `server`, and `handheld` editions.
- `installer.chrootPlan` — Plans chroot bind-mounts (`/dev`, `/proc`, `/sys`, `/cas`) and verifies `capabilities.lock` inside the target root.
- `installer.install` — Executes dry-run or guarded live installations (refuses destructive disk wipes unless `confirmWipe: true` is explicitly set).

## Development

```bash
npm run build:prebuilt
npm test
```

## License

Apache-2.0 — Copyright 2027 AwesomeOs contributors.
