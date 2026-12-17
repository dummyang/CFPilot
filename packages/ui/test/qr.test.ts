import { describe, expect, it } from 'vitest'
import { qrMatrix, qrSvg } from '../src/qr'

/**
 * 简单模式订阅二维码的编码器回归测试。
 *
 * 结构断言钉住版本选择与定位图案；完整可解码性已用 jsQR 外部验证
 * （含版本 10 长链接与中文），这里不引入解码依赖。
 */
describe('qrMatrix', () => {
  it('短文本用版本 1（21×21）', () => {
    const m = qrMatrix('HELLO')
    expect(m.length).toBe(21)
    expect(m.every((row) => row.length === 21)).toBe(true)
  })

  it('订阅链接长度落在预期版本', () => {
    const url = 'https://x1kfy3m4.pages.dev/sub/123e4567-e89b-12d3-a456-426614174000'
    expect(qrMatrix(url).length).toBe(37) // 版本 5
  })

  it('定位图案与暗模块正确', () => {
    const m = qrMatrix('https://example.pages.dev/sub/abc')
    const size = m.length
    // 左上定位图案：外框黑、内白环、中心 3×3 黑
    expect(m[0]![0]).toBe(true)
    expect(m[0]![6]).toBe(true)
    expect(m[1]![1]).toBe(false)
    expect(m[3]![3]).toBe(true)
    // 右上 / 左下定位图案
    expect(m[0]![size - 1]).toBe(true)
    expect(m[size - 1]![0]).toBe(true)
    // 固定暗模块 (8, size-8)
    expect(m[size - 8]![8]).toBe(true)
  })

  it('超出容量抛错（调用方降级复制链接）', () => {
    expect(() => qrMatrix('x'.repeat(214))).toThrow()
    expect(qrMatrix('x'.repeat(213)).length).toBe(57) // 版本 10 上限
  })

  it('qrSvg 输出带静区的 SVG', () => {
    const svg = qrSvg('https://example.pages.dev/sub/abc', 200)
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('width="200"')
    expect(svg).toContain('fill="#ffffff"')
  })
})
