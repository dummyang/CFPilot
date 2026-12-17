import { describe, expect, it } from 'vitest'
import {
  isAlreadyRunningScanError,
  isPagesDevHost,
  isScanProgressStale,
  parseSimpleScanLog,
  simpleScanFailureMessage,
} from '../src/simple-ui'

describe('parseSimpleScanLog', () => {
  it('maps quick-scan stages monotonically, including silent tunnel/push phases', () => {
    const seq = [
      '一键优选开始（账号：示例）：数据面 example.pages.dev，控制面 panel.example.pages.dev',
      '已生成 1500 个候选 IP（地址族 v4）',
      '阶段一：TCP 握手初筛（750/1500）',
      '阶段一之二：TLS 握手筛选（300/600）',
      '阶段二：WebSocket 101 校验（60/120）',
      '阶段二：WebSocket 101 校验（120/120）',
      '真实隧道校验完成（通过 8 / 30）',
      '阶段三：跳过测速（按延迟排序）',
      '扫描完成，8 个可用节点',
      '优选 IP 成功，共有 8 个优选 IP 已填入面板',
    ].map((m) => parseSimpleScanLog(m))
    expect(seq.every(Boolean)).toBe(true)
    const pcts = seq.map((p) => p!.pct)
    expect(pcts).toEqual([...pcts].sort((a, b) => a - b))
    // 阶段二跑完停在 65% 并明说进入无逐项日志的隧道校验，而不是装卡死
    expect(seq[5]).toMatchObject({ pct: 65, stage: '真实隧道校验' })
    expect(seq.at(-1)).toMatchObject({ pct: 100, stage: '优选完成' })
  })

  it('ignores unrelated logs', () => {
    expect(parseSimpleScanLog('部署完成')).toBeNull()
    expect(parseSimpleScanLog('')).toBeNull()
  })
})

describe('already-running adoption', () => {
  it('recognizes backend mutex error as adoptable, not failure', () => {
    expect(isAlreadyRunningScanError('已有扫描正在进行，请等它结束')).toBe(true)
    expect(isAlreadyRunningScanError('没有找到可用的 IP')).toBe(false)
  })
})

describe('stale progress hint', () => {
  it('only warns after 90s without new progress', () => {
    const t0 = 1_000_000
    expect(isScanProgressStale(t0, t0 + 89_000)).toBe(false)
    expect(isScanProgressStale(t0, t0 + 90_000)).toBe(true)
    expect(isScanProgressStale(0, t0 + 999_000)).toBe(false)
  })
})

describe('pages.dev host precheck', () => {
  it('detects generated pages.dev data-plane host', () => {
    expect(isPagesDevHost('cpdata.pages.dev')).toBe(true)
    expect(isPagesDevHost('node.example.com')).toBe(false)
    expect(isPagesDevHost('')).toBe(false)
  })
})

describe('push failure message', () => {
  it('humanizes push failure without leaking raw TLS error', () => {
    const msg = simpleScanFailureMessage({
      ok: false,
      errorKind: 'push',
      error: '回填失败：Post "https://example.pages.dev/api/v1/preferred-ips": net/http: TLS handshake timeout',
    })
    expect(msg).toContain('没能写入订阅')
    expect(msg).not.toContain('TLS')
    expect(msg).not.toContain('pages.dev')
  })

  it('keeps other errors readable', () => {
    const msg = simpleScanFailureMessage({ ok: false, error: '没有找到可用的 IP' })
    expect(msg).toContain('没有找到可用的 IP')
  })
})
