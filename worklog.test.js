import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { buildWorklogConfig, generateWorklog } from './worklog.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  await execFileAsync('git', args, { cwd })
}

test('dsh-worklog-auto: aggregates git commits and plain/zstd sessions into clustered markdown', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-worklog-test-'))
  const repoDir = path.join(root, 'demo-project')
  const dshHome = path.join(root, 'dsh-home')
  const sessionsDir = path.join(dshHome, 'sessions')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(sessionsDir, { recursive: true })

  // 1. 初始化临时 git 仓库并提交一条记录
  await git(repoDir, ['init'])
  await git(repoDir, ['config', 'user.name', 'Syuan'])
  await git(repoDir, ['config', 'user.email', 'syuan@example.com'])
  await fs.writeFile(path.join(repoDir, 'app.js'), 'export const ok = true\n', 'utf8')
  await git(repoDir, ['add', 'app.js'])
  await git(repoDir, ['commit', '-m', 'feat: bootstrap worklog demo'])

  // 2. 写入一条明文会话与一条级联多帧 zstd 会话
  const now = Date.now()
  const plainLines = [
    JSON.stringify({ type: 'session', version: 4, id: 'sess-wl-1', createdAt: now - 3600_000, cwd: repoDir }),
    JSON.stringify({ type: 'session/title', seq: 1, time: now - 3500_000, data: { title: '搭建自动周报插件' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: now - 3400_000, data: { turn: 1 } }),
    JSON.stringify({
      type: 'tool/call',
      seq: 3,
      time: now - 3300_000,
      data: { name: 'write', arguments: { path: path.join(repoDir, 'app.js') } },
    }),
  ].join('\n') + '\n'
  await fs.writeFile(path.join(sessionsDir, 'sess-wl-1.jsonl'), plainLines, 'utf8')

  const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
  if (hasZstd) {
    const zstdHeader = JSON.stringify({ type: 'session', version: 4, id: 'sess-wl-2', createdAt: now - 1800_000, cwd: repoDir }) + '\n'
    const zstdBody = [
      JSON.stringify({ type: 'session/title', seq: 1, time: now - 1700_000, data: { title: '验证 zstd 多帧读取' } }),
      JSON.stringify({ type: 'turn/start', seq: 2, time: now - 1600_000, data: { turn: 1 } }),
    ].join('\n') + '\n'
    const buf = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(zstdHeader, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(zstdBody, 'utf8')),
    ])
    await fs.writeFile(path.join(sessionsDir, 'sess-wl-2.jsonl.zstd'), buf)
  }

  const config = buildWorklogConfig({
    dshHome,
    autoDiscoverFromSessions: true,
  })

  const outFile = path.join(root, 'weekly.md')
  const report = await generateWorklog(config, { days: 7, savePath: outFile })

  assert.equal(report.totalCommits, 1)
  assert.equal(report.totalSessions, hasZstd ? 2 : 1)
  assert.equal(report.projects.length, 1)
  assert.match(report.markdown, /feat: bootstrap worklog demo/)
  assert.match(report.markdown, /搭建自动周报插件/)
  assert.match(report.markdown, /`app\.js`/)
  if (hasZstd) {
    assert.match(report.markdown, /验证 zstd 多帧读取/)
  }

  const savedContent = await fs.readFile(outFile, 'utf8')
  assert.equal(savedContent, report.markdown)

  await fs.rm(root, { recursive: true, force: true })
})
