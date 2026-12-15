import type { SkillSummary } from '../../../shared/contracts'

export interface SkillCatalogEntrySnapshot {
  id: string
  summary: string
}

export interface SkillCatalogSnapshot {
  fingerprint: string
  fullSummary: string
  entries: SkillCatalogEntrySnapshot[]
}

const AVAILABLE_SKILLS_MAX_CHARS = 3600
const AVAILABLE_SKILL_ENTRY_MAX_CHARS = 180

function trimSkillCatalogText(value: string, maxChars: number) {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) {
    return normalized
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function deriveSkillInvocationMode(skill: Pick<SkillSummary, 'userInvocable' | 'modelInvocable'>) {
  if (skill.modelInvocable === false) {
    return skill.userInvocable === false ? 'hidden' : 'manual_only'
  }
  return skill.userInvocable === false ? 'hidden_auto' : 'auto'
}

export function cloneSkillCatalogSnapshot(snapshot: SkillCatalogSnapshot): SkillCatalogSnapshot {
  return {
    fingerprint: snapshot.fingerprint,
    fullSummary: snapshot.fullSummary,
    entries: snapshot.entries.map((entry) => ({ ...entry }))
  }
}

export function buildSkillCatalogSnapshot(skills: SkillSummary[]): SkillCatalogSnapshot {
  if (skills.length === 0) {
    return {
      fingerprint: 'empty',
      fullSummary: 'No skills available.',
      entries: []
    }
  }

  const prioritizedSkills = skills
    .slice()
    .sort((left, right) => {
      if (left.source !== right.source) {
        return left.source === 'agent' ? -1 : 1
      }
      return left.id.localeCompare(right.id)
    })

  const entryRecords = prioritizedSkills.map((skill) => {
    const summaryText = `${skill.description} ${skill.whenToUse}`.replace(/\s+/g, ' ').trim()
    const trimmedDescription = summaryText.length > AVAILABLE_SKILL_ENTRY_MAX_CHARS
      ? `${summaryText.slice(0, AVAILABLE_SKILL_ENTRY_MAX_CHARS - 1).trimEnd()}…`
      : summaryText
    const versionText = skill.version ? ` | version: ${skill.version}` : ''
    const sourceText = ` | scope: ${skill.source}`
    const invocationText = ` | invocation: ${deriveSkillInvocationMode(skill)}`
    return {
      id: skill.id,
      summary: `- ${skill.id}: ${trimmedDescription}${versionText}${sourceText}${invocationText}`
    }
  })

  const entries: string[] = []
  for (const record of entryRecords) {
    const entry = record.summary
    const nextEntries = [...entries, entry]
    const remainingCount = entryRecords.length - nextEntries.length
    const suffix = remainingCount > 0 ? `\n- ${remainingCount} more skills omitted from this summary.` : ''
    const candidate = `${nextEntries.join('\n')}${suffix}`
    if (candidate.length > AVAILABLE_SKILLS_MAX_CHARS) {
      if (entries.length === 0) {
        return {
          fingerprint: JSON.stringify(entryRecords.map((entryRecord) => entryRecord.summary)),
          fullSummary: trimSkillCatalogText(entry, AVAILABLE_SKILLS_MAX_CHARS),
          entries: entryRecords
        }
      }
      break
    }
    entries.push(entry)
  }

  const omittedCount = entryRecords.length - entries.length
  return {
    fingerprint: JSON.stringify(entryRecords.map((entryRecord) => entryRecord.summary)),
    fullSummary: omittedCount > 0
      ? `${entries.join('\n')}\n- ${omittedCount} more skills omitted from this summary.`
      : entries.join('\n'),
    entries: entryRecords
  }
}
