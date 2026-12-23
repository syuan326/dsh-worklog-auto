import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {
  buildWorklogConfig,
  collectSessionActivity,
  discoverRepositories,
  generateWorklog,
  resolveTimeRange,
} from './worklog.js'

export const name = 'dsh-worklog-auto'
export const inject = ['tools']

export const Config = Schema.object({
  dshHome: Schema.string().description('可选，显式指定 DSH_HOME 目录（留空自动读取 DSH_HOME 或 ~/.dsh）'),
  sessionsDir: Schema.string().description('可选，显式指定会话目录（默认 $DSH_HOME/sessions）'),
  outputDir: Schema.string().description('可选，进展日志导出默认目录'),
  repos: Schema.array(Schema.string())
    .default([])
    .description('常驻扫描的 Git 仓库绝对路径列表'),
  defaultAuthor: Schema.string().description('可选，默认过滤的 Git 作者名或邮箱关键字'),
  defaultDays: Schema.number().default(7).description('默认回溯天数（日报可传 1，周报默认 7）'),
  autoDiscoverFromSessions: Schema.boolean()
    .default(true)
    .description('是否自动从活跃会话的 cwd 中发现 Git 仓库'),
  includeUncommitted: Schema.boolean()
    .default(false)
    .description('是否在报告中附带当前未提交的工作区改动'),
  maxCommitsPerRepo: Schema.number().default(80).description('单仓库最多拉取的提交条数'),
  maxSessions: Schema.number().default(80).description('单次报告最多纳入的活跃会话条数'),
})

export function apply(ctx, rawConfig = {}) {
  const config = buildWorklogConfig(rawConfig)
  const log = ctx.logger?.(name) ?? console

  ctx.tools.register(
    defineTool({
      name: 'worklog_generate',
      description:
        '自动聚合指定时间范围内的多仓库 Git 提交与 DSH 会话活动（兼容 .jsonl 与多帧 .jsonl.zstd），按项目工作区聚类输出结构化日报/周报 Markdown，可选落盘保存。',
      parameters: {
        days: {
          type: 'integer',
          description: '回溯天数（如 1 生成日报、7 生成周报），与 since/until 搭配时以显式日期为准。',
        },
        since: {
          type: 'string',
          description: '可选，起始日期（YYYY-MM-DD 或 ISO 时间戳）。',
        },
        until: {
          type: 'string',
          description: '可选，截止日期（YYYY-MM-DD 或 ISO 时间戳）。',
        },
        repos: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，本次额外追加扫描的 Git 仓库绝对路径列表。',
        },
        author: {
          type: 'string',
          description: '可选，按 Git 作者名/邮箱过滤提交；传空字符串表示不过滤。',
        },
        includeUncommitted: {
          type: 'boolean',
          description: '可选，是否附带各仓库当前未提交的改动清单。',
        },
        savePath: {
          type: 'string',
          description: '可选，将生成的 Markdown 保存到该路径（相对路径默认存放在 outputDir 下）。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const result = await generateWorklog(config, {
          days: args?.days,
          since: args?.since,
          until: args?.until,
          repos: args?.repos,
          author: args?.author,
          includeUncommitted: args?.includeUncommitted,
          savePath: args?.savePath,
        })
        if (result.savedTo) {
          return `${result.markdown}\n---\n已保存至：\`${result.savedTo}\``
        }
        return result.markdown
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'worklog_repos',
      description: '查看当前配置及从近期 DSH 会话自动发现的 Git 仓库清单，确认 worklog_generate 的扫描范围。',
      parameters: {
        days: {
          type: 'integer',
          description: '从最近 N 天会话中自动发现工作区，默认 30 天。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const range = resolveTimeRange({ days: Number(args?.days) || 30 }, 30)
        const sessions = await collectSessionActivity(config, range)
        const repos = await discoverRepositories(config, sessions)
        const lines = [
          `### Worklog 扫描仓库清单`,
          '',
          `- **显式配置仓库**：${config.repos.length} 个`,
          `- **自动发现仓库（含配置去重后）**：${repos.length} 个`,
          `- **默认导出目录**：\`${config.outputDir}\``,
        ]
        if (repos.length > 0) {
          lines.push('', ...repos.map((r) => `- \`${r}\``))
        } else {
          lines.push('', '暂未发现可用 Git 仓库，可在配置 `repos` 或调用 `worklog_generate` 时显式传入路径。')
        }
        return lines.join('\n')
      },
    }),
  )

  log.info(`[${name}] loaded (sessionsDir=${config.sessionsDir}, repos=${config.repos.length})`)
}
