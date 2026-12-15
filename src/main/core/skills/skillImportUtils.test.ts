import { crc32, deflateRawSync } from 'node:zlib'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SKILL_IMPORT_ERROR, SkillMetadata, SkillRecord } from '../../../shared/contracts'
import {
  extractImportedSkillArchive,
  copyImportedSkillDirectory,
  importPreparedSkillDirectory,
  resolveImportedSkillDirectory
} from './skillImportUtils'

const tempDirs: string[] = []

async function createTempDir() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kairopilot-skill-import-'))
  tempDirs.push(tempDir)
  return tempDir
}

function createSkillMetadata(name: string, description: string): SkillMetadata {
  return {
    name,
    description,
    version: undefined,
    allowedTools: [],
    whenToUse: description,
    arguments: [],
    userInvocable: true,
    modelInvocable: true,
    executionMode: 'inline'
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

function archiveEntry(name: string, data: Buffer, symlink = false) {
  const filename = Buffer.from(name)
  const compressed = deflateRawSync(data)
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50)
  header.writeUInt16LE(8, 8)
  header.writeUInt32LE(crc32(data), 14)
  header.writeUInt32LE(compressed.length, 18)
  header.writeUInt32LE(data.length, 22)
  header.writeUInt16LE(filename.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  header.copy(central, 6, 4, 30)
  if (symlink) central.writeUInt32LE(0xa0000000, 38)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + filename.length, 12)
  end.writeUInt32LE(header.length + filename.length + compressed.length, 16)
  return Buffer.concat([header, filename, compressed, central, filename, end])
}

describe('skillImportUtils', () => {
  it('extracts binary resources and nested skill files from deflated ZIPs', async () => {
    const root = await createTempDir()
    const source = path.join(root, 'skill.zip')
    for (const [name, data] of [['SKILL.md', Buffer.from('# Demo')], ['图.png', Buffer.from([255, 0, 128])]] as const) {
      const target = path.join(root, name)
      await fs.writeFile(source, archiveEntry('demo/' + name, data))
      await extractImportedSkillArchive(source, target)
      expect(await fs.readFile(path.join(target, 'demo', name))).toEqual(data)
      if (name === 'SKILL.md') expect(await resolveImportedSkillDirectory(target)).toBe(await fs.realpath(path.join(target, 'demo')))
    }
  })

  it.each(['../outside', '/absolute', 'C:/invalid', 'a\\b', 'symlink', 'different-header', 'a/CON.txt'])('rejects %s before writing', async name => {
    const root = await createTempDir()
    const source = path.join(root, 'skill.zip')
    const bytes = archiveEntry(name, Buffer.from('fixture'), name === 'symlink')
    if (name === 'different-header') bytes[30] ^= 1
    await fs.writeFile(source, bytes)
    await expect(extractImportedSkillArchive(source, path.join(root, 'target'))).rejects.toThrow()
    expect(await fs.readdir(root)).toEqual(['skill.zip'])
  })

  it('从解压目录中定位唯一的技能目录', async () => {
    const extractionDir = await createTempDir()
    const nestedSkillDir = path.join(extractionDir, 'bundle', 'release-helper')
    await fs.mkdir(nestedSkillDir, { recursive: true })
    await fs.writeFile(path.join(nestedSkillDir, 'SKILL.md'), '# demo', 'utf-8')

    const resolvedDir = await resolveImportedSkillDirectory(extractionDir)

    expect(resolvedDir).toBe(await fs.realpath(nestedSkillDir))
  })

  it('当解压结果中存在多个技能目录时抛出错误', async () => {
    const extractionDir = await createTempDir()
    const firstDir = path.join(extractionDir, 'a')
    const secondDir = path.join(extractionDir, 'b')
    await fs.mkdir(firstDir, { recursive: true })
    await fs.mkdir(secondDir, { recursive: true })
    await fs.writeFile(path.join(firstDir, 'SKILL.md'), '# first', 'utf-8')
    await fs.writeFile(path.join(secondDir, 'SKILL.md'), '# second', 'utf-8')

    await expect(resolveImportedSkillDirectory(extractionDir)).rejects.toThrow(SKILL_IMPORT_ERROR.multipleSkillFiles)
  })

  it('导入技能目录时复制文件并调用读取校验逻辑', async () => {
    const sourceRoot = await createTempDir()
    const targetRoot = await createTempDir()
    const sourceDir = path.join(sourceRoot, 'release-helper')
    await fs.mkdir(path.join(sourceDir, 'assets'), { recursive: true })
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'), `---
name: release-helper
description: helper
---

# Release Helper`, 'utf-8')
    await fs.writeFile(path.join(sourceDir, 'assets', 'guide.txt'), 'hello', 'utf-8')

    const readSkillRecord = vi.fn(async (skillDir: string, scope: 'public' | 'agent', folderName: string, agentId?: string) => ({
      id: folderName,
      scope,
      agentId,
      content: '# Release Helper',
      skillDir,
      skillFilePath: path.join(skillDir, 'SKILL.md'),
      contentHash: 'hash',
      metadata: createSkillMetadata('release-helper', 'helper')
    } satisfies SkillRecord))

    const result = await importPreparedSkillDirectory({
      sourceDir,
      targetBaseDir: targetRoot,
      pathExists: async () => false,
      readSkillRecord
    })

    expect(result.skillId).toBe('release-helper')
    expect(await fs.readFile(path.join(targetRoot, 'release-helper', 'SKILL.md'), 'utf-8')).toContain('release-helper')
    expect(await fs.readFile(path.join(targetRoot, 'release-helper', 'assets', 'guide.txt'), 'utf-8')).toBe('hello')
    expect(readSkillRecord).toHaveBeenCalledWith(
      path.join(targetRoot, 'release-helper'),
      'public',
      'release-helper',
      undefined
    )
  })

  it('复制目录时拒绝符号链接', async () => {
    const sourceDir = await createTempDir()
    const targetDir = await createTempDir()
    await fs.writeFile(path.join(sourceDir, 'SKILL.md'), '# demo', 'utf-8')
    await fs.symlink(path.join(sourceDir, 'SKILL.md'), path.join(sourceDir, 'linked.md'))

    await expect(copyImportedSkillDirectory(sourceDir, path.join(targetDir, 'copied'))).rejects.toThrow(SKILL_IMPORT_ERROR.symbolicLinksNotSupported)
  })
})
