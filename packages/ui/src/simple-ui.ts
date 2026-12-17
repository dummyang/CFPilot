/**
 * 简单模式（Mac 傻瓜界面）：引导向导 + 双功能主页。
 *
 * 设计原则（Mars 2026-12-17 拍板）：
 *   - 只改界面层，全部复用 window.cfpilot 现有桥接，不动后端语义。
 *   - 不在 App 内收集 Cloudflare 密码：跳官方页面登录，
 *     用官方令牌模板链接预填权限，用户复制令牌粘回来。
 *   - 默认无域名（Pages 形态）；复杂界面完整保留为「高级模式」。
 *   - 部署后只有两个功能：我的订阅（二维码/链接/面板）+ 优选加速。
 *   - 面板用系统浏览器打开：面板会话 Cookie 是 SameSite=Strict，
 *     App 内 iframe 跨站嵌入带不上 Cookie 会登录失败（2026-12-17 真机验证），
 *     且面板 API 无 CSRF 校验，不能靠放宽 Cookie 解决。
 *
 * 本模块自带 DOM 与样式（注入 overlay），不改 index.html 结构；
 * 高级模式就是隐藏 overlay，旧界面原样可用，并留一个返回按钮。
 */
import { qrSvg } from './qr'

/** 无域名 Pages 形态所需令牌权限（README 口径，key 经 Cloudflare 官方
 *  令牌模板文档核实：account_settings / workers_kv_storage / page） */
const TOKEN_PERMISSIONS = [
  { key: 'account_settings', type: 'read' },
  { key: 'workers_kv_storage', type: 'edit' },
  { key: 'page', type: 'edit' },
]

function tokenTemplateUrl(): string {
  const perms = encodeURIComponent(JSON.stringify(TOKEN_PERMISSIONS))
  return (
    'https://dash.cloudflare.com/profile/api-tokens' +
    `?permissionGroupKeys=${perms}&accountId=*&zoneId=all&name=CFPilot`
  )
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  const buf = new Uint32Array(16)
  crypto.getRandomValues(buf)
  return Array.from(buf, (n) => alphabet[n % alphabet.length]).join('')
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    return ok
  }
}

const CSS = `
#simpleUi { position: fixed; inset: 0; z-index: 900; background: var(--bg-base);
  color: var(--text-main); font-family: var(--font-sans); overflow-y: auto; }
#simpleUi[hidden] { display: none !important; }
.su-wrap { max-width: 880px; margin: 0 auto; padding: 28px 24px 48px; }
.su-top { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
.su-brand { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
.su-brand small { display: block; font-size: 12px; font-weight: 400; color: var(--text-secondary); margin-top: 2px; }
.su-spacer { flex: 1; }
.su-gear { position: relative; }
.su-gear > button { background: var(--bg-btn); color: var(--text-main); border: 1px solid var(--border);
  border-radius: 8px; padding: 7px 14px; font-size: 13px; cursor: pointer; font-family: inherit; }
.su-gear > button:hover { background: var(--bg-btn-hover); }
.su-menu { position: absolute; right: 0; top: calc(100% + 6px); min-width: 190px; z-index: 5;
  background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: var(--shadow-lg); padding: 6px; }
.su-menu[hidden] { display: none !important; }
.su-menu button { display: block; width: 100%; text-align: left; background: none; border: none;
  color: var(--text-main); padding: 9px 12px; border-radius: 6px; font-size: 13px; cursor: pointer; font-family: inherit; }
.su-menu button:hover { background: var(--bg-hover); }
.su-card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 14px;
  padding: 28px; box-shadow: var(--shadow-sm); }
.su-wizard { max-width: 560px; margin: 36px auto 0; }
.su-steps { display: flex; gap: 6px; margin-bottom: 22px; }
.su-steps i { flex: 1; height: 4px; border-radius: 2px; background: var(--border); }
.su-steps i.on { background: var(--primary); }
.su-h { font-size: 22px; font-weight: 700; letter-spacing: -0.01em; margin-bottom: 10px; }
.su-p { font-size: 14px; line-height: 1.65; color: var(--text-secondary); margin-bottom: 14px; }
.su-p b { color: var(--text-main); }
.su-ol { margin: 0 0 18px 20px; font-size: 14px; line-height: 1.9; color: var(--text-secondary); }
.su-ol b { color: var(--text-main); }
.su-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  background: var(--primary-fill); color: var(--primary-on-fill); border: none; border-radius: 10px;
  padding: 13px 26px; font-size: 15px; font-weight: 600; cursor: pointer; font-family: inherit; }
.su-btn:hover { background: var(--primary-fill-hover); }
.su-btn:disabled { opacity: .45; cursor: default; }
.su-btn.block { display: flex; width: 100%; }
.su-btn.ghost { background: var(--bg-btn); color: var(--text-main); border: 1px solid var(--border); font-weight: 500; }
.su-btn.ghost:hover { background: var(--bg-btn-hover); }
.su-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.su-row .su-btn { flex: 1; }
.su-link { background: none; border: none; color: var(--primary-text); font-size: 13px;
  cursor: pointer; font-family: inherit; padding: 6px 2px; }
.su-link:hover { text-decoration: underline; }
.su-escape { text-align: center; margin-top: 18px; }
.su-input { width: 100%; background: var(--bg-input); color: var(--text-main);
  border: 1px solid var(--border); border-radius: 10px; padding: 13px 14px;
  font-size: 15px; font-family: var(--font-mono); margin-bottom: 12px; }
.su-input:focus { outline: 2px solid var(--primary); outline-offset: 0; border-color: transparent; }
.su-label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.su-hint { font-size: 12px; color: var(--text-muted); line-height: 1.6; margin-top: 8px; }
.su-err { background: var(--err-bg); color: var(--err); border-radius: 10px;
  padding: 12px 14px; font-size: 13px; line-height: 1.6; margin-bottom: 14px; }
.su-ok { background: var(--ok-bg); color: var(--ok); border-radius: 10px;
  padding: 12px 14px; font-size: 13px; line-height: 1.6; margin-bottom: 14px; }
.su-account { display: flex; width: 100%; text-align: left; background: var(--bg-elevated);
  border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px;
  color: var(--text-main); font-size: 15px; cursor: pointer; font-family: inherit; }
.su-account:hover { border-color: var(--primary); }
.su-checklist { list-style: none; margin: 6px 0 18px; font-size: 15px; line-height: 2.2; color: var(--text-muted); }
.su-checklist li.done { color: var(--text-main); }
.su-checklist li.doing { color: var(--primary-text); font-weight: 600; }
.su-spin { display: inline-block; width: 14px; height: 14px; border-radius: 50%;
  border: 2px solid var(--border); border-top-color: var(--primary);
  animation: su-rot .8s linear infinite; vertical-align: -2px; margin-right: 8px; }
@keyframes su-rot { to { transform: rotate(360deg); } }
.su-home { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-top: 24px; }
@media (max-width: 720px) { .su-home { grid-template-columns: 1fr; } }
.su-home .su-card { display: flex; flex-direction: column; align-items: center; text-align: center; }
.su-home h2 { font-size: 18px; font-weight: 700; margin-bottom: 8px; }
.su-qr { background: #fff; border-radius: 12px; padding: 10px; line-height: 0; margin: 8px 0 14px; }
.su-sub-link { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted);
  word-break: break-all; margin-bottom: 14px; max-width: 100%; }
.su-home .su-row { width: 100%; margin-top: auto; }
.su-status { font-size: 13px; color: var(--text-secondary); line-height: 1.7; min-height: 44px; margin-bottom: 12px; }
.su-progress { width: 100%; height: 8px; border-radius: 999px; background: var(--border);
  overflow: hidden; margin: 2px 0 12px; }
.su-progress[hidden] { display: none !important; }
.su-progress i { display: block; height: 100%; width: 0; border-radius: 999px;
  background: var(--primary); transition: width .4s ease; }
.su-scan-actions { width: 100%; }
.su-scan-actions .su-btn { flex: 1; }
.su-back-pill { position: fixed; right: 18px; bottom: 18px; z-index: 901;
  background: var(--primary-fill); color: var(--primary-on-fill); border: none; border-radius: 999px;
  padding: 10px 18px; font-size: 13px; font-weight: 600; cursor: pointer;
  box-shadow: var(--shadow-lg); font-family: inherit; }
.su-back-pill[hidden] { display: none !important; }
.su-loading { text-align: center; padding: 120px 0; color: var(--text-secondary); font-size: 15px; }
details.su-optional { margin: 4px 0 14px; }
details.su-optional summary { font-size: 13px; color: var(--primary-text); cursor: pointer; padding: 4px 0; }
`

interface HomeData {
  panelUrl: string
  panelPassword: string
  subscriptionUrl: string
}


export interface SimpleScanProgress {
  pct: number
  stage: string
  detail: string
}

/**
 * 把后端优选日志映射成简单模式进度。
 *
 * 注意：一键优选（/api/scan/quick）不写 scanStatus 的 pct/stage 快照
 * （那是高级模式 /api/scan/run 的进度状态），所以简单层只能靠日志
 * 阶段 + scanStatus.running 互斥标记判断。阶段二跑完后是真实隧道
 * 校验（串行、逐个候选、无逐项日志），再之后是回填面板
 * （取令牌 + 写面板，pages.dev 直连慢时要等几十秒）——这两段
 * 日志稀疏，百分比停住不等于死锁，界面要如实说明。
 */
export function parseSimpleScanLog(message: string): SimpleScanProgress | null {
  const msg = String(message || '')
  const m = /（(\d+)\/(\d+)）/.exec(msg)
  const local = m && Number(m[2]) > 0 ? Math.max(0, Math.min(1, Number(m[1]) / Number(m[2]))) : null
  const at = (base: number, span: number, stage: string): SimpleScanProgress => ({
    pct: Math.round(base + (local ?? 0.05) * span),
    stage,
    detail: m ? `${stage} ${m[1]}/${m[2]}` : stage,
  })
  if (msg.includes('优选 IP 成功')) return { pct: 100, stage: '优选完成', detail: '优选完成' }
  if (msg.includes('扫描完成') && msg.includes('可用节点'))
    return { pct: 86, stage: '回填面板', detail: '扫描完成，正在回填面板' }
  if (msg.includes('面板登录经代理'))
    return { pct: 90, stage: '回填面板', detail: '正在经代理回填面板' }
  if (msg.includes('真实隧道校验完成'))
    return { pct: 80, stage: '回填准备', detail: '真实隧道校验完成，准备回填' }
  if (msg.includes('跳过测速')) return { pct: 82, stage: '回填准备', detail: '跳过测速，准备回填' }
  if (msg.includes('阶段二') || msg.includes('101 校验') || msg.includes('PING/PONG')) {
    if (m && Number(m[1]) >= Number(m[2]) && Number(m[2]) > 0)
      return { pct: 65, stage: '真实隧道校验', detail: '协议验证完成，正在做真实隧道校验' }
    return at(40, 25, '协议验证')
  }
  if (msg.includes('阶段一之二') || msg.includes('TLS 握手筛选')) return at(20, 20, 'TLS 筛选')
  if (msg.includes('阶段一') || msg.includes('TCP 握手')) return at(3, 17, '连通性测试')
  if (
    msg.includes('一键优选开始') ||
    msg.includes('正在读取部署清单') ||
    msg.includes('已生成') && msg.includes('候选')
  )
    return { pct: 3, stage: '准备', detail: '正在准备候选入口' }
  return null
}

/** 数据面 host 是否为 pages.dev 生成域名（无自定义域名）。 */
export function isPagesDevHost(host: string): boolean {
  return String(host || '').trim().toLowerCase().endsWith('.pages.dev')
}

/**
 * 简单模式优选失败文案。回填失败（errorKind=push）不甩英文原文给小白：
 * 优选本身已选出入口，只是没写进订阅，给可执行提示；原文在日志/高级模式。
 */
export function simpleScanFailureMessage(result: QuickScanResult): string {
  if (result.errorKind === 'push') {
    return '优选已选出入口，但没能写入订阅。默认节点仍可正常使用；请检查网络后重试，或到高级模式查看日志。'
  }
  return `优选没成功：${result.error || '未知原因'}。默认节点仍可正常使用，可稍后再试。`
}

export function isAlreadyRunningScanError(error: string): boolean {
  return String(error || '').includes('已有扫描正在进行')
}

/** 进度长时间不变判定（毫秒）：隧道校验/回填日志稀疏，90 秒无新进度才提醒。 */
export function isScanProgressStale(lastProgressAt: number, now: number, staleMs = 90_000): boolean {
  return lastProgressAt > 0 && now - lastProgressAt >= staleMs
}

export function initSimpleUi(switchPage: (name: string) => void): void {
  // 托盘菜单带 ?page= 跳转时尊重原意，直接进高级模式对应页
  const pageParam = new URLSearchParams(location.search).get('page')
  if (pageParam) return
  if (!window.cfpilot) return

  const style = document.createElement('style')
  style.textContent = CSS
  document.head.appendChild(style)

  const root = document.createElement('div')
  root.id = 'simpleUi'
  document.body.appendChild(root)

  const backPill = document.createElement('button')
  backPill.className = 'su-back-pill'
  backPill.textContent = '← 返回简单模式'
  backPill.hidden = true
  document.body.appendChild(backPill)

  let accountId = ''
  let accountName = ''
  let home: HomeData | null = null
  let deployPassword = ''

  /* 简单优选状态必须活在闭包里、不能绑 DOM：切高级模式再切回来会
   * 重渲染主页，旧实现里按钮/状态节点被换掉，进行中的优选就“消失”了，
   * 新按钮还能再点一次撞上后端互斥（2026-12-17 Mac mini 真机）。 */
  type ScanPhase = 'idle' | 'running' | 'stopping' | 'done' | 'failed' | 'stopped'
  const scanState = {
    phase: 'idle' as ScanPhase,
    pct: 0,
    stage: '',
    detail: '',
    message: '',
    startedAt: 0,
    lastProgressAt: 0,
    adopted: false,
    stopRequested: false,
    stopRequestedAt: 0,
  }
  let scanRunId = 0
  let scanOwnPending = false
  let scanPollTimer: number | undefined
  let scanNotRunningPolls = 0
  let scanLogSubscribed = false
  /* 无自定义域名时数据面 host 是 *.pages.dev：探针拿它当 SNI/Host 打候选 IP，
   * 在部分网络会被阻断（高级模式自动识别有此警告，见 renderer 与 node_host.go），
   * 优选大概率长时间超时。简单层必须前置提示，不能让用户点完干等。 */
  let scanHostWarning = ''
  let scanHostChecked = false
  let scanConfirmArmed = false

  const api = window.cfpilot

  function headerHtml(): string {
    return `
    <div class="su-top">
      <div class="su-brand">CFPilot<small>简单模式 · 部署在你自己的 Cloudflare 账户</small></div>
      <div class="su-spacer"></div>
      <div class="su-gear">
        <button type="button" id="suGearBtn" aria-haspopup="true">⚙ 设置</button>
        <div class="su-menu" id="suMenu" hidden>
          <button type="button" id="suMenuAdvanced">高级模式</button>
          <button type="button" id="suMenuRedeploy">重新部署</button>
          <button type="button" id="suMenuAbout">关于</button>
        </div>
      </div>
    </div>`
  }

  function bindHeader(): void {
    const menu = root.querySelector<HTMLElement>('#suMenu')
    root.querySelector('#suGearBtn')?.addEventListener('click', () => {
      if (menu) menu.hidden = !menu.hidden
    })
    root.querySelector('#suMenuAdvanced')?.addEventListener('click', () => enterAdvanced())
    root.querySelector('#suMenuRedeploy')?.addEventListener('click', () => void redeploy())
    root.querySelector('#suMenuAbout')?.addEventListener('click', () => enterAdvanced('about'))
  }

  function enterAdvanced(page?: string): void {
    root.hidden = true
    backPill.hidden = false
    if (page) switchPage(page)
  }

  backPill.addEventListener('click', () => {
    backPill.hidden = true
    root.hidden = false
    void refreshHome()
  })

  function stepsHtml(current: number): string {
    return `<div class="su-steps">${[1, 2, 3, 4]
      .map((i) => `<i class="${i <= current ? 'on' : ''}"></i>`)
      .join('')}</div>`
  }

  function wizardShell(step: number, inner: string): void {
    root.innerHTML = `
      <div class="su-wrap">${headerHtml()}
        <div class="su-card su-wizard">${stepsHtml(step)}${inner}</div>
        <div class="su-escape"><button type="button" class="su-link" id="suEscape">我是老用户，进入高级模式 →</button></div>
      </div>`
    bindHeader()
    root.querySelector('#suEscape')?.addEventListener('click', () => enterAdvanced())
  }

  /* ---------------- 向导第 1 步：欢迎 ---------------- */

  function showWelcome(): void {
    wizardShell(
      1,
      `
      <div class="su-h">先准备一个 Cloudflare 账号</div>
      <p class="su-p">你的节点会部署在<b>你自己的免费 Cloudflare 账户</b>里，不经过任何人的服务器。
      所以第一步，是让 Cloudflare 知道「这是你本人在操作」。</p>
      <p class="su-p">点下面按钮会打开 <b>Cloudflare 官方页面</b>：在那里登录（没有账号就免费注册），
      然后创建一个专用令牌。<b>本 App 不收集你的 Cloudflare 密码</b>，密码只输入给 Cloudflare 官方。</p>
      <ol class="su-ol">
        <li>在官方页面<b>登录</b>（或注册）</li>
        <li>权限已经替你填好，点「<b>继续</b>」→「<b>创建令牌</b>」</li>
        <li><b>复制</b>生成的令牌，回到这里粘贴</li>
      </ol>
      <button type="button" class="su-btn block" id="suOpenCf">去 Cloudflare 创建令牌</button>
      <div style="height:10px"></div>
      <button type="button" class="su-btn ghost block" id="suHaveToken">我已经有令牌了，下一步</button>`
    )
    root.querySelector('#suOpenCf')?.addEventListener('click', () => {
      void api.openExternal(tokenTemplateUrl())
      showTokenStep()
    })
    root.querySelector('#suHaveToken')?.addEventListener('click', () => showTokenStep())
  }

  /* ---------------- 向导第 2 步：粘贴令牌 ---------------- */

  function showTokenStep(error = ''): void {
    wizardShell(
      2,
      `
      <div class="su-h">粘贴刚才复制的令牌</div>
      <p class="su-p">令牌只保存在这台设备上，用来把节点部署到你的账户。</p>
      ${error ? `<div class="su-err">${esc(error)}</div>` : ''}
      <input class="su-input" id="suToken" type="password" autocomplete="off"
        placeholder="在这里粘贴令牌" />
      <div class="su-row">
        <button type="button" class="su-btn ghost" id="suPaste">从剪贴板粘贴</button>
        <button type="button" class="su-btn" id="suTokenNext">下一步</button>
      </div>
      <p class="su-hint" id="suPasteHint" hidden>读不到剪贴板：长按上面的输入框，点「粘贴」即可。</p>
      <div class="su-escape"><button type="button" class="su-link" id="suBack1">← 上一步</button></div>`
    )
    const input = root.querySelector<HTMLInputElement>('#suToken')!
    input.focus()
    root.querySelector('#suBack1')?.addEventListener('click', () => showWelcome())
    root.querySelector('#suPaste')?.addEventListener('click', async () => {
      try {
        input.value = (await navigator.clipboard.readText()).trim()
      } catch {
        const hint = root.querySelector<HTMLElement>('#suPasteHint')
        if (hint) hint.hidden = false
        input.focus()
      }
    })
    const next = root.querySelector<HTMLButtonElement>('#suTokenNext')!
    const submit = async () => {
      const token = input.value.trim()
      if (token.length < 20) {
        showTokenStep('这看起来不像完整的令牌，请确认复制完整后再粘贴。')
        return
      }
      next.disabled = true
      next.innerHTML = '<span class="su-spin"></span>正在验证令牌…'
      try {
        await saveToken(token)
        const detected = await api.detectAccount()
        const accounts = detected.accounts ?? []
        if (accounts.length > 1) {
          showAccountPicker(accounts)
          return
        }
        accountId = detected.accountId || accounts[0]?.id || ''
        accountName = detected.accountName || accounts[0]?.name || ''
        if (!accountId) {
          showTokenStep('令牌有效，但没读到账号。请确认创建令牌时权限没有被改动，或重新创建一个。')
          return
        }
        await rememberAccount()
        await afterAccountReady()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showTokenStep(`令牌验证失败：${msg}。请确认复制的是刚创建的令牌，或回到上一步重新创建。`)
      }
    }
    next.addEventListener('click', () => void submit())
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void submit()
    })
  }

  async function saveToken(token: string): Promise<void> {
    const profiles = await api.listProfiles()
    const active = profiles.find((p) => p.active)
    if (active) {
      const saved = await api.saveCredentials({ cfToken: token })
      if (saved && saved.saved === false) throw new Error('令牌保存失败')
    } else {
      const created = await api.createProfile('', { cfToken: token })
      if (!created.hasToken) {
        const saved = await api.updateProfile(created.id, { cfToken: token })
        if (!saved.ok) throw new Error(saved.error ?? '令牌保存失败')
      }
    }
  }

  async function rememberAccount(): Promise<void> {
    try {
      const profiles = await api.listProfiles()
      const active = profiles.find((p) => p.active)
      if (active) await api.updateProfile(active.id, { accountId, accountName })
    } catch {
      /* 写回账号名失败不阻断向导 */
    }
  }

  function showAccountPicker(accounts: Array<{ id: string; name: string }>): void {
    wizardShell(
      2,
      `
      <div class="su-h">选择要部署的账号</div>
      <p class="su-p">这个令牌下有多个 Cloudflare 账号，选一个用来部署（一般选你自己的那个）。</p>
      ${accounts
        .map(
          (a, i) =>
            `<button type="button" class="su-account" data-idx="${i}">${esc(a.name || a.id)}</button>`
        )
        .join('')}`
    )
    root.querySelectorAll<HTMLButtonElement>('.su-account').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const picked = accounts[Number(btn.dataset.idx)]!
        accountId = picked.id
        accountName = picked.name
        await rememberAccount()
        await afterAccountReady()
      })
    })
  }

  /** 账号就绪后：已有实例直接进主页，否则继续向导设置 */
  async function afterAccountReady(): Promise<void> {
    try {
      const { options } = await api.listKvOptions(accountId)
      const instances = options.filter((o) => o.ownership === 'instance')
      if (instances.length === 1) {
        await api.saveCredentials({ kvNamespaceId: instances[0]!.id })
        if (await loadHome()) {
          showHome('检测到你已经部署过，直接进入。')
          return
        }
      } else if (instances.length > 1) {
        // 多实例不替用户猜，交给高级模式选择
        wizardShell(
          2,
          `
          <div class="su-h">检测到多个已部署实例</div>
          <p class="su-p">这个账号下有 ${instances.length} 套 CFPilot，简单模式不替你选，
          请到高级模式的「凭据」页选定要用的那一套。</p>
          <button type="button" class="su-btn block" id="suGoAdvanced">进入高级模式选择</button>`
        )
        root
          .querySelector('#suGoAdvanced')
          ?.addEventListener('click', () => enterAdvanced('cred'))
        return
      }
    } catch {
      /* 查不到实例就按首次部署继续 */
    }
    showSettingsStep()
  }

  /* ---------------- 向导第 3 步：设置 ---------------- */

  function showSettingsStep(): void {
    if (!deployPassword) deployPassword = generatePassword()
    wizardShell(
      3,
      `
      <div class="su-h">设置面板密码</div>
      <p class="su-p">部署完成后，你用这个密码登录管理面板。已经替你生成了一个强的，
      <b>请保存好</b>（可以改成你记得住的）。</p>
      <label class="su-label" for="suPanelPw">面板密码</label>
      <input class="su-input" id="suPanelPw" type="text" autocomplete="off"
        value="${esc(deployPassword)}" />
      <div class="su-row" style="margin-bottom:14px">
        <button type="button" class="su-btn ghost" id="suCopyPw">复制密码</button>
        <button type="button" class="su-btn ghost" id="suRegenPw">换一个</button>
      </div>
      <details class="su-optional">
        <summary>我有自己的域名（可选，不填也能用）</summary>
        <p class="su-hint" style="margin-bottom:8px">域名需已托管在当前 Cloudflare 账号下。
        不填也能部署、扫码即用，优选结果会自动写入订阅；有自己的域名，优选更快更稳。</p>
        <input class="su-input" id="suDomain" type="text" autocomplete="off"
          placeholder="如 node.example.com" />
      </details>
      <div id="suSettingsErr"></div>
      <button type="button" class="su-btn block" id="suDeployBtn">一键部署</button>
      <p class="su-hint">部署在你的 Cloudflare 免费额度内，通常需要 1–3 分钟。</p>`
    )
    const pw = root.querySelector<HTMLInputElement>('#suPanelPw')!
    root.querySelector('#suCopyPw')?.addEventListener('click', async (e) => {
      const ok = await copyText(pw.value)
      ;(e.target as HTMLButtonElement).textContent = ok ? '已复制 ✓' : '复制失败，请手动复制'
    })
    root.querySelector('#suRegenPw')?.addEventListener('click', () => {
      deployPassword = generatePassword()
      pw.value = deployPassword
    })
    root.querySelector('#suDeployBtn')?.addEventListener('click', () => {
      deployPassword = pw.value.trim()
      const domain =
        root.querySelector<HTMLInputElement>('#suDomain')?.value.trim().toLowerCase() ?? ''
      const errBox = root.querySelector<HTMLElement>('#suSettingsErr')!
      if (deployPassword.length < 8) {
        errBox.innerHTML = '<div class="su-err">面板密码至少 8 位。</div>'
        return
      }
      if (domain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
        errBox.innerHTML = '<div class="su-err">域名格式不对，请检查（或清空域名直接部署）。</div>'
        return
      }
      void runSimpleDeploy('fresh', domain)
    })
  }

  /* ---------------- 向导第 4 步：部署 ---------------- */

  const DEPLOY_STAGES = ['准备部署', '在你的账户创建云端项目', '上传节点程序', '生成订阅链接']

  function showDeploying(): (stage: number) => void {
    wizardShell(
      4,
      `
      <div class="su-h">正在部署…</div>
      <p class="su-p">通常需要 1–3 分钟，请不要关闭 App。</p>
      <ul class="su-checklist">
        ${DEPLOY_STAGES.map((s, i) => `<li data-stage="${i}">○ ${s}</li>`).join('')}
      </ul>`
    )
    return (stage: number) => {
      root.querySelectorAll<HTMLElement>('.su-checklist li').forEach((li, i) => {
        li.className = i < stage ? 'done' : i === stage ? 'doing' : ''
        li.textContent = `${i < stage ? '✓' : i === stage ? '◐' : '○'} ${DEPLOY_STAGES[i]}`
      })
    }
  }

  function showDeployFailed(message: string): void {
    wizardShell(
      4,
      `
      <div class="su-h">部署没成功</div>
      <div class="su-err">${esc(message)}</div>
      <p class="su-p">常见原因：令牌权限不足、域名不在当前账号下、网络中断。
      重试通常就能解决；还不行就到高级模式看日志详情。</p>
      <div class="su-row">
        <button type="button" class="su-btn ghost" id="suFailAdvanced">查看详情（高级模式）</button>
        <button type="button" class="su-btn" id="suFailRetry">重试部署</button>
      </div>`
    )
    root.querySelector('#suFailAdvanced')?.addEventListener('click', () => enterAdvanced('logs'))
    root.querySelector('#suFailRetry')?.addEventListener('click', () => showSettingsStep())
  }

  /**
   * 部署已成功、但订阅信息暂时读不到（2026-12-17 真机复现）。
   *
   * 部署清单写在云端 KV 里，KV 是最终一致的：部署接口报成功后，
   * 清单可能还要过一会儿才能被读到。旧版只轮询约 12 秒就判
   * 「部署没成功」并让用户重试部署——既吓人又可能重复部署。
   * 这里明确区分：部署已成功，只是还没读到；主按钮只重新读取。
   */
  function showDeployReadFailed(retryRead: () => void): void {
    wizardShell(
      4,
      `
      <div class="su-h">部署已成功</div>
      <div class="su-ok">你的节点已经部署好了，不用重新部署。</div>
      <p class="su-p">只是订阅信息还在云端同步，暂时没读到。
      稍等一会儿点下面按钮重新读取即可；还不行就到高级模式查看。</p>
      <div class="su-row">
        <button type="button" class="su-btn ghost" id="suReadAdvanced">进入高级模式</button>
        <button type="button" class="su-btn" id="suReadRetry">再试一次读取</button>
      </div>`
    )
    root.querySelector('#suReadAdvanced')?.addEventListener('click', () => enterAdvanced())
    root.querySelector('#suReadRetry')?.addEventListener('click', retryRead)
  }

  function showPreparingSubscription(): (elapsedSec: number) => void {
    wizardShell(
      4,
      `
      <div class="su-h">部署完成，正在准备你的订阅…</div>
      <p class="su-p"><span class="su-spin"></span><span id="suPrepStatus">正在读取订阅信息…</span></p>
      <p class="su-hint">部署清单在云端同步通常需要几秒到一两分钟，请不要关闭 App，
      也不要重复部署。</p>
      <ul class="su-checklist">
        ${DEPLOY_STAGES.map((s, i) =>
          i < DEPLOY_STAGES.length - 1
            ? `<li class="done">✓ ${s}</li>`
            : `<li class="doing">◐ ${s}</li>`
        ).join('')}
      </ul>`
    )
    return (elapsedSec: number) => {
      const el = root.querySelector('#suPrepStatus')
      if (el) {
        el.textContent =
          elapsedSec > 0
            ? `正在读取订阅信息…已等待 ${elapsedSec} 秒，云端同步中。`
            : '正在读取订阅信息…'
      }
    }
  }

  /** 部署前记下已有实例 KV id，部署后据此认出「本次新建的那个」 */
  async function snapshotInstanceKvIds(): Promise<Set<string> | null> {
    if (!accountId) return null
    try {
      const { options } = await api.listKvOptions(accountId)
      return new Set(options.filter((o) => o.ownership === 'instance').map((o) => o.id))
    } catch {
      return null
    }
  }

  /**
   * 认出本次部署对应的 KV。
   *
   * 优先用 runDeploy 同步返回的 kvNamespaceId（fresh 时后端同步建 KV
   * 并回给界面，异步 started 响应里也带）。拿不到时才退而求其次：
   * update 用凭据里保存的；fresh 用「部署前不存在、现在出现的实例」，
   * 多个旧实例时绝不猜（与高级模式 autoPickKvByInstances 同一纪律）。
   */
  async function resolveDeployKvId(
    mode: 'fresh' | 'update',
    knownKvId: string,
    beforeIds: Set<string> | null
  ): Promise<string> {
    if (knownKvId) return knownKvId
    try {
      const cred = await api.credentialsState()
      const saved = (cred.kvNamespaceId || '').trim()
      if (mode === 'update' && saved) return saved
      if (mode === 'fresh' && saved && beforeIds && !beforeIds.has(saved)) return saved
    } catch {
      /* 继续用 KV 列表认 */
    }
    if (!accountId) return ''
    try {
      const { options } = await api.listKvOptions(accountId)
      const instances = options.filter((o) => o.ownership === 'instance')
      const fresh = beforeIds ? instances.filter((o) => !beforeIds.has(o.id)) : instances
      if (fresh.length === 1) return fresh[0]!.id
      if (beforeIds && fresh.length > 1) {
        // 本次只会新建一个；多个新面孔时取清单时间最新的那个
        return [...fresh].sort((a, b) => (b.at || '').localeCompare(a.at || ''))[0]!.id
      }
    } catch {
      /* 认不出就返回空，靠 profile 保存的 KV 读取 */
    }
    return ''
  }

  /**
   * 部署成功后等订阅信息可读：分阶段轮询约 2 分钟。
   * 期间界面停在「正在准备你的订阅」，不判失败。
   */
  async function waitForHomeAfterDeploy(
    mode: 'fresh' | 'update',
    knownKvId: string,
    beforeIds: Set<string> | null
  ): Promise<boolean> {
    const setElapsed = showPreparingSubscription()
    const started = Date.now()
    const tick = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000
    )
    let kvId = knownKvId
    let savedKv = false
    try {
      // 累计约 130 秒：先密后疏，覆盖 KV 清单传播的长尾
      for (const delaySec of [0, 2, 3, 5, 5, 10, 10, 15, 15, 20, 20, 25]) {
        if (delaySec > 0) await new Promise((r) => setTimeout(r, delaySec * 1000))
        if (!kvId) kvId = await resolveDeployKvId(mode, kvId, beforeIds)
        if (kvId && mode === 'fresh' && !savedKv) {
          savedKv = true
          try {
            await api.saveCredentials({ kvNamespaceId: kvId })
          } catch {
            /* 保存失败不阻断：本次读取直接带 kvId */
          }
        }
        if (await loadHome(kvId || undefined)) return true
      }
      return false
    } finally {
      window.clearInterval(tick)
    }
  }

  async function runSimpleDeploy(mode: 'fresh' | 'update', domain = ''): Promise<void> {
    // fresh 部署前记下已有实例，部署后认出新建的那个 KV（见 resolveDeployKvId）
    const beforeIds = mode === 'fresh' ? await snapshotInstanceKvIds() : null
    const setStage = showDeploying()
    setStage(0)
    const timer = window.setInterval(() => {
      // 进度是估算展示：真实成败以部署状态事件为准
      const doing = root.querySelectorAll('.su-checklist li.done').length
      if (doing < DEPLOY_STAGES.length - 1) setStage(doing + 1)
    }, 25000)

    const result = await new Promise<{ ok: boolean; error?: string; kvId: string }>((resolve) => {
      let settled = false
      // fresh 时后端同步建 KV 并在 runDeploy 响应里回 kvNamespaceId
      // （异步 started 响应也带）；状态事件不带，必须在这里接住，
      // 否则部署后只能靠 profile 里保存的 KV 猜本次实例。
      let deployKvId = ''
      const finish = (r: { ok: boolean; error?: string }) => {
        if (settled) return
        settled = true
        off()
        resolve({ ...r, kvId: deployKvId })
      }
      const off = api.onDeployStatus((status) => {
        if (status.purpose === 'panel-password') return
        if (status.ok === true) finish({ ok: true })
        else if (status.ok === false) finish({ ok: false, error: status.error })
      })
      window.setTimeout(() => finish({ ok: false, error: '部署超时，请到高级模式查看日志确认结果。' }), 10 * 60 * 1000)
      api
        .runDeploy({
          mode,
          force: false,
          forceKv: false,
          newCredentials: false,
          controlProject: '',
          dataProject: '',
          panelPath: '',
          wsPath: '',
          dataPlaneMode: 'pages',
          dataHost: domain,
          panelPassword: mode === 'fresh' ? deployPassword : '',
          kernelVersion: '',
        })
        .then((r) => {
          if (r.kvNamespaceId) deployKvId = r.kvNamespaceId
          if (r.started) return // 等状态事件
          if (r.ok === false || r.error) finish({ ok: false, error: r.error })
          else finish({ ok: true })
        })
        .catch((err: unknown) =>
          finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
        )
    })
    window.clearInterval(timer)

    if (!result.ok) {
      showDeployFailed(result.error || '部署失败（无详细原因）。')
      return
    }
    // 部署已成功：等订阅信息可读（云端 KV 清单传播可能超过一分钟）。
    // 读不到也不判部署失败，更不引导重复部署，只重新读取。
    const readUntilHome = async (): Promise<void> => {
      if (await waitForHomeAfterDeploy(mode, result.kvId, beforeIds)) {
        showHome(
          mode === 'fresh'
            ? '部署成功！用手机客户端扫下面的二维码就能用了。面板密码请保存好。'
            : '重新部署完成。'
        )
      } else {
        showDeployReadFailed(() => void readUntilHome())
      }
    }
    await readUntilHome()
  }

  async function redeploy(): Promise<void> {
    if (!home) {
      enterAdvanced('deploy')
      return
    }
    await runSimpleDeploy('update')
  }

  /* ---------------- 简单主页 ---------------- */

  async function loadHome(kvNamespaceId?: string): Promise<boolean> {
    try {
      const r = await api.getDeployCredentials(kvNamespaceId)
      if (!r.ok) return false
      const panelUrl = (r.panelCustomUrl || r.panelUrl || '').trim()
      if (!panelUrl) return false
      let subscriptionUrl = ''
      if (r.uuid) {
        try {
          // 默认 legacy 订阅约定：<控制面源>/sub/<UUID>（见 worker-core routes/control.ts；
          // 若用户在面板改成签名模式，此链接会失效，界面已给出面板兜底提示）
          subscriptionUrl = `${new URL(panelUrl).origin}/sub/${r.uuid}`
        } catch {
          subscriptionUrl = ''
        }
      }
      home = { panelUrl, panelPassword: r.panelPassword ?? '', subscriptionUrl }
      return true
    } catch {
      return false
    }
  }

  async function refreshHome(): Promise<void> {
    if (await loadHome()) showHome()
  }

  function showHome(banner = ''): void {
    if (!home) return
    let qr = ''
    if (home.subscriptionUrl) {
      try {
        qr = qrSvg(home.subscriptionUrl, 200)
      } catch {
        qr = ''
      }
    }
    root.innerHTML = `
      <div class="su-wrap">${headerHtml()}
        ${banner ? `<div class="su-ok" style="margin-top:16px">${esc(banner)}</div>` : ''}
        <div class="su-home">
          <div class="su-card">
            <h2>我的订阅</h2>
            <p class="su-p">点「复制订阅链接」粘进代理客户端即可导入；二维码可供另一台设备扫码。</p>
            ${qr ? `<div class="su-qr">${qr}</div>` : ''}
            ${
              home.subscriptionUrl
                ? `<div class="su-sub-link">${esc(home.subscriptionUrl)}</div>`
                : '<p class="su-p">订阅链接请在面板里复制。</p>'
            }
            <div class="su-row">
              <button type="button" class="su-btn" id="suCopySub" ${home.subscriptionUrl ? '' : 'disabled'}>复制订阅链接</button>
              <button type="button" class="su-btn ghost" id="suOpenPanel">浏览器打开面板</button>
            </div>
            <div class="su-row" style="margin-top:10px">
              <button type="button" class="su-btn ghost" id="suCopyPanelPw" ${home.panelPassword ? '' : 'disabled'}>复制面板密码</button>
            </div>
            <p class="su-hint">面板会在浏览器里打开，登录时粘贴上面复制的密码。
            若扫码后提示链接无效（可能在面板开启了签名订阅），请打开面板复制最新链接。</p>
          </div>
          <div class="su-card">
            <h2>优选加速</h2>
            <p class="su-p">从你当前的网络出发，测一遍 Cloudflare 入口，
            自动换上最快的。不优选也能用默认节点。</p>
            <div class="su-err" id="suScanHostWarn" hidden></div>
            <div class="su-status" id="suScanStatus">建议在换了网络环境（回家 / 到公司）后跑一次。</div>
            <div class="su-progress" id="suScanProgress" hidden><i id="suScanBar"></i></div>
            <div class="su-row su-scan-actions">
              <button type="button" class="su-btn" id="suScanBtn">开始优选</button>
              <button type="button" class="su-btn ghost" id="suScanStop" hidden>停止优选</button>
            </div>
            <button type="button" class="su-link" id="suScanLogs" hidden>去高级模式看日志 →</button>
            <p class="su-hint">优选时请先关掉代理软件，保持 App 打开、别切换网络，测的才是你本地到入口的真实质量。</p>
          </div>
        </div>
      </div>`
    bindHeader()
    root.querySelector('#suCopySub')?.addEventListener('click', async (e) => {
      const ok = await copyText(home!.subscriptionUrl)
      ;(e.target as HTMLButtonElement).textContent = ok ? '已复制 ✓' : '复制失败，请手动复制'
    })
    root.querySelector('#suOpenPanel')?.addEventListener('click', (e) => {
      void api.openExternal(home!.panelUrl)
      ;(e.target as HTMLButtonElement).textContent = '已在浏览器打开 ✓'
    })
    root.querySelector('#suCopyPanelPw')?.addEventListener('click', async (e) => {
      const ok = await copyText(home!.panelPassword)
      ;(e.target as HTMLButtonElement).textContent = ok ? '已复制 ✓' : '复制失败'
    })
    root.querySelector('#suScanBtn')?.addEventListener('click', () => void runQuickScan())
    root.querySelector('#suScanStop')?.addEventListener('click', () => void stopQuickScan())
    root.querySelector('#suScanLogs')?.addEventListener('click', () => enterAdvanced('logs'))
    renderScanUi()
    void syncScanStatusOnce()
    void checkScanHost()
  }

  /** 前置检测数据面域名：pages.dev 生成域名时给出明确警告（不阻断，二次确认）。 */
  async function checkScanHost(): Promise<void> {
    if (scanHostChecked || typeof api.detectScanHost !== 'function') return
    scanHostChecked = true
    try {
      const r = await api.detectScanHost()
      if (r?.host && (isPagesDevHost(r.host) || r.source === 'pages')) {
        scanHostWarning =
          '当前数据面是 pages.dev 生成域名（没有绑定自定义域名）：优选探针在部分网络会被阻断，可能长时间无结果。' +
          '建议绑定自定义域名后再优选；不优选也能用默认节点。'
        renderScanUi()
      }
    } catch {
      scanHostChecked = false
    }
  }

  function scanElapsedText(): string {
    if (!scanState.startedAt) return ''
    const sec = Math.max(0, Math.floor((Date.now() - scanState.startedAt) / 1000))
    return sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
  }

  function renderScanUi(): void {
    const btn = root.querySelector<HTMLButtonElement>('#suScanBtn')
    const stopBtn = root.querySelector<HTMLButtonElement>('#suScanStop')
    const status = root.querySelector<HTMLElement>('#suScanStatus')
    const wrap = root.querySelector<HTMLElement>('#suScanProgress')
    const bar = root.querySelector<HTMLElement>('#suScanBar')
    const logsBtn = root.querySelector<HTMLButtonElement>('#suScanLogs')
    const hostWarn = root.querySelector<HTMLElement>('#suScanHostWarn')
    if (!btn || !status) return
    if (hostWarn) {
      hostWarn.hidden = !scanHostWarning
      hostWarn.textContent = scanHostWarning
    }
    const running = scanState.phase === 'running' || scanState.phase === 'stopping'
    const stale = running && isScanProgressStale(scanState.lastProgressAt, Date.now())
    const stopSlow =
      scanState.phase === 'stopping' &&
      scanState.stopRequestedAt > 0 &&
      Date.now() - scanState.stopRequestedAt >= 60_000
    if (running) {
      const head =
        scanState.phase === 'stopping'
          ? '正在停止优选…'
          : scanState.adopted
            ? '已有优选正在进行，正在等它结束…'
            : '正在优选…'
      const parts = [
        `${head}已用 ${scanElapsedText()}。`,
        scanState.detail ? `${scanState.detail}（${scanState.pct}%）。` : '',
        scanState.message,
        stale
          ? '已有一段时间没有新进度：真实隧道校验和回填面板这两段日志较少，pages.dev 直连慢时可能要等几分钟；默认节点仍可正常使用。'
          : '',
        stopSlow ? '停止请求发出已久但后端仍在运行，可去高级模式看日志确认卡在哪一步。' : '',
      ].filter(Boolean)
      status.innerHTML = `<span class="su-spin"></span>${esc(parts.join(''))}`
    } else if (scanState.message) {
      status.textContent = scanState.message
    }
    if (wrap && bar) {
      wrap.hidden = !running && scanState.phase !== 'done'
      bar.style.width = `${Math.max(0, Math.min(100, scanState.pct))}%`
    }
    btn.disabled = running
    btn.textContent = running
      ? '优选进行中…'
      : scanConfirmArmed
        ? '仍要试一次'
        : scanState.phase === 'idle'
          ? '开始优选'
          : '再优选一次'
    if (stopBtn) {
      stopBtn.hidden = !running
      stopBtn.disabled = scanState.phase === 'stopping'
      stopBtn.textContent = scanState.phase === 'stopping' ? '正在停止…' : '停止优选'
    }
    if (logsBtn) logsBtn.hidden = !(stale || stopSlow)
  }

  function ensureScanLogSubscription(): void {
    if (scanLogSubscribed || typeof api.onLog !== 'function') return
    scanLogSubscribed = true
    api.onLog((entry) => {
      if (scanState.phase !== 'running' && scanState.phase !== 'stopping') return
      const progress = parseSimpleScanLog(entry.message)
      if (!progress) return
      if (progress.pct > scanState.pct || progress.detail !== scanState.detail) {
        scanState.pct = Math.max(scanState.pct, progress.pct)
        scanState.stage = progress.stage
        scanState.detail = progress.detail
        scanState.lastProgressAt = Date.now()
        renderScanUi()
      }
    })
  }

  function finishScan(phase: ScanPhase, message: string, pct?: number): void {
    scanState.phase = phase
    scanState.message = message
    if (pct !== undefined) scanState.pct = pct
    scanState.adopted = false
    scanState.stopRequested = false
    scanNotRunningPolls = 0
    if (scanPollTimer !== undefined) {
      window.clearInterval(scanPollTimer)
      scanPollTimer = undefined
    }
    renderScanUi()
  }

  function finishAdoptedScan(): void {
    if (scanState.stopRequested) {
      finishScan('stopped', '已停止本次优选，结果未保存。默认节点仍可正常使用。')
    } else if (scanState.pct >= 100) {
      finishScan('done', '优选完成，已换上最快入口，订阅自动生效。', 100)
    } else {
      finishScan(
        'done',
        '优选已结束。这轮是之前启动的，结果以面板和高级模式日志为准；默认节点仍可正常使用。'
      )
    }
  }

  function ensureScanPolling(): void {
    if (scanPollTimer !== undefined) return
    scanPollTimer = window.setInterval(() => void pollScanStatus(), 1000)
  }

  async function pollScanStatus(): Promise<void> {
    if (scanState.phase !== 'running' && scanState.phase !== 'stopping') return
    renderScanUi()
    if (typeof api.scanStatus !== 'function') return
    let running: boolean
    try {
      const st = await api.scanStatus()
      running = Boolean(st?.running)
    } catch {
      return
    }
    if (running) {
      scanNotRunningPolls = 0
      return
    }
    scanNotRunningPolls += 1
    // 自己发起的请求还没返回时，后端先结束是正常的，等请求结果定性；
    // 但请求若长时间不返回而后端已结束，不能无限装进行中。
    if (scanOwnPending && scanNotRunningPolls < 5) return
    if (scanNotRunningPolls >= 2) {
      scanRunId += 1 // 迟到的 quickScan 结果作废
      scanOwnPending = false
      finishAdoptedScan()
    }
  }

  /** 主页渲染后与后端校对：已有扫描（托盘/定时/上次点击）在跑就接管显示。 */
  async function syncScanStatusOnce(): Promise<void> {
    if (scanState.phase === 'running' || scanState.phase === 'stopping') {
      ensureScanLogSubscription()
      ensureScanPolling()
      renderScanUi()
      return
    }
    if (typeof api.scanStatus !== 'function') return
    try {
      const st = await api.scanStatus()
      if (!st?.running) return
      scanState.phase = 'running'
      scanState.adopted = true
      scanState.stopRequested = false
      scanState.startedAt = Date.now()
      scanState.lastProgressAt = Date.now()
      scanState.pct = Math.max(scanState.pct, 3)
      scanState.detail = '已有优选正在进行'
      scanState.message = ''
      ensureScanLogSubscription()
      ensureScanPolling()
      renderScanUi()
    } catch {
      /* 状态接口不可用时不阻断主页 */
    }
  }

  async function stopQuickScan(): Promise<void> {
    if (scanState.phase !== 'running') return
    scanState.phase = 'stopping'
    scanState.stopRequested = true
    scanState.stopRequestedAt = Date.now()
    scanState.message = '已发出停止请求，正在等后端收尾。'
    renderScanUi()
    try {
      await api.cancelScan()
    } catch (err) {
      scanState.phase = 'running'
      scanState.stopRequested = false
      scanState.message = `停止请求失败：${err instanceof Error ? err.message : String(err)}。`
      renderScanUi()
    }
  }

  async function runQuickScan(): Promise<void> {
    if (scanState.phase === 'running' || scanState.phase === 'stopping') return
    await checkScanHost()
    if (scanHostWarning && !scanConfirmArmed) {
      scanConfirmArmed = true
      scanState.message = '已提示 pages.dev 域名风险。确定要试的话，再点一次「仍要试一次」。'
      renderScanUi()
      return
    }
    scanConfirmArmed = false
    // 先校对后端：已有扫描就接管等待，绝不再发一次撞互斥。
    if (typeof api.scanStatus === 'function') {
      try {
        const st = await api.scanStatus()
        if (st?.running) {
          await syncScanStatusOnce()
          return
        }
      } catch {
        /* 校对失败继续走正常发起，错误会由 quickScan 本身暴露 */
      }
    }
    const runId = ++scanRunId
    scanState.phase = 'running'
    scanState.adopted = false
    scanState.stopRequested = false
    scanState.pct = 2
    scanState.stage = '准备'
    scanState.detail = '正在准备候选入口'
    scanState.message = ''
    scanState.startedAt = Date.now()
    scanState.lastProgressAt = Date.now()
    scanNotRunningPolls = 0
    ensureScanLogSubscription()
    ensureScanPolling()
    renderScanUi()

    scanOwnPending = true
    let result: QuickScanResult
    try {
      result = await api.quickScan()
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (runId !== scanRunId) return
    scanOwnPending = false

    const error = result.error || ''
    if (!result.ok && isAlreadyRunningScanError(error)) {
      // 请求与后端状态竞态：这不是失败，接管等待那一轮结束。
      scanState.phase = 'running'
      scanState.adopted = true
      scanState.message = '这轮优选已在后台运行，等它结束即可，不用重复点。'
      ensureScanPolling()
      renderScanUi()
      return
    }
    if (scanState.stopRequested) {
      finishScan('stopped', '已停止本次优选，结果未保存。默认节点仍可正常使用。')
      return
    }
    if (result.ok) {
      finishScan(
        'done',
        result.message || `优选完成，已换上 ${result.count ?? ''} 个最快入口，订阅自动生效。`,
        100
      )
      return
    }
    // 请求先返回/报错但后端还在跑（连接中断等）：不误报结束，继续轮询。
    if (typeof api.scanStatus === 'function') {
      try {
        const st = await api.scanStatus()
        if (st?.running) {
          scanState.phase = 'running'
          scanState.adopted = true
          scanState.message = '请求连接已返回，但后台优选仍在运行，正在等它结束。'
          ensureScanPolling()
          renderScanUi()
          return
        }
      } catch {
        /* 校对失败按原错误收尾 */
      }
    }
    finishScan('failed', simpleScanFailureMessage(result))
  }

  /* ---------------- 启动判定 ---------------- */

  async function boot(): Promise<void> {
    root.innerHTML = `<div class="su-wrap"><div class="su-loading"><span class="su-spin"></span>正在准备…</div></div>`
    try {
      const cred = await api.credentialsState()
      if (!cred.hasToken) {
        showWelcome()
        return
      }
      if (await loadHome()) {
        showHome()
        return
      }
      const deployed = await api.checkDeployed()
      if (deployed.hasDeploy && (await loadHome())) {
        showHome()
        return
      }
      // 有令牌但没部署完：从设置步继续
      accountId = cred.accountId || ''
      showSettingsStep()
    } catch {
      // 判定失败不困住老用户：进高级模式，留返回按钮
      enterAdvanced()
    }
  }

  void boot()
}
