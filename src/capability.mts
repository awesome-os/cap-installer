#!/usr/bin/env node
/**
 * @file src/capability.mts
 * @description Native Capability entrypoint (`io.github.awesome-os.cap-installer`)
 * providing block disk discovery, GPT partition planning, chroot OCI-CAS hydration
 * planning, and guarded bare-metal installation.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  executeInstall,
  listBlockDisks,
  planChrootHydration,
  planPartitionLayout,
  type BlockDiskDescriptor,
  type ChrootHydrationInput,
  type ExecuteInstallInput,
  type InstallCommandExecutor,
  type ListDisksOptions,
  type PartitionPlanInput,
} from './index.mts';

const here = dirname(fileURLToPath(import.meta.url));
export const capabilityManifest = JSON.parse(
  readFileSync(join(here, '..', 'manifest.json'), 'utf8'),
) as Record<string, unknown>;

export interface InstallerCapabilityOptions {
  disks?: readonly BlockDiskDescriptor[];
  executor?: InstallCommandExecutor;
}

export function createInstallerCapability(options?: InstallerCapabilityOptions) {
  return {
    'installer.listDisks': (listOptions?: ListDisksOptions) =>
      listBlockDisks({
        ...(options?.disks ? { disks: options.disks } : {}),
        ...listOptions,
      }),

    'installer.planPartition': (input: PartitionPlanInput) => planPartitionLayout(input),

    'installer.chrootPlan': (input: ChrootHydrationInput) => planChrootHydration(input),

    'installer.install': (input: ExecuteInstallInput) =>
      executeInstall({
        ...(options?.executor ? { executor: options.executor } : {}),
        ...input,
      }),
  };
}

// Standalone smoke demo when executed directly
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const cap = createInstallerCapability();
  const report = await cap['installer.install']({
    targetDevice: '/dev/nvme0n1',
    generation: 'gen-0001-a-00000001',
    dryRun: true,
    rootFs: 'btrfs',
    edition: 'desktop',
  });
  console.log(
    JSON.stringify(
      {
        capability: capabilityManifest.id,
        version: capabilityManifest.version,
        dryRun: report.dryRun,
        targetDevice: report.targetDevice,
        partitions: report.partitionPlan.partitions.map((p) => p.device),
        bindMounts: report.chrootPlan.bindMounts.map((m) => m.source),
        plannedSteps: report.plannedSteps.length,
      },
      null,
      2,
    ),
  );
}
