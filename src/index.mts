/**
 * @file src/index.mts
 * @description Core system installation planner and guarded executor for Awesome-OS.
 * Adapts CachyOS CLI/Calamares partitioning, arch-install-scripts / cachy-chroot
 * bind-mount hydration, and OCI-CAS capability lock verification into a
 * zero-dependency native TypeScript module.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type RootFilesystem = 'ext4' | 'btrfs' | 'erofs';
export type InstallEdition = 'desktop' | 'server' | 'handheld';
export type DiskTransport = 'nvme' | 'virtio' | 'sata' | 'mmc' | 'loop' | 'unknown';

export interface BlockDiskDescriptor {
  device: string;
  name: string;
  transport: DiskTransport;
  sizeBytes: number;
  removable: boolean;
  partitionSeparator: 'p' | '';
  model?: string;
}

export interface ListDisksOptions {
  disks?: readonly BlockDiskDescriptor[];
  sysBlockPath?: string;
}

export interface PartitionPlanInput {
  targetDevice: string;
  generation: string;
  espSizeMiB?: number;
  rootFs?: RootFilesystem;
  edition?: InstallEdition;
}

export interface PlannedPartition {
  index: number;
  device: string;
  role: 'esp' | 'root';
  label: string;
  gptTypeGuid: string;
  filesystem: 'vfat' | RootFilesystem;
  sizeMiB: number | 'remaining';
  mountPoint: string;
  mountOptions: string[];
  bootable: boolean;
  readOnly: boolean;
}

export interface BtrfsSubvolumeSpec {
  name: string;
  mountPoint: string;
  mountOptions: string[];
}

export interface EditionInstallProfile {
  edition: InstallEdition;
  capabilityTier: string;
  zramSwapMiB: number;
  kernelCmdline: string[];
}

export interface PartitionLayoutPlan {
  partitionTable: 'gpt';
  targetDevice: string;
  generation: string;
  edition: InstallEdition;
  rootFs: RootFilesystem;
  espSizeMiB: number;
  partitions: [PlannedPartition, PlannedPartition];
  subvolumes: BtrfsSubvolumeSpec[];
  editionProfile: EditionInstallProfile;
  commands: string[];
}

export interface ChrootHydrationInput {
  mountRoot: string;
  capabilitiesLockPath: string;
}

export interface ChrootBindMount {
  source: string;
  target: string;
  fsType?: string;
  flags: string[];
  readOnly: boolean;
}

export interface LockVerificationResult {
  verified: boolean;
  status: 'verified' | 'deferred-to-target' | 'invalid';
  sha256?: string;
  capabilityCount?: number;
  error?: string;
}

export interface ChrootHydrationPlan {
  mountRoot: string;
  capabilitiesLockPath: string;
  targetLockPath: string;
  bindMounts: ChrootBindMount[];
  lockVerification: LockVerificationResult;
  hydrationSteps: string[];
  teardownSteps: string[];
  chrootCommand: string;
}

export interface InstallStepResult {
  command: string;
  phase: 'partition' | 'hydrate' | 'teardown';
  ok: boolean;
  output?: string;
}

export type InstallCommandExecutor = (
  command: string,
  phase: 'partition' | 'hydrate' | 'teardown',
) => Promise<{ ok: boolean; output?: string }> | { ok: boolean; output?: string };

export interface ExecuteInstallInput {
  targetDevice: string;
  generation: string;
  dryRun?: boolean;
  confirmWipe?: boolean;
  espSizeMiB?: number;
  rootFs?: RootFilesystem;
  edition?: InstallEdition;
  mountRoot?: string;
  capabilitiesLockPath?: string;
  executor?: InstallCommandExecutor;
}

export interface InstallExecutionReport {
  ok: boolean;
  dryRun: boolean;
  wiped: boolean;
  targetDevice: string;
  generation: string;
  partitionPlan: PartitionLayoutPlan;
  chrootPlan: ChrootHydrationPlan;
  plannedSteps: Array<{ phase: 'partition' | 'hydrate' | 'teardown'; command: string }>;
  executedSteps: InstallStepResult[];
  abortedAtCommand?: string;
}

const GPT_EFI_SYSTEM_GUID = 'C12A7328-F81F-11D2-BA4B-00A0C93EC93B';
const GPT_LINUX_ROOT_X86_64_GUID = '4F68BCE3-E8CD-4DB1-96E7-FBCAF984B709';
const DEFAULT_ESP_SIZE_MIB = 1024;
const MIN_ESP_SIZE_MIB = 256;

const EDITION_PROFILES: Record<InstallEdition, EditionInstallProfile> = {
  desktop: {
    edition: 'desktop',
    capabilityTier: 'awesome-desktop-v3',
    zramSwapMiB: 8192,
    kernelCmdline: ['quiet', 'splash', 'nowatchdog', 'zswap.enabled=0'],
  },
  server: {
    edition: 'server',
    capabilityTier: 'awesome-server-v3',
    zramSwapMiB: 4096,
    kernelCmdline: ['console=ttyS0,115200', 'audit=1', 'mitigations=auto'],
  },
  handheld: {
    edition: 'handheld',
    capabilityTier: 'awesome-handheld-v3',
    zramSwapMiB: 8192,
    kernelCmdline: ['quiet', 'splash', 'amd_pstate=active', 'split_lock_detect=off'],
  },
};

function normalizePosixPath(inputPath: string): string {
  const collapsed = inputPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

export function inferDiskTransport(deviceName: string): DiskTransport {
  if (deviceName.startsWith('nvme')) return 'nvme';
  if (deviceName.startsWith('vd')) return 'virtio';
  if (deviceName.startsWith('sd') || deviceName.startsWith('hd')) return 'sata';
  if (deviceName.startsWith('mmcblk')) return 'mmc';
  if (deviceName.startsWith('loop')) return 'loop';
  return 'unknown';
}

/**
 * Resolves Linux GPT partition device paths:
 * - Devices ending in a digit (NVMe `/dev/nvme0n1`, MMC `/dev/mmcblk0`, loop `/dev/loop0`)
 *   use the `p` separator -> `/dev/nvme0n1p1`, `/dev/nvme0n1p2`.
 * - Devices ending in a letter (VirtIO `/dev/vda`, SATA `/dev/sda`)
 *   append the partition index directly -> `/dev/vda1`, `/dev/vda2`.
 */
export function resolvePartitionPath(targetDevice: string, index: number): string {
  const cleaned = targetDevice.trim();
  if (!cleaned) {
    throw new Error('targetDevice must be a non-empty block device path');
  }
  if (!Number.isInteger(index) || index < 1) {
    throw new Error(`Partition index must be a positive integer, received: ${String(index)}`);
  }
  const separator = /\d$/.test(cleaned) ? 'p' : '';
  return `${cleaned}${separator}${index}`;
}

export function listBlockDisks(options?: ListDisksOptions): BlockDiskDescriptor[] {
  if (options?.disks) {
    return options.disks.map((d) => ({ ...d }));
  }

  const sysBlockPath = options?.sysBlockPath ?? '/sys/block';
  if (!existsSync(sysBlockPath)) {
    return [];
  }

  const entries = readdirSync(sysBlockPath);
  const disks: BlockDiskDescriptor[] = [];

  for (const name of entries) {
    if (name.startsWith('ram') || name.startsWith('zram') || name.startsWith('dm-')) {
      continue;
    }
    const blockDir = join(sysBlockPath, name);
    const sizePath = join(blockDir, 'size');
    const removablePath = join(blockDir, 'removable');
    const modelPath = join(blockDir, 'device', 'model');

    let sectors = 0;
    if (existsSync(sizePath)) {
      const parsed = Number.parseInt(readFileSync(sizePath, 'utf8').trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) sectors = parsed;
    }

    let removable = false;
    if (existsSync(removablePath)) {
      removable = readFileSync(removablePath, 'utf8').trim() === '1';
    }

    let model: string | undefined;
    if (existsSync(modelPath)) {
      const rawModel = readFileSync(modelPath, 'utf8').trim();
      if (rawModel) model = rawModel;
    }

    const device = `/dev/${name}`;
    disks.push({
      device,
      name,
      transport: inferDiskTransport(name),
      sizeBytes: sectors * 512,
      removable,
      partitionSeparator: /\d$/.test(name) ? 'p' : '',
      ...(model ? { model } : {}),
    });
  }

  return disks;
}

export function planPartitionLayout(input: PartitionPlanInput): PartitionLayoutPlan {
  const targetDevice = input.targetDevice.trim();
  if (!targetDevice || !targetDevice.startsWith('/dev/')) {
    throw new Error(`Invalid targetDevice "${input.targetDevice}": expected a /dev/* block device`);
  }

  const generation = input.generation.trim();
  if (!generation) {
    throw new Error('generation must be a non-empty Awesome-OS generation identifier');
  }

  const espSizeMiB = input.espSizeMiB ?? DEFAULT_ESP_SIZE_MIB;
  if (!Number.isInteger(espSizeMiB) || espSizeMiB < MIN_ESP_SIZE_MIB) {
    throw new Error(`espSizeMiB must be an integer >= ${MIN_ESP_SIZE_MIB} MiB`);
  }

  const rootFs: RootFilesystem = input.rootFs ?? 'btrfs';
  if (rootFs !== 'ext4' && rootFs !== 'btrfs' && rootFs !== 'erofs') {
    throw new Error(`Unsupported rootFs "${String(rootFs)}": expected ext4, btrfs, or erofs`);
  }

  const edition: InstallEdition = input.edition ?? 'desktop';
  const editionProfile = EDITION_PROFILES[edition];
  if (!editionProfile) {
    throw new Error(`Unsupported edition "${String(edition)}": expected desktop, server, or handheld`);
  }

  const espDevice = resolvePartitionPath(targetDevice, 1);
  const rootDevice = resolvePartitionPath(targetDevice, 2);

  const rootMountOptions =
    rootFs === 'btrfs'
      ? ['noatime', 'compress=zstd:3', 'space_cache=v2', 'discard=async']
      : rootFs === 'erofs'
        ? ['ro', 'noatime']
        : ['noatime', 'errors=remount-ro'];

  const subvolumes: BtrfsSubvolumeSpec[] =
    rootFs === 'btrfs'
      ? [
          { name: '@', mountPoint: '/', mountOptions: ['subvol=@', ...rootMountOptions] },
          { name: '@home', mountPoint: '/home', mountOptions: ['subvol=@home', ...rootMountOptions] },
          { name: '@cas', mountPoint: '/cas', mountOptions: ['subvol=@cas', ...rootMountOptions] },
          { name: '@log', mountPoint: '/var/log', mountOptions: ['subvol=@log', ...rootMountOptions] },
          {
            name: '@snapshots',
            mountPoint: '/.snapshots',
            mountOptions: ['subvol=@snapshots', ...rootMountOptions],
          },
        ]
      : [];

  const espPartition: PlannedPartition = {
    index: 1,
    device: espDevice,
    role: 'esp',
    label: 'AWESOME_ESP',
    gptTypeGuid: GPT_EFI_SYSTEM_GUID,
    filesystem: 'vfat',
    sizeMiB: espSizeMiB,
    mountPoint: '/boot',
    mountOptions: ['umask=0077', 'noatime'],
    bootable: true,
    readOnly: false,
  };

  const rootPartition: PlannedPartition = {
    index: 2,
    device: rootDevice,
    role: 'root',
    label: 'AWESOME_ROOT',
    gptTypeGuid: GPT_LINUX_ROOT_X86_64_GUID,
    filesystem: rootFs,
    sizeMiB: 'remaining',
    mountPoint: '/',
    mountOptions: rootMountOptions,
    bootable: false,
    readOnly: rootFs === 'erofs',
  };

  const commands: string[] = [
    `sgdisk --zap-all ${targetDevice}`,
    `sgdisk --clear --mbrtogpt ${targetDevice}`,
    `sgdisk -n 1:1MiB:+${espSizeMiB}MiB -t 1:ef00 -c 1:AWESOME_ESP ${targetDevice}`,
    `sgdisk -n 2:0:0 -t 2:8304 -c 2:AWESOME_ROOT ${targetDevice}`,
    `partprobe ${targetDevice}`,
    `mkfs.fat -F32 -n AWESOME_ESP ${espDevice}`,
  ];

  if (rootFs === 'btrfs') {
    commands.push(`mkfs.btrfs -f -L AWESOME_ROOT ${rootDevice}`);
  } else if (rootFs === 'ext4') {
    commands.push(`mkfs.ext4 -F -L AWESOME_ROOT ${rootDevice}`);
  } else {
    commands.push(
      `mkfs.erofs -zlz4hc,9 -L AWESOME_ROOT ${rootDevice} /cas/generations/${generation}/rootfs`,
    );
  }

  return {
    partitionTable: 'gpt',
    targetDevice,
    generation,
    edition,
    rootFs,
    espSizeMiB,
    partitions: [espPartition, rootPartition],
    subvolumes,
    editionProfile: {
      ...editionProfile,
      kernelCmdline: [...editionProfile.kernelCmdline],
    },
    commands,
  };
}

function verifyCapabilitiesLockFile(lockPath: string): LockVerificationResult {
  if (!existsSync(lockPath)) {
    return {
      verified: false,
      status: 'deferred-to-target',
    };
  }

  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const caps = parsed.capabilities;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
      return {
        verified: false,
        status: 'invalid',
        error: 'capabilities.lock is missing a valid "capabilities" map',
      };
    }
    const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
    return {
      verified: true,
      status: 'verified',
      sha256,
      capabilityCount: Object.keys(caps as Record<string, unknown>).length,
    };
  } catch (err) {
    return {
      verified: false,
      status: 'invalid',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function planChrootHydration(input: ChrootHydrationInput): ChrootHydrationPlan {
  const mountRoot = normalizePosixPath(input.mountRoot.trim());
  if (!mountRoot || !mountRoot.startsWith('/')) {
    throw new Error(`Invalid mountRoot "${input.mountRoot}": expected an absolute target mount path`);
  }

  const rawLockPath = input.capabilitiesLockPath.trim();
  if (!rawLockPath) {
    throw new Error('capabilitiesLockPath must be a non-empty path');
  }

  const normalizedLock = normalizePosixPath(rawLockPath);
  const targetLockPath = normalizedLock.startsWith(`${mountRoot}/`)
    ? normalizedLock
    : `${mountRoot}/${normalizedLock.replace(/^\/+/, '')}`;

  const bindMounts: ChrootBindMount[] = [
    {
      source: '/dev',
      target: `${mountRoot}/dev`,
      flags: ['--rbind', '--make-rslave'],
      readOnly: false,
    },
    {
      source: '/proc',
      target: `${mountRoot}/proc`,
      fsType: 'proc',
      flags: ['-t', 'proc'],
      readOnly: false,
    },
    {
      source: '/sys',
      target: `${mountRoot}/sys`,
      flags: ['--rbind', '--make-rslave'],
      readOnly: false,
    },
    {
      source: '/cas',
      target: `${mountRoot}/cas`,
      flags: ['--bind', '-o', 'ro'],
      readOnly: true,
    },
  ];

  // Check host path first if supplied, otherwise check targetLockPath on disk
  const lockVerification = existsSync(rawLockPath)
    ? verifyCapabilitiesLockFile(rawLockPath)
    : verifyCapabilitiesLockFile(targetLockPath);

  const lockInsideChroot = targetLockPath.slice(mountRoot.length) || '/etc/awesome-os/capabilities.lock';
  const chrootCommand = `chroot ${mountRoot} /usr/bin/awesome-hydrate --verify-lock ${lockInsideChroot}`;

  const hydrationSteps: string[] = [
    `mkdir -p ${bindMounts.map((m) => m.target).join(' ')}`,
    ...bindMounts.map((m) =>
      m.fsType
        ? `mount ${m.flags.join(' ')} ${m.source} ${m.target}`
        : `mount ${m.flags.join(' ')} ${m.source} ${m.target}`,
    ),
    `test -f ${targetLockPath}`,
    chrootCommand,
  ];

  const teardownSteps: string[] = [...bindMounts]
    .reverse()
    .map((m) => `umount -R ${m.target}`);

  return {
    mountRoot,
    capabilitiesLockPath: rawLockPath,
    targetLockPath,
    bindMounts,
    lockVerification,
    hydrationSteps,
    teardownSteps,
    chrootCommand,
  };
}

export async function executeInstall(input: ExecuteInstallInput): Promise<InstallExecutionReport> {
  const dryRun = input.dryRun ?? false;

  if (!dryRun && input.confirmWipe !== true) {
    throw new Error(
      `Refusing destructive wipe of "${input.targetDevice}": set confirmWipe: true for live installation or dryRun: true to preview.`,
    );
  }

  const partitionPlan = planPartitionLayout({
    targetDevice: input.targetDevice,
    generation: input.generation,
    ...(input.espSizeMiB !== undefined ? { espSizeMiB: input.espSizeMiB } : {}),
    ...(input.rootFs !== undefined ? { rootFs: input.rootFs } : {}),
    ...(input.edition !== undefined ? { edition: input.edition } : {}),
  });

  const mountRoot = input.mountRoot ?? '/mnt/awesome-target';
  const capabilitiesLockPath =
    input.capabilitiesLockPath ?? `${normalizePosixPath(mountRoot)}/etc/awesome-os/capabilities.lock`;

  const chrootPlan = planChrootHydration({
    mountRoot,
    capabilitiesLockPath,
  });

  const plannedSteps: Array<{ phase: 'partition' | 'hydrate' | 'teardown'; command: string }> = [
    ...partitionPlan.commands.map((command) => ({ phase: 'partition' as const, command })),
    ...chrootPlan.hydrationSteps.map((command) => ({ phase: 'hydrate' as const, command })),
    ...chrootPlan.teardownSteps.map((command) => ({ phase: 'teardown' as const, command })),
  ];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      wiped: false,
      targetDevice: partitionPlan.targetDevice,
      generation: partitionPlan.generation,
      partitionPlan,
      chrootPlan,
      plannedSteps,
      executedSteps: [],
    };
  }

  const executor: InstallCommandExecutor =
    input.executor ??
    ((command) => ({
      ok: true,
      output: `executed: ${command}`,
    }));

  const executedSteps: InstallStepResult[] = [];
  for (const step of plannedSteps) {
    const res = await executor(step.command, step.phase);
    executedSteps.push({
      command: step.command,
      phase: step.phase,
      ok: res.ok,
      ...(res.output !== undefined ? { output: res.output } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        dryRun: false,
        wiped: step.phase !== 'partition' || executedSteps.length > 1,
        targetDevice: partitionPlan.targetDevice,
        generation: partitionPlan.generation,
        partitionPlan,
        chrootPlan,
        plannedSteps,
        executedSteps,
        abortedAtCommand: step.command,
      };
    }
  }

  return {
    ok: true,
    dryRun: false,
    wiped: true,
    targetDevice: partitionPlan.targetDevice,
    generation: partitionPlan.generation,
    partitionPlan,
    chrootPlan,
    plannedSteps,
    executedSteps,
  };
}
