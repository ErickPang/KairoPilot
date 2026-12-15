import type { RiskLevel } from './contracts'
import type { SkillReviewFinding } from './skillContracts'

export interface PluginToolManifest {
  name: string
  description: string
  requiredPermissions?: PluginPermissionRequirement
  connectionId?: string
  inputSchema?: Record<string, unknown>
}

export type PluginConnection = {
  id: string
  name: string
} & ({ transport: 'http'; url: string } | {
  transport: 'stdio'
  command: string
  args: string[]
  executionMode: 'restricted-local' | 'trusted-local'
})

export interface PluginPackage {
  manifest: PluginManifest
  /** UTF-8 resources owned by this package; never evaluated by the application. */
  files: Record<string, string>
}

export interface PluginConnectionState {
  id: string
  name: string
  transport: 'http' | 'stdio'
  executionMode: 'remote' | 'restricted-local' | 'trusted-local'
  status: 'disconnected' | 'connected' | 'catalog_changed' | 'unavailable'
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  catalogHash?: string
}

export interface PluginPermissionRequirement {
  fileSystem?: {
    read?: boolean
    write?: boolean
    paths?: string[]
  }
  network?: {
    enabled?: boolean
    domains?: string[]
  }
  shell?: {
    enabled?: boolean
    commands?: string[]
  }
}

export interface PluginCapabilityDeclaration {
  id: string
  label: string
  description?: string
  riskLevel: RiskLevel
  requiredPermissions?: PluginPermissionRequirement
}

export interface PluginManifest {
  packageVersion?: 1
  id: string
  name: string
  description: string
  version: string
  author: string
  icon?: string
  engineVersion?: string
  homepage?: string
  license?: string
  checksum?: string
  signature?: string
  entry?: string
  connections?: PluginConnection[]
  skills?: string[]
  tools: PluginToolManifest[]
  capabilities: PluginCapabilityDeclaration[]
  riskLevel: RiskLevel
}

export interface PluginRegistryEntry extends PluginManifest {
  installedAt: number
  filePath: string
  scope: string
  codeHash?: string
  source?: {
    type: 'builtin-store' | 'local' | 'registry'
    id?: string
    url?: string
  }
  enabled?: boolean
  previousVersion?: PluginRollbackSnapshot
  runtimeStatus?: 'ready' | 'legacy_blocked' | 'unavailable'
}

export interface PluginRollbackSnapshot {
  version: string
  filePath: string
  codeHash?: string
  backedUpAt: number
  manifest?: PluginManifest
}

export interface PluginStoreHttpSource {
  type: 'http'
  codeUrl: string
}

export interface PluginStoreInlineSource {
  type: 'inline'
  code: string
}

export type PluginStoreSource = PluginStoreHttpSource | PluginStoreInlineSource | { type: 'package'; package: PluginPackage }

export interface PluginStoreEntry extends PluginManifest {
  marketplace?: string
  registryUrl?: string
  installedScopes: string[]
  source: PluginStoreSource
}

export interface PluginInstallReviewArgs {
  id: string
  scope: string
  registryUrl?: string
}

export interface PluginImportReviewArgs {
  sourceFile: string
  scope: string
}

export interface PluginInstallArgs {
  requestId: string
}

export interface PluginUpdateReviewArgs {
  id: string
  scope: string
  registryUrl?: string
}

export interface PluginRollbackArgs {
  id: string
  scope: string
}

export interface PluginVersionDiff {
  fromVersion?: string
  toVersion: string
  fromHash?: string
  toHash: string
  toolChanges: {
    added: string[]
    removed: string[]
    unchanged: string[]
  }
  capabilityChanges: {
    added: string[]
    removed: string[]
    unchanged: string[]
  }
}

export interface PluginInstallReview {
  requestId: string
  pluginId: string
  pluginName: string
  scope: string
  version: string
  author: string
  marketplace?: string
  recommendation: 'allow' | 'caution' | 'block'
  summary: string
  findings: SkillReviewFinding[]
  downloadedBytes: number
  codeHash: string
  versionDiff?: PluginVersionDiff
  operation: 'install' | 'update' | 'import'
}
