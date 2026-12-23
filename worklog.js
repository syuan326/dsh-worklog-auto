import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

const execFileAsync = promisify(execFile)
const ZSTD_MAGIC = 0xfd2fb528
const DAY_MS = 86_400_000

export function resolveDshHome(config = {}) {
  return path.resolve(config?.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
}

export function buildWorklogConfig(raw = {}) {
  const dshHome = resolveDshHome(raw)
  return {
    dshHome,
    sessionsDir: raw.sessionsDir ? path.resolve(raw.sessionsDir) : path.join(dshHome, 'sessions'),
    outputDir: raw.outputDir
      ? path.resolve(raw.outputDir)
      : path.join(dshHome, 'storages', 'dsh-worklog-auto'),
    repos: Array.isArray(raw.repos)
      ? [...new Set(raw.repos.map((r) => String(r || '').trim()).filter(Boolean).map((r) => path.resolve(r)))]
      : [],
    defaultAuthor: typeof raw.defaultAuthor === 'string' && raw.defaultAuthor.trim() ? raw.defaultAuthor.trim() : '',
    defaultDays: Math.max(1, Math.min(365, Number(raw.defaultDays) || 7)),
    autoDiscoverFromSessions: raw.autoDiscoverFromSessions !== false,
    includeUncommitted: Boolean(raw.includeUncommitted),
    maxCommitsPerRepo: Math.max(10, Math.min(500, Number(raw.maxCommitsPerRepo) || 80)),
    maxSessions: Math.max(10, Math.min(500, Number(raw.maxSessions) || 80)),
  }
}

/**
 * 扫描级联多帧 Zstandard 容器（对齐 DSH 0.3 会话日志格式）
 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt zstd session log at byte ${offset}`)
    }
    offset += 4

    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved frame-header bit at byte ${offset - 1}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }

  return { frames }
}

async function readSessionText(filePath) {
  const isZstd = /\.zstd$/i.test(filePath)
  if (!isZstd) {
    return await fs.readFile(filePath, 'utf8')
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return null
  }
  const buf = await fs.readFile(filePath)
  const { frames } = scanZstdFrames(buf)
  if (frames.length === 0) return null
  const parts = frames.map((f) => zlib.zstdDecompressSync(buf.subarray(f.start, f.end)))
  return Buffer.concat(parts).toString('utf8')
}

export function resolveTimeRange(opts = {}, defaultDays = 7) {
  const now = Date.now()
  let untilMs = now
  if (opts.until) {
    const raw = String(opts.until).trim()
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T23:59:59.999Z`) : Date.parse(raw)
    if (Number.isFinite(parsed)) untilMs = parsed
  }

  let sinceMs
  if (opts.since) {
    const raw = String(opts.since).trim()
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T00:00:00.000Z`) : Date.parse(raw)
    if (Number.isFinite(parsed)) sinceMs = parsed
  }
  if (!Number.isFinite(sinceMs)) {
    const days = Math.max(1, Math.min(365, Number(opts.days) || defaultDays))
    sinceMs = untilMs - days * DAY_MS
  }

  if (sinceMs > untilMs) {
    const tmp = sinceMs
    sinceMs = untilMs
    untilMs = tmp
  }

  return {
    sinceMs,
    untilMs,
    sinceIso: new Date(sinceMs).toISOString(),
    untilIso: new Date(untilMs).toISOString(),
  }
}

async function listSessionFiles(rootDir, maxDepth = 4) {
  const results = []
  async function walk(dir, depth) {
    if (depth > maxDepth) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.isFile() && /\.jsonl(?:\.zstd)?$/i.test(entry.name)) {
        results.push(full)
      }
    }
  }
  await walk(rootDir, 0)
  return results
}

function extractTouchedPaths(event) {
  const paths = []
  const data = event?.data
  if (!data || typeof data !== 'object') return paths

  // 从 tool/call 或 tool/result 的参数或 meta 中尽量提取改动文件路径
  const name = String(data.name || data.toolName || data.call?.name || '').toLowerCase()
  const isWriteLike = /(write|edit|patch|create|delete|remove|move|rename)/.test(name)
  const args = data.arguments || data.args || data.input || data.call?.arguments

  if (isWriteLike && args && typeof args === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'targetPath', 'target_file']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        paths.push(args[key].trim())
      }
    }
    if (Array.isArray(args.edits)) {
      for (const e of args.edits) {
        if (typeof e?.path === 'string' && e.path.trim()) paths.push(e.path.trim())
      }
    }
  }

  if (typeof data.meta?.path === 'string' && data.meta.path.trim() && isWriteLike) {
    paths.push(data.meta.path.trim())
  }
  return paths
}

export async function collectSessionActivity(config, range) {
  const files = await listSessionFiles(config.sessionsDir)
  const sessions = []

  for (const filePath of files) {
    const stat = await fs.stat(filePath).catch(() => null)
    if (!stat) continue
    // 文件最后修改时间早于起始时间，直接跳过避免无谓解压
    if (stat.mtimeMs < range.sinceMs) continue

    let text
    try {
      text = await readSessionText(filePath)
    } catch {
      continue
    }
    if (!text) continue

    const lines = text.split(/\r?\n/).filter((l) => l.length > 0)
    if (lines.length === 0) continue

    let header
    try {
      header = JSON.parse(lines[0])
      if (header?.type !== 'session' || typeof header.id !== 'string') continue
    } catch {
      continue
    }

    let title = ''
    let turnsInRange = 0
    let totalTurns = 0
    let toolCallsInRange = 0
    let lastEventMs = Number(header.createdAt) || stat.mtimeMs
    const touchedFiles = new Set()

    for (let i = 1; i < lines.length; i++) {
      let ev
      try {
        ev = JSON.parse(lines[i])
      } catch {
        continue
      }
      if (!ev || typeof ev !== 'object') continue
      const ts = Number(ev.time ?? ev.timestamp ?? 0)
      const inRange = ts > 0 ? ts >= range.sinceMs && ts <= range.untilMs : stat.mtimeMs >= range.sinceMs && stat.mtimeMs <= range.untilMs

      if (ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
        title = ev.data.title.trim()
      }
      if (ev.type === 'turn/start') {
        totalTurns += 1
        if (inRange) turnsInRange += 1
      }
      if (inRange) {
        if (ts > lastEventMs) lastEventMs = ts
        if (ev.type === 'tool/call' || ev.type === 'tool/result') {
          if (ev.type === 'tool/call') toolCallsInRange += 1
          for (const p of extractTouchedPaths(ev)) touchedFiles.add(p)
        }
      }
    }

    const headerCreated = Number(header.createdAt) || 0
    const createdInRange = headerCreated >= range.sinceMs && headerCreated <= range.untilMs
    if (turnsInRange === 0 && !createdInRange && !(stat.mtimeMs >= range.sinceMs && stat.mtimeMs <= range.untilMs)) {
      continue
    }

    sessions.push({
      sessionId: header.id,
      title: title || header.id,
      cwd: header.cwd ? path.resolve(String(header.cwd)) : '',
      turnsInRange: turnsInRange || totalTurns,
      totalTurns,
      toolCallsInRange,
      touchedFiles: [...touchedFiles].slice(0, 20),
      lastActiveMs: Math.min(range.untilMs, Math.max(lastEventMs, stat.mtimeMs)),
    })
  }

  sessions.sort((a, b) => b.lastActiveMs - a.lastActiveMs)
  return sessions.slice(0, config.maxSessions)
}

async function runGit(cwd, args, timeoutMs = 8000) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
}

export async function resolveGitRoot(dirPath) {
  if (!dirPath) return null
  try {
    const st = await fs.stat(dirPath)
    if (!st.isDirectory()) return null
    const out = await runGit(dirPath, ['rev-parse', '--show-toplevel'], 3000)
    const root = out.trim()
    return root ? path.resolve(root) : null
  } catch {
    return null
  }
}

export async function collectGitRepoActivity(repoDir, range, opts = {}) {
  const root = await resolveGitRoot(repoDir)
  if (!root) return null

  const branch = (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000).catch(() => '')).trim() || 'HEAD'
  const logArgs = [
    'log',
    `--since=${range.sinceIso}`,
    `--until=${range.untilIso}`,
    `--max-count=${opts.maxCommits || 80}`,
    '--no-merges',
    '--date=iso-strict',
    '--pretty=format:%H%x1f%h%x1f%ad%x1f%an%x1f%s%x1e',
  ]
  if (opts.author) {
    logArgs.push(`--author=${opts.author}`)
  }

  const rawLog = await runGit(root, logArgs).catch(() => '')
  const commits = []
  for (const record of rawLog.split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const [hash, shortHash, date, author, subject] = trimmed.split('\x1f')
    if (!hash || !subject) continue
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      date: date || '',
      author: author || '',
      subject: subject.trim(),
    })
  }

  let filesChanged = 0
  let insertions = 0
  let deletions = 0
  if (commits.length > 0 && opts.includeDiffStat !== false) {
    const statArgs = [
      'log',
      `--since=${range.sinceIso}`,
      `--until=${range.untilIso}`,
      '--no-merges',
      '--shortstat',
      '--pretty=format:',
    ]
    if (opts.author) statArgs.push(`--author=${opts.author}`)
    const statOut = await runGit(root, statArgs).catch(() => '')
    for (const line of statOut.split(/\r?\n/)) {
      const f = line.match(/(\d+)\s+files?\s+changed/)
      const ins = line.match(/(\d+)\s+insertions?\(\+\)/)
      const del = line.match(/(\d+)\s+deletions?\(-\)/)
      if (f) filesChanged += Number(f[1])
      if (ins) insertions += Number(ins[1])
      if (del) deletions += Number(del[1])
    }
  }

  let dirtyFiles = []
  if (opts.includeUncommitted) {
    const statusOut = await runGit(root, ['status', '--porcelain']).catch(() => '')
    dirtyFiles = statusOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 30)
  }

  return {
    repoRoot: root,
    name: path.basename(root),
    branch,
    commits,
    stats: { filesChanged, insertions, deletions },
    dirtyFiles,
  }
}

export async function discoverRepositories(config, sessions = [], extraRepos = []) {
  const candidates = new Set([...config.repos])
  for (const r of extraRepos) {
    if (r && String(r).trim()) candidates.add(path.resolve(String(r).trim()))
  }
  if (config.autoDiscoverFromSessions) {
    for (const s of sessions) {
      if (s.cwd) candidates.add(s.cwd)
    }
  }

  const roots = new Set()
  for (const dir of candidates) {
    const root = await resolveGitRoot(dir)
    if (root) roots.add(root)
  }
  return [...roots].sort()
}

export async function generateWorklog(config, opts = {}) {
  const range = resolveTimeRange(opts, config.defaultDays)
  const sessions = await collectSessionActivity(config, range)
  const extraRepos = Array.isArray(opts.repos) ? opts.repos : []
  const repoRoots = await discoverRepositories(config, sessions, extraRepos)
  const author = opts.author !== undefined ? String(opts.author || '').trim() : config.defaultAuthor

  const repoActivities = []
  for (const root of repoRoots) {
    const act = await collectGitRepoActivity(root, range, {
      author,
      maxCommits: config.maxCommitsPerRepo,
      includeDiffStat: opts.includeDiffStat !== false,
      includeUncommitted: opts.includeUncommitted ?? config.includeUncommitted,
    })
    if (act && (act.commits.length > 0 || act.dirtyFiles.length > 0)) {
      repoActivities.push(act)
    }
  }

  // 按项目/工作区聚合 Git 提交与会话
  const buckets = new Map()
  const ensureBucket = (key, label) => {
    if (!buckets.has(key)) {
      buckets.set(key, { key, label, repo: null, sessions: [] })
    }
    return buckets.get(key)
  }

  for (const repo of repoActivities) {
    const b = ensureBucket(repo.repoRoot, repo.name)
    b.repo = repo
  }

  for (const s of sessions) {
    let matchedKey = s.cwd || '__general__'
    for (const repo of repoActivities) {
      if (s.cwd && (s.cwd === repo.repoRoot || s.cwd.startsWith(`${repo.repoRoot}${path.sep}`))) {
        matchedKey = repo.repoRoot
        break
      }
    }
    const label = matchedKey === '__general__' ? '通用 / 未绑定目录' : path.basename(matchedKey)
    ensureBucket(matchedKey, label).sessions.push(s)
  }

  const projects = [...buckets.values()].sort((a, b) => {
    const scoreA = (a.repo?.commits.length || 0) * 3 + a.sessions.length
    const scoreB = (b.repo?.commits.length || 0) * 3 + b.sessions.length
    return scoreB - scoreA
  })

  const totalCommits = repoActivities.reduce((s, r) => s + r.commits.length, 0)
  const totalInsertions = repoActivities.reduce((s, r) => s + r.stats.insertions, 0)
  const totalDeletions = repoActivities.reduce((s, r) => s + r.stats.deletions, 0)

  const markdown = renderWorklogMarkdown({
    range,
    author,
    repoRootsScanned: repoRoots.length,
    totalCommits,
    totalInsertions,
    totalDeletions,
    totalSessions: sessions.length,
    projects,
  })

  let savedTo = null
  if (opts.savePath) {
    const target = path.isAbsolute(opts.savePath)
      ? opts.savePath
      : path.join(config.outputDir, opts.savePath)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, markdown, 'utf8')
    savedTo = target
  }

  return {
    range,
    repoRootsScanned: repoRoots,
    totalCommits,
    totalInsertions,
    totalDeletions,
    totalSessions: sessions.length,
    projects,
    markdown,
    savedTo,
  }
}

export function renderWorklogMarkdown(report) {
  const sinceDate = report.range.sinceIso.slice(0, 10)
  const untilDate = report.range.untilIso.slice(0, 10)
  const lines = [
    `# 工作进展日志（${sinceDate} ~ ${untilDate}）`,
    '',
    `- **统计范围**：${report.range.sinceIso.slice(0, 16).replace('T', ' ')} 至 ${report.range.untilIso.slice(0, 16).replace('T', ' ')} (UTC)`,
    `- **总览**：扫描 ${report.repoRootsScanned} 个 Git 仓库，共 **${report.totalCommits}** 次提交（+${report.totalInsertions} / -${report.totalDeletions}），活跃 DSH 会话 **${report.totalSessions}** 条`,
  ]
  if (report.author) {
    lines.push(`- **提交作者过滤**：\`${report.author}\``)
  }

  if (report.projects.length === 0) {
    lines.push('', '该时间段内未检测到 Git 提交或活跃会话记录。')
    return lines.join('\n')
  }

  for (const proj of report.projects) {
    const commitCount = proj.repo?.commits.length || 0
    const sessionCount = proj.sessions.length
    lines.push('', `## ${proj.label}`, '')
    if (proj.key !== '__general__') {
      lines.push(`- **路径**：\`${proj.key}\`${proj.repo ? `（分支 \`${proj.repo.branch}\`，${commitCount} 次提交，+${proj.repo.stats.insertions}/-${proj.repo.stats.deletions}）` : ''}`)
    }

    if (proj.repo && commitCount > 0) {
      lines.push('', '### Git 提交')
      for (const c of proj.repo.commits.slice(0, 30)) {
        lines.push(`- \`${c.shortHash}\` (${c.date.slice(0, 10)}) ${c.subject} — *${c.author}*`)
      }
      if (commitCount > 30) {
        lines.push(`- …其余 ${commitCount - 30} 条提交已省略`)
      }
    }

    if (proj.repo && proj.repo.dirtyFiles.length > 0) {
      lines.push('', `### 未提交改动（${proj.repo.dirtyFiles.length} 项）`)
      for (const f of proj.repo.dirtyFiles.slice(0, 15)) {
        lines.push(`- \`${f}\``)
      }
    }

    if (sessionCount > 0) {
      lines.push('', `### 关联 DSH 会话（${sessionCount} 条）`)
      for (const s of proj.sessions.slice(0, 20)) {
        const dt = new Date(s.lastActiveMs).toISOString().slice(0, 10)
        const filesHint = s.touchedFiles.length > 0 ? ` · 涉及 ${s.touchedFiles.slice(0, 4).map((f) => `\`${path.basename(f)}\``).join(', ')}` : ''
        lines.push(`- **${s.title}**（\`${s.sessionId}\`，${dt}，${s.turnsInRange} 轮${filesHint}）`)
      }
    }
  }

  return `${lines.join('\n')}\n`
}
