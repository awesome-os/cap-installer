/**
 * @file tests/installer.test.mts
 * @description Verifies GPT partition planning (NVMe `p1`/`p2` and VirtIO `vda1`/`vda2`),
 * chroot hydration bind-mount planning & `capabilities.lock` verification, dry-run install,
 * unconfirmed live wipe rejection, capability entrypoint wiring, and SemVer-Triplet
 * `prebuilt/manifest` consistency.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  executeInstall,
  listBlockDisks,
  planChrootHydration,
  planPartitionLayout,
  resolvePartitionPath,
} from '../src/index.mts';
import { capabilityManifest, createInstallerCapability } from '../src/capability.mts';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_TRIPLET_RE = /^0\.0\.0-t[0-9a-f]{8}\.[0-9a-f]{8}\.[0-9a-f]{8}\.0$/;

describe('GPT partition planning (planPartitionLayout)', () => {
  it('plans NVMe GPT partitions using p1/p2 naming with btrfs subvolumes', () => {
    assert.equal(resolvePartitionPath('/dev/nvme0n1', 1), '/dev/nvme0n1p1');
    assert.equal(resolvePartitionPath('/dev/nvme0n1', 2), '/dev/nvme0n1p2');

    const plan = planPartitionLayout({
      targetDevice: '/dev/nvme0n1',
      generation: 'gen-0001-a-12345678',
      espSizeMiB: 1024,
      rootFs: 'btrfs',
      edition: 'desktop',
    });

    assert.equal(plan.partitionTable, 'gpt');
    assert.equal(plan.targetDevice, '/dev/nvme0n1');
    assert.equal(plan.generation, 'gen-0001-a-12345678');
    assert.equal(plan.rootFs, 'btrfs');
    assert.equal(plan.edition, 'desktop');

    assert.equal(plan.partitions[0].device, '/dev/nvme0n1p1');
    assert.equal(plan.partitions[0].role, 'esp');
    assert.equal(plan.partitions[0].filesystem, 'vfat');
    assert.equal(plan.partitions[0].sizeMiB, 1024);
    assert.equal(plan.partitions[0].bootable, true);

    assert.equal(plan.partitions[1].device, '/dev/nvme0n1p2');
    assert.equal(plan.partitions[1].role, 'root');
    assert.equal(plan.partitions[1].filesystem, 'btrfs');
    assert.equal(plan.partitions[1].readOnly, false);

    assert.deepEqual(
      plan.subvolumes.map((s) => s.name),
      ['@', '@home', '@cas', '@log', '@snapshots'],
    );
    assert.ok(plan.commands.some((c) => c.includes('mkfs.fat -F32') && c.includes('/dev/nvme0n1p1')));
    assert.ok(plan.commands.some((c) => c.includes('mkfs.btrfs') && c.includes('/dev/nvme0n1p2')));
  });

  it('plans VirtIO GPT partitions using vda1/vda2 naming for erofs and ext4 editions', () => {
    assert.equal(resolvePartitionPath('/dev/vda', 1), '/dev/vda1');
    assert.equal(resolvePartitionPath('/dev/vda', 2), '/dev/vda2');

    const erofsPlan = planPartitionLayout({
      targetDevice: '/dev/vda',
      generation: 'gen-0002-b-abcdef01',
      espSizeMiB: 512,
      rootFs: 'erofs',
      edition: 'handheld',
    });

    assert.equal(erofsPlan.partitions[0].device, '/dev/vda1');
    assert.equal(erofsPlan.partitions[1].device, '/dev/vda2');
    assert.equal(erofsPlan.partitions[1].filesystem, 'erofs');
    assert.equal(erofsPlan.partitions[1].readOnly, true);
    assert.equal(erofsPlan.subvolumes.length, 0);
    assert.equal(erofsPlan.editionProfile.capabilityTier, 'awesome-handheld-v3');
    assert.ok(erofsPlan.commands.some((c) => c.includes('mkfs.erofs') && c.includes('/dev/vda2')));

    const ext4Plan = planPartitionLayout({
      targetDevice: '/dev/vda',
      generation: 'gen-0003-a-99999999',
      rootFs: 'ext4',
      edition: 'server',
    });

    assert.equal(ext4Plan.partitions[0].device, '/dev/vda1');
    assert.equal(ext4Plan.partitions[1].device, '/dev/vda2');
    assert.equal(ext4Plan.partitions[1].filesystem, 'ext4');
    assert.equal(ext4Plan.editionProfile.capabilityTier, 'awesome-server-v3');
    assert.ok(ext4Plan.commands.some((c) => c.includes('mkfs.ext4') && c.includes('/dev/vda2')));
  });
});

describe('Chroot hydration planning (planChrootHydration)', () => {
  it('plans /dev, /proc, /sys, /cas bind-mounts and verifies capabilities.lock on disk', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'awesome-installer-lock-'));
    try {
      const lockPath = join(tempDir, 'capabilities.lock');
      writeFileSync(
        lockPath,
        JSON.stringify({
          schemaVersion: 1,
          capabilities: {
            'io.github.awesome-os.kernel-linux': {
              version: '0.0.0-t11111111.22222222.33333333.0',
            },
            'io.github.awesome-os.cap-installer': {
              version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
            },
          },
        }),
        'utf8',
      );

      const plan = planChrootHydration({
        mountRoot: '/mnt/awesome-root/',
        capabilitiesLockPath: lockPath,
      });

      assert.equal(plan.mountRoot, '/mnt/awesome-root');
      assert.deepEqual(
        plan.bindMounts.map((m) => m.source),
        ['/dev', '/proc', '/sys', '/cas'],
      );
      assert.deepEqual(
        plan.bindMounts.map((m) => m.target),
        [
          '/mnt/awesome-root/dev',
          '/mnt/awesome-root/proc',
          '/mnt/awesome-root/sys',
          '/mnt/awesome-root/cas',
        ],
      );
      const casMount = plan.bindMounts.find((m) => m.source === '/cas');
      assert.equal(casMount?.readOnly, true);

      assert.equal(plan.lockVerification.verified, true);
      assert.equal(plan.lockVerification.status, 'verified');
      assert.equal(plan.lockVerification.capabilityCount, 2);
      assert.match(plan.lockVerification.sha256 ?? '', /^[0-9a-f]{64}$/);

      assert.equal(plan.teardownSteps[0], 'umount -R /mnt/awesome-root/cas');
      assert.equal(plan.teardownSteps[plan.teardownSteps.length - 1], 'umount -R /mnt/awesome-root/dev');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('defers lock verification to target root when lockfile is not yet materialized on host', () => {
    const plan = planChrootHydration({
      mountRoot: '/mnt/target',
      capabilitiesLockPath: '/mnt/target/etc/awesome-os/capabilities.lock',
    });

    assert.equal(plan.targetLockPath, '/mnt/target/etc/awesome-os/capabilities.lock');
    assert.equal(plan.lockVerification.verified, false);
    assert.equal(plan.lockVerification.status, 'deferred-to-target');
    assert.ok(plan.hydrationSteps.includes('test -f /mnt/target/etc/awesome-os/capabilities.lock'));
    assert.ok(plan.chrootCommand.includes('--verify-lock /etc/awesome-os/capabilities.lock'));
  });
});

describe('Guarded install execution (executeInstall) & capability wiring', () => {
  it('refuses live wipe when confirmWipe is omitted or false', async () => {
    await assert.rejects(
      () =>
        executeInstall({
          targetDevice: '/dev/nvme0n1',
          generation: 'gen-0001-a-00000001',
        }),
      /Refusing destructive wipe.*confirmWipe: true/,
    );

    await assert.rejects(
      () =>
        executeInstall({
          targetDevice: '/dev/vda',
          generation: 'gen-0001-a-00000001',
          dryRun: false,
          confirmWipe: false,
        }),
      /Refusing destructive wipe.*confirmWipe: true/,
    );
  });

  it('executes dry-run install cleanly without wiping or invoking executor', async () => {
    let invoked = 0;
    const report = await executeInstall({
      targetDevice: '/dev/nvme0n1',
      generation: 'gen-0004-a-deadbeef',
      dryRun: true,
      rootFs: 'btrfs',
      edition: 'desktop',
      executor: () => {
        invoked += 1;
        return { ok: true };
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.equal(report.wiped, false);
    assert.equal(invoked, 0);
    assert.equal(report.executedSteps.length, 0);
    assert.ok(report.plannedSteps.length >= 10);
  });

  it('executes live install when confirmWipe: true is explicitly set', async () => {
    const seen: string[] = [];
    const report = await executeInstall({
      targetDevice: '/dev/vda',
      generation: 'gen-0005-b-cafebabe',
      dryRun: false,
      confirmWipe: true,
      rootFs: 'ext4',
      edition: 'server',
      executor: (command) => {
        seen.push(command);
        return { ok: true, output: 'ok' };
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.dryRun, false);
    assert.equal(report.wiped, true);
    assert.equal(seen.length, report.plannedSteps.length);
    assert.equal(report.executedSteps.length, report.plannedSteps.length);
  });

  it('wires all four declared capability methods through createInstallerCapability()', async () => {
    const cap = createInstallerCapability({
      disks: [
        {
          device: '/dev/nvme0n1',
          name: 'nvme0n1',
          transport: 'nvme',
          sizeBytes: 512 * 1024 ** 3,
          removable: false,
          partitionSeparator: 'p',
          model: 'Awesome NVMe',
        },
      ],
    });

    const disks = cap['installer.listDisks']();
    assert.equal(disks.length, 1);
    assert.equal(disks[0]?.device, '/dev/nvme0n1');
    assert.equal(listBlockDisks({ disks }).length, 1);

    const partPlan = cap['installer.planPartition']({
      targetDevice: '/dev/nvme0n1',
      generation: 'gen-0001-a-00000001',
    });
    assert.equal(partPlan.partitions[0].device, '/dev/nvme0n1p1');

    const chroot = cap['installer.chrootPlan']({
      mountRoot: '/mnt/root',
      capabilitiesLockPath: '/mnt/root/etc/awesome-os/capabilities.lock',
    });
    assert.equal(chroot.bindMounts.length, 4);

    const dry = await cap['installer.install']({
      targetDevice: '/dev/nvme0n1',
      generation: 'gen-0001-a-00000001',
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
  });
});

describe('SemVer-Triplet manifest & prebuilt/manifest', () => {
  it('validates manifest.json and prebuilt/manifest consistency', () => {
    const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8')) as {
      id: string;
      license: string;
      version: string;
      kinds: string[];
      isolation: string;
      osCaps: string[];
      provides: string[];
      prebuilt: string;
      triplet: { abi: string; signature: string; impl: string };
    };

    assert.equal(capabilityManifest.id, 'io.github.awesome-os.cap-installer');
    assert.equal(manifest.id, 'io.github.awesome-os.cap-installer');
    assert.equal(manifest.license, 'Apache-2.0');
    assert.deepEqual(manifest.kinds, ['service']);
    assert.equal(manifest.isolation, 'section');
    assert.deepEqual(manifest.osCaps, ['PROACTOR_NATIVE_IO', 'PROCESS_JOB_TREE']);
    assert.deepEqual(manifest.provides, [
      'installer.listDisks',
      'installer.planPartition',
      'installer.chrootPlan',
      'installer.install',
    ]);
    assert.equal(manifest.prebuilt, 'prebuilt/manifest');
    assert.match(manifest.version, SEMVER_TRIPLET_RE);

    const prebuiltPath = join(rootDir, 'prebuilt', 'manifest');
    assert.ok(existsSync(prebuiltPath), 'prebuilt/manifest must exist');
    const prebuiltRaw = readFileSync(prebuiltPath, 'utf8');
    const entries = Object.fromEntries(
      prebuiltRaw
        .split(/\r?\n/)
        .filter((line) => line && !line.startsWith('#') && line.includes('='))
        .map((line) => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    assert.equal(entries.version, manifest.version);
    assert.equal(entries.abi, manifest.triplet.abi);
    assert.equal(entries.signature, manifest.triplet.signature);
    assert.equal(entries.impl, manifest.triplet.impl);
    assert.match(entries.linux_x86_64 ?? '', /^[0-9a-f]{64}$/);
    assert.match(entries.win32_x86_64 ?? '', /^[0-9a-f]{64}$/);
  });
});
