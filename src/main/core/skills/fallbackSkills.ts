import type { SkillStoreEntry } from '../../../shared/contracts'

export const FALLBACK_STORE_SKILLS: SkillStoreEntry[] = [
  {
    id: 'research-brief',
    name: 'Research Brief',
    description: '将主题调研拆解为检索、归纳与输出三个阶段，适合市场分析与资料整理。',
    version: '1.0.0',
    author: 'KairoPilot',
    icon: '🔎',
    tags: ['research', 'analysis', 'brief'],
    marketplace: 'KairoPilot Curated',
    installedScopes: [],
    source: {
      type: 'inline',
      content: `---
name: research-brief
description: 当用户需要围绕一个主题做市场调研、竞品调研或信息归纳时使用。
metadata:
  version: "1.0.0"
  allowed-tools: ["WebSearch", "WebFetch", "Read", "SearchCodebase"]
---

# Research Brief

在开始执行前，先将用户问题拆分为目标、范围、时间窗口与输出形式。

执行步骤：
1. 使用 WebSearch 找到最新、最相关的来源。
2. 对关键来源使用 WebFetch 获取正文。
3. 输出结构化结论，包括背景、核心发现、风险与建议。
4. 如果用户需要面向汇报的内容，整理成适合 PPT 的分点表达。`
    }
  },
  {
    id: 'issue-triage',
    name: 'Issue Triage',
    description: '用于排查缺陷、收敛根因并给出修复路径，适合日常 Bug 处理。',
    version: '1.0.0',
    author: 'KairoPilot',
    icon: '🛠️',
    tags: ['bugfix', 'triage', 'debug'],
    marketplace: 'KairoPilot Curated',
    installedScopes: [],
    source: {
      type: 'inline',
      content: `---
name: issue-triage
description: 当用户反馈异常、报错、卡顿或行为不一致时使用。
metadata:
  version: "1.0.0"
  allowed-tools: ["SearchCodebase", "Read", "Grep", "RunCommand", "GetDiagnostics"]
---

# Issue Triage

目标是快速定位问题并提供最小可行修复。

执行步骤：
1. 先收集异常现象、影响范围与重现条件。
2. 使用 SearchCodebase 和 Grep 缩小到相关模块。
3. 必要时读取诊断信息或执行验证命令。
4. 输出根因、修复点、验证方式与潜在回归风险。`
    }
  },
  {
    id: 'release-checklist',
    name: 'Release Checklist',
    description: '用于功能上线前的验收与发布检查，适合版本提测和发布前巡检。',
    version: '1.0.0',
    author: 'KairoPilot',
    icon: '🚀',
    tags: ['release', 'qa', 'checklist'],
    marketplace: 'KairoPilot Curated',
    installedScopes: [],
    source: {
      type: 'inline',
      content: `---
name: release-checklist
description: 当用户准备发布版本、提测或做上线检查时使用。
metadata:
  version: "1.0.0"
  allowed-tools: ["Read", "SearchCodebase", "RunCommand", "GetDiagnostics"]
---

# Release Checklist

围绕代码质量、配置、安全性和发布风险做发布前检查。

执行步骤：
1. 明确本次发布范围与涉及模块。
2. 检查关键配置、权限和环境差异。
3. 运行项目已有的 lint、typecheck 或测试命令。
4. 总结发布风险、回滚关注点与建议。`
    }
  }
]
