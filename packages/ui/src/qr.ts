/**
 * 极简 QR 编码器（字节模式 / 纠错等级 M / 版本 1–10）。
 *
 * 为什么自己写：界面包刻意零运行时依赖（产物是单个 renderer.js，
 * 由 Go 外壳 go:embed 打包），为一个订阅二维码引入第三方库，
 * 等于给供应链和包体都加一笔长期成本。这里只需要把一条
 * 订阅链接（几十字节）编码成二维码，字节模式 + M 级纠错足够。
 *
 * 容量：版本 10 / M 级字节模式上限 213 字节，订阅链接远小于此。
 * 超出容量时抛错，调用方降级为「复制链接」。
 *
 * 实现要点（QR 规范 ISO/IEC 18004）：
 *   - 数据码字：模式指示 0100 + 长度（版本 ≤9 为 8 位，版本 10 为 16 位）
 *   - 纠错码字：GF(256)（本原多项式 0x11d）上的 Reed–Solomon
 *   - 分块交织、掩码选择（罚分规则 1/2/4）、格式/版本信息 BCH
 */

interface QrSpec {
  /** 数据码字总数 */
  dataCodewords: number
  /** 每块纠错码字数 */
  eccPerBlock: number
  /** 分块：[块数, 每块数据码字数][]，短块在前 */
  blocks: Array<[number, number]>
  /** 对齐图案中心坐标 */
  alignment: number[]
  /** 余数位 */
  remainderBits: number
}

/** 版本 1–10、纠错等级 M 的参数表 */
const SPECS: QrSpec[] = [
  { dataCodewords: 16, eccPerBlock: 10, blocks: [[1, 16]], alignment: [], remainderBits: 0 },
  { dataCodewords: 28, eccPerBlock: 16, blocks: [[1, 28]], alignment: [6, 18], remainderBits: 7 },
  { dataCodewords: 44, eccPerBlock: 26, blocks: [[1, 44]], alignment: [6, 22], remainderBits: 7 },
  { dataCodewords: 64, eccPerBlock: 18, blocks: [[2, 32]], alignment: [6, 26], remainderBits: 7 },
  { dataCodewords: 86, eccPerBlock: 24, blocks: [[2, 43]], alignment: [6, 30], remainderBits: 7 },
  { dataCodewords: 108, eccPerBlock: 16, blocks: [[4, 27]], alignment: [6, 34], remainderBits: 7 },
  { dataCodewords: 124, eccPerBlock: 18, blocks: [[4, 31]], alignment: [6, 22, 38], remainderBits: 0 },
  { dataCodewords: 154, eccPerBlock: 22, blocks: [[2, 38], [2, 39]], alignment: [6, 24, 42], remainderBits: 0 },
  { dataCodewords: 182, eccPerBlock: 22, blocks: [[3, 36], [2, 37]], alignment: [6, 26, 46], remainderBits: 0 },
  { dataCodewords: 216, eccPerBlock: 26, blocks: [[4, 43], [1, 44]], alignment: [6, 28, 50], remainderBits: 0 },
]

/* ---------------- GF(256) ---------------- */

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

/** Reed–Solomon 生成多项式（次数 = eccLen） */
function rsGenerator(eccLen: number): number[] {
  let poly = [1]
  for (let i = 0; i < eccLen; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j]!, GF_EXP[i]!)
      next[j + 1] ^= poly[j]!
    }
    poly = next
  }
  return poly
}

function rsEcc(data: number[], eccLen: number): number[] {
  const gen = rsGenerator(eccLen)
  const res = new Array<number>(eccLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ res.shift()!
    res.push(0)
    for (let i = 0; i < eccLen; i++) {
      res[i] ^= gfMul(gen[eccLen - 1 - i]!, factor)
    }
  }
  return res
}

/* ---------------- 数据码字 ---------------- */

function encodeDataCodewords(bytes: Uint8Array, version: number, spec: QrSpec): number[] {
  const bits: number[] = []
  const push = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // 字节模式
  push(bytes.length, version >= 10 ? 16 : 8)
  for (const b of bytes) push(b, 8)
  const capacityBits = spec.dataCodewords * 8
  // 终止符 + 补齐到字节边界
  push(0, Math.min(4, capacityBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const out: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!
    out.push(v)
  }
  // 填充码字交替 0xEC / 0x11
  for (let pad = 0xec; out.length < spec.dataCodewords; pad ^= 0xec ^ 0x11) {
    out.push(pad)
  }
  return out
}

function interleave(data: number[], spec: QrSpec): number[] {
  const blocksData: number[][] = []
  const blocksEcc: number[][] = []
  let offset = 0
  for (const [count, size] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const block = data.slice(offset, offset + size)
      offset += size
      blocksData.push(block)
      blocksEcc.push(rsEcc(block, spec.eccPerBlock))
    }
  }
  const out: number[] = []
  const maxData = Math.max(...blocksData.map((b) => b.length))
  for (let i = 0; i < maxData; i++) {
    for (const block of blocksData) {
      if (i < block.length) out.push(block[i]!)
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const block of blocksEcc) out.push(block[i]!)
  }
  return out
}

/* ---------------- 矩阵 ---------------- */

type Matrix = Array<Array<boolean | null>>

function placeFunctionPatterns(m: Matrix, version: number, spec: QrSpec): void {
  const size = m.length
  const set = (x: number, y: number, v: boolean) => {
    if (x >= 0 && x < size && y >= 0 && y < size) m[y]![x] = v
  }
  // 定位图案 + 分隔符
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }
  finder(3, 3)
  finder(size - 4, 3)
  finder(3, size - 4)
  // 定时图案
  for (let i = 8; i < size - 8; i++) {
    set(i, 6, i % 2 === 0)
    set(6, i, i % 2 === 0)
  }
  // 对齐图案（跳过与定位图案重叠的三个角）
  for (const cy of spec.alignment) {
    for (const cx of spec.alignment) {
      const overlap =
        (cx === spec.alignment[0] && cy === spec.alignment[0]) ||
        (cx === spec.alignment[spec.alignment.length - 1] && cy === spec.alignment[0]) ||
        (cx === spec.alignment[0] && cy === spec.alignment[spec.alignment.length - 1])
      if (overlap && spec.alignment.length > 1) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
  }
  // 格式信息占位（先占坑，掩码选定后回填）+ 固定暗模块
  for (let i = 0; i < 9; i++) {
    if (m[8]![i] === null) m[8]![i] = false
    if (m[i]![8] === null) m[i]![8] = false
  }
  for (let i = 0; i < 8; i++) {
    if (m[8]![size - 1 - i] === null) m[8]![size - 1 - i] = false
    if (m[size - 1 - i]![8] === null) m[size - 1 - i]![8] = false
  }
  m[size - 8]![8] = true
  // 版本信息（版本 ≥7）：右上 6×3 + 左下 3×6
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | (rem & 0xfff)
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1
      m[Math.floor(i / 3)]![size - 11 + (i % 3)] = bit
      m[size - 11 + (i % 3)]![Math.floor(i / 3)] = bit
    }
  }
}

function placeData(m: Matrix, codewords: number[], remainderBits: number): void {
  const size = m.length
  const bits: number[] = []
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1)
  }
  for (let i = 0; i < remainderBits; i++) bits.push(0)
  let idx = 0
  let upward = true
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5 // 跳过垂直定时图案列
    for (let rowStep = 0; rowStep < size; rowStep++) {
      const row = upward ? size - 1 - rowStep : rowStep
      for (const x of [col, col - 1]) {
        if (m[row]![x] === null) {
          m[row]![x] = idx < bits.length ? bits[idx++] === 1 : false
        }
      }
    }
    upward = !upward
  }
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

function applyMask(m: Matrix, reserved: Matrix, mask: number): void {
  const size = m.length
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (reserved[y]![x] === null && MASKS[mask]!(x, y)) {
        m[y]![x] = !m[y]![x]
      }
    }
  }
}

function placeFormat(m: Matrix, mask: number): void {
  const size = m.length
  // 纠错等级 M = 00；5 位数据 + 10 位 BCH（生成多项式 0x537）+ 掩码 0x5412
  const data = (0b00 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  const bits = ((data << 10) | (rem & 0x3ff)) ^ 0x5412
  const bit = (i: number) => ((bits >>> i) & 1) === 1
  // 第一份：左上 L 形
  for (let i = 0; i <= 5; i++) m[8]![i] = bit(i)
  m[8]![7] = bit(6)
  m[8]![8] = bit(7)
  m[7]![8] = bit(8)
  for (let i = 9; i < 15; i++) m[14 - i]![8] = bit(i)
  // 第二份：右上横排 + 左下竖排（暗模块在 (8, size-8)，恒为黑）
  for (let i = 0; i < 8; i++) m[8]![size - 1 - i] = bit(i)
  for (let i = 8; i < 15; i++) m[size - 15 + i]![8] = bit(i)
  m[size - 8]![8] = true
}

/** 罚分（规则 1 同色连跑 + 规则 2 同色块 + 规则 4 黑白比例），够选掩码用 */
function penalty(m: Matrix): number {
  const size = m.length
  let score = 0
  const lines: boolean[][] = []
  for (let y = 0; y < size; y++) lines.push(m[y]!.map((v) => v === true))
  for (let x = 0; x < size; x++) lines.push(m.map((row) => row[x] === true))
  for (const line of lines) {
    let run = 1
    for (let i = 1; i <= line.length; i++) {
      if (i < line.length && line[i] === line[i - 1]) {
        run++
      } else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = m[y]![x]
      if (v === m[y]![x + 1] && v === m[y + 1]![x] && v === m[y + 1]![x + 1]) score += 3
    }
  }
  let dark = 0
  for (const row of m) for (const v of row) if (v) dark++
  const pct = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(pct - 50) / 5) * 10
  return score
}

/**
 * 把文本编码为 QR 模块矩阵（true = 黑模块），不含静区。
 * 超出版本 10 / M 级容量（213 字节）时抛错。
 */
export function qrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  let version = 0
  let spec: QrSpec | null = null
  for (let v = 1; v <= SPECS.length; v++) {
    const s = SPECS[v - 1]!
    const headerBits = 4 + (v >= 10 ? 16 : 8)
    if (headerBits + bytes.length * 8 <= s.dataCodewords * 8) {
      version = v
      spec = s
      break
    }
  }
  if (!spec) throw new Error('内容太长，无法生成二维码')

  const size = version * 4 + 17
  const base: Matrix = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null))
  placeFunctionPatterns(base, version, spec)
  const reserved: Matrix = base.map((row) => [...row])
  placeData(base, interleave(encodeDataCodewords(bytes, version, spec), spec), spec.remainderBits)

  let best: Matrix | null = null
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const candidate: Matrix = base.map((row) => [...row])
    applyMask(candidate, reserved, mask)
    placeFormat(candidate, mask)
    const score = penalty(candidate)
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return best!.map((row) => row.map((v) => v === true))
}

/** 渲染为内联 SVG 字符串（含 4 模块静区），颜色固定黑白保证扫码对比度 */
export function qrSvg(text: string, pixelSize = 220): string {
  const matrix = qrMatrix(text)
  const quiet = 4
  const total = matrix.length + quiet * 2
  let path = ''
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix.length; x++) {
      if (matrix[y]![x]) path += `M${x + quiet} ${y + quiet}h1v1h-1z`
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" ` +
    `viewBox="0 0 ${total} ${total}" role="img" aria-label="订阅二维码">` +
    `<rect width="${total}" height="${total}" fill="#ffffff"/>` +
    `<path d="${path}" fill="#000000"/></svg>`
  )
}
