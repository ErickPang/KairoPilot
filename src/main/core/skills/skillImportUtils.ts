import { readBoundedZip } from '../security/boundedZip'
import fs from 'fs/promises'
import path from 'path'
import {
  SKILL_IMPORT_ERROR,
  SkillRecord
} from '../../../shared/contracts'
import {
  createSkillStoreId,
  normalizeSkillFolderId,
  parseSkillFrontmatter
} from './skillStoreUtils'

const MAX_SKILL_ARCHIVE_BYTES = 64 * 1024 * 1024

function validateSkillPaths(entries: Map<string, Buffer>) {
  const paths = new Map<string, boolean>()
  for (const name of entries.keys()) {
    const key = name.replace(/\/$/, '').normalize('NFC').toLowerCase()
    const parts = key.split('/')
    if (Buffer.byteLength(key) > 4096 || parts.length > 128 || parts.some(part => /[. ]$/.test(part) || /[<>"|?*]/.test(part)
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(part))) {
      throw new Error(SKILL_IMPORT_ERROR.invalidFilePath)
    }
    paths.set(key, name.endsWith('/'))
  }
  for (const key of paths.keys()) {
    for (let index = key.indexOf('/'); index >= 0; index = key.indexOf('/', index + 1)) {
      if (paths.get(key.slice(0, index)) === false) throw new Error(SKILL_IMPORT_ERROR.invalidFilePath)
    }
  }
}

async function readSkillArchive(sourceFile: string) {
  const source = await fs.open(sourceFile, 'r')
  try {
    const { size } = await source.stat()
    if (size > MAX_SKILL_ARCHIVE_BYTES) throw new Error(SKILL_IMPORT_ERROR.invalidArchive)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await source.read(bytes, offset, size - offset, offset)
      if (!bytesRead) throw new Error(SKILL_IMPORT_ERROR.invalidArchive)
      offset += bytesRead
    }
    return readBoundedZip(bytes, { entries: 4096, totalBytes: 128 * 1024 * 1024 })
  } finally {
    await source.close()
  }
}

export async function extractImportedSkillArchive(sourceFile: string, targetDir: string) {
  const entries = await readSkillArchive(sourceFile).catch(() => { throw new Error(SKILL_IMPORT_ERROR.invalidArchive) })
  validateSkillPaths(entries)
  await fs.mkdir(path.dirname(targetDir), { recursive: true })
  await fs.mkdir(targetDir, { mode: 0o700 })
  for (const [name, content] of entries) {
    const target = path.join(targetDir, name)
    const directory = name.endsWith('/')
    await fs.mkdir(directory ? target : path.dirname(target), { recursive: true })
    if (!directory) await fs.writeFile(target, content, { flag: 'wx', mode: 0o600 })
  }
}

export async function findImportedSkillFiles(baseDir: string, fileName: string): Promise<string[]> {
  const matches: string[] = []
  const entries = await fs.readdir(baseDir, { withFileTypes: true })

  for (const entry of entries) {
    if (entry.name === '__MACOSX') {
      continue
    }

    const entryPath = path.join(baseDir, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(SKILL_IMPORT_ERROR.symbolicLinksNotSupported)
    }

    if (entry.isDirectory()) {
      matches.push(...await findImportedSkillFiles(entryPath, fileName))
      continue
    }

    if (entry.isFile() && entry.name === fileName) {
      matches.push(entryPath)
    }
  }

  return matches
}

export async function resolveImportedSkillDirectory(extractionDir: string) {
  const resolvedExtractionDir = await fs.realpath(extractionDir)
  const skillFiles = await findImportedSkillFiles(resolvedExtractionDir, 'SKILL.md')

  if (skillFiles.length === 0) {
    throw new Error(SKILL_IMPORT_ERROR.missingSkillFile)
  }

  if (skillFiles.length > 1) {
    throw new Error(SKILL_IMPORT_ERROR.multipleSkillFiles)
  }

  const skillDir = await fs.realpath(path.dirname(skillFiles[0]))
  if (
    skillDir !== resolvedExtractionDir
    && !skillDir.startsWith(`${resolvedExtractionDir}${path.sep}`)
  ) {
    throw new Error(SKILL_IMPORT_ERROR.invalidFilePath)
  }

  return skillDir
}

export async function copyImportedSkillDirectory(sourceDir: string, targetDir: string) {
  await fs.mkdir(targetDir, { recursive: true })
  const entries = await fs.readdir(sourceDir, { withFileTypes: true })

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name)
    const targetPath = path.join(targetDir, entry.name)

    if (entry.isSymbolicLink()) {
      throw new Error(SKILL_IMPORT_ERROR.symbolicLinksNotSupported)
    }

    if (entry.isDirectory()) {
      await copyImportedSkillDirectory(sourcePath, targetPath)
      continue
    }

    if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath)
      continue
    }

    throw new Error(SKILL_IMPORT_ERROR.unsupportedFileType)
  }
}

export async function importPreparedSkillDirectory(params: {
  sourceDir: string
  targetBaseDir: string
  agentId?: string
  pathExists: (targetPath: string) => Promise<boolean>
  readSkillRecord: (
    skillDir: string,
    scope: 'public' | 'agent',
    folderName: string,
    agentId?: string
  ) => Promise<SkillRecord | null>
}) {
  const resolvedSourceDir = await fs.realpath(params.sourceDir)
  const sourceSkillFilePath = path.join(resolvedSourceDir, 'SKILL.md')
  let rawSkillContent = ''
  let resolvedSourceSkillFilePath = ''

  try {
    [rawSkillContent, resolvedSourceSkillFilePath] = await Promise.all([
      fs.readFile(sourceSkillFilePath, 'utf-8'),
      fs.realpath(sourceSkillFilePath)
    ])
  } catch {
    throw new Error(SKILL_IMPORT_ERROR.missingSkillFile)
  }

  if (resolvedSourceSkillFilePath !== path.join(resolvedSourceDir, 'SKILL.md')) {
    throw new Error(SKILL_IMPORT_ERROR.missingSkillFile)
  }

  const sourceFolderName = path.basename(resolvedSourceDir)
  const parsedSkill = parseSkillFrontmatter(rawSkillContent, sourceFolderName)
  const skillId = normalizeSkillFolderId(sourceFolderName) ?? createSkillStoreId(parsedSkill.metadata.name)
  if (!skillId) {
    throw new Error(SKILL_IMPORT_ERROR.invalidSkillId)
  }

  const targetSkillDir = path.join(params.targetBaseDir, skillId)
  if (await params.pathExists(targetSkillDir)) {
    throw new Error(SKILL_IMPORT_ERROR.duplicateSkill)
  }

  try {
    await copyImportedSkillDirectory(resolvedSourceDir, targetSkillDir)
    const importedSkill = await params.readSkillRecord(
      targetSkillDir,
      params.agentId ? 'agent' : 'public',
      skillId,
      params.agentId
    )

    if (!importedSkill) {
      throw new Error(SKILL_IMPORT_ERROR.invalidSkillPackage)
    }
  } catch (error) {
    await fs.rm(targetSkillDir, { recursive: true, force: true })
    throw error
  }

  return {
    skillId,
    targetSkillDir
  }
}
