import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import * as os from 'node:os'
import { createDefaultConfig } from './config'
import { discoverCatalog } from './catalog'
import { deduplicateFindings, extractStructuredFindings } from './findings'
import { launchCapabilities } from './review-runner'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import { assert, test } from 'orca/testing'

const panelHtmlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'index.html')
const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
const manifestVersion = String((JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: string }).version || '').trim()

function readPanelHtml(): string {
  return fs.readFileSync(panelHtmlPath, 'utf8')
}

test('panel/index.html is self-contained, CSP-safe, and has valid inline JavaScript', () => {
  const html = readPanelHtml()

  // Must not reference external network origins or node: builtins
  assert.equal(/https?:\/\//i.test(html), false, 'panel HTML must not load external URLs')
  assert.equal(/['"]node:/.test(html), false, 'panel HTML must not reference node: builtins')
  assert.equal(/<script[^>]+src=/i.test(html), false, 'panel script must be inline for strict srcdoc CSP')
  assert.equal(/<link[^>]+stylesheet/i.test(html), false, 'panel styles must be inline for strict srcdoc CSP')

  // Extract inline script and compile it with node:vm to verify zero syntax errors
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch && scriptMatch[1].trim().length > 0, 'expected non-empty inline <script>')
  new vm.Script(scriptMatch[1], { filename: 'panel/index.html' })
})

test('panel/index.html enforces design-engineering craft, motion, and accessibility invariants', () => {
  const html = readPanelHtml()
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/)
  assert.ok(styleMatch, 'expected inline <style>')
  const css = styleMatch[1]

  // Emil Design Eng / Animate hard rules
  assert.equal(/transition\s*:\s*all\b/i.test(css), false, 'never use transition: all')
  assert.equal(/\bease-in\b(?!-out)/i.test(css), false, 'never use ease-in on UI interactions')
  assert.equal(/scale\(\s*0(?:\.0+)?\s*\)/i.test(css), false, 'never animate from scale(0)')
  assert.ok(css.includes('cubic-bezier(0.23, 1, 0.32, 1)'), 'must use custom strong ease-out curve')
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'must handle prefers-reduced-motion')
  assert.ok(css.includes('prefers-reduced-transparency: reduce'), 'must handle prefers-reduced-transparency')
  assert.ok(css.includes('@media (hover: hover) and (pointer: fine)'), 'hover styles must be pointer-gated')
  assert.ok(css.includes('--orca-background'), 'must bind to native Orca theme tokens')
  assert.ok(css.includes('--status-warn:'), 'must define --status-warn token for scope warning states')
  assert.ok(css.includes('html.light'), 'must tune both dark and light Orca themes')
  assert.ok(css.includes('tabular-nums'), 'must use tabular-nums for counts and specs')

  // L14: Keep 1-second .run-elapsed timers outside aria-live regions; announce only verdict badge changes.
  assert.equal(/<main\s+id="app"[^>]*aria-live=/i.test(html), false, '#app root must not set aria-live (contains 1s timers)')
  assert.equal(/class="run-progress[^"]*"\s+aria-live=/i.test(html), false, '.run-progress wrapper must not set aria-live')
  assert.ok(html.includes('run-verdict-badge ') && html.includes('role="status" aria-live="polite"'), '.run-verdict-badge must announce status changes politely')
  assert.ok(html.includes('class="run-elapsed" aria-live="off"') && html.includes('class="run-total-metric run-elapsed" aria-live="off"'), '.run-elapsed timers must explicitly disable aria-live')
})

test('panel/index.html exposes all 4 primary agents, 4 secondary agents, standalone speed, and visibility bridge', () => {
  const html = readPanelHtml()

  // Primary visible agents: Codex, Devin, Antigravity, Cursor
  assert.ok(html.includes("id: 'codex'"))
  assert.ok(html.includes("id: 'devin'"))
  assert.ok(html.includes("id: 'antigravity'"))
  assert.ok(html.includes("id: 'cursor'"))

  // Secondary agents inside disclosure: Claude, Pi, MiMo Code, OpenCode
  assert.ok(html.includes("id: 'claude'"))
  assert.ok(html.includes("id: 'pi'"))
  assert.ok(html.includes("id: 'mimo-code'"))
  assert.ok(html.includes("id: 'opencode'"))

  // Standalone speed, drag-and-drop layout reorder/cross-group, & visibility bridge
  assert.ok(html.includes('data-action="set-speed"'))
  assert.ok(html.includes('data-drag-handle="true"'))
  assert.ok(html.includes('data-drop-zone="primary"'))
  assert.ok(html.includes('data-drop-zone="secondary"'))
  assert.ok(html.includes('cr.setAgentLayout'))
  assert.ok(html.includes('cr.setReviewPolicy'))
  assert.ok(html.includes('cr.setReviewers'))
  assert.ok(html.includes('cr.toggleReviewer'))
  assert.ok(html.includes('cr.runReview'))
  assert.ok(html.includes('cr.stopReview'))
  assert.ok(html.includes('cr.focusRunSession'))
  assert.ok(html.includes("checkStatus: 'Check Status'"))
  assert.ok(html.includes("checkStatus: '查看进度'"))
  assert.ok(html.includes("Close sub-review tabs when done (keeps coordinator & summaries). Permanently deletes matching Devin CLI sessions and archives matching Codex sessions by locally reading Devin\\'s sessions.db (chat text) and ~/.codex/sessions."))
  assert.ok(html.includes('审完关闭子评审标签（保留主控对话与纪要）；将永久删除匹配的 Devin CLI 会话并归档匹配的 Codex 会话，为此会在本机读取 Devin 的 sessions.db（对话文本）与 ~/.codex/sessions'))
  for (const i18nKey of ['pluginVersionTitle', 'toastFocusedSession', 'toastStatusChat', 'toastStatusProgress', 'toastStatusProgressAgent', 'activeChatTitleLabel', 'scopeNoWorkspace', 'scopeRemoteUnsupported', 'scopeBlockedPath', 'scopeReadFailed', 'wsSourceWorkspace', 'wsSourceInherited', 'wsSourceGlobal', 'wsSaveGlobal', 'wsResetGlobal', 'noEvidence', 'missingVerNotice', 'regressionVerifiedProgress', 'triageFix', 'triageReject', 'triageAcceptRisk', 'triageReasonPh', 'triageConfirm', 'triageCancel', 'triageStateUserRejected', 'triageStateAcceptedRisk', 'triageStateVerified', 'triageStateUnverified', 'retryBaselineChangedTip', 'carriedTag', 'carriedTagTip', 'speedTerminalHint', 'speedTerminalTip', 'continueFixPrimaryBtn', 'reReviewOnlyBtn', 'reReviewOnlyTip', 'continueNextRoundPrimaryBtn', 'newReviewTip', 'botWsBadge', 'scopePrefix', 'v3StepEdit', 'v3StepAutoFix', 'v3FixOff', 'v3FixOrigin', 'v3FixReviewers', 'v3OptLine1On', 'v3OptLine1Off', 'v3OptCleanupLine2', 'v3ClearSelection', 'v3NewReviewR1', 'v3ToastNewReviewReady', 'v3RetryCurrentBadge', 'v3SignOffApprove', 'v3ContinueNotePh', 'v3ContinueNoteTooLong', 'v3RunningLockedHint', 'v3FocusPrefix', 'resetReviewers', 'clearRunTip', 'stWaitingReReview', 'vFixingOrigin', 'undoBlockedFixingTip']) {
    const matches = html.match(new RegExp(`\\b${i18nKey}:`, 'g')) || []
    assert.equal(matches.length, 11, `${i18nKey} must be defined across all 11 locales`)
  }
  assert.ok(!html.includes('v3NextSetupRunning'), 'dead v3NextSetupRunning i18n key must be removed')
  assert.ok(!html.includes('renderRunningHeroCardHtml'), 'dead renderRunningHeroCardHtml takeover renderer must be removed')
  assert.ok(!html.includes('drainModeWriteQueue'), 'dead set-review-mode write queue must be removed')
  assert.ok(!html.includes('renderPresetSectionHtml'), 'dead renderPresetSectionHtml must be removed')
  assert.ok(!html.includes('renderCollapsedResultStripHtml'), 'dead renderCollapsedResultStripHtml must be removed')
  assert.ok(!html.includes('fixHistoryRowTitle'), 'dead fixHistoryRowTitle key must be removed')
  assert.ok(!html.includes('v3FocusPhArch'), 'dead v3FocusPhArch key must be removed')
  assert.ok(html.includes('data-action="save-workspace-global"'))
  assert.ok(html.includes('data-action="reset-workspace-profile"'))
  assert.ok(html.includes('data-action="set-fix-mode"'))
  assert.ok(html.includes('data-action="select-review-scope"'))
  assert.ok(html.includes('data-action="select-preset"'))
  assert.ok(html.includes('data-action="clear-selected-reviewers"'))
  assert.ok(html.includes('data-action="clear-run"'))
  assert.ok(!html.includes('data-action="collapse-results"'))
  assert.ok(html.includes('id="cr-options-drawer"'))
  assert.ok(html.includes('id="cr-continue-note-input"'))
  assert.ok(html.includes('data-ws-profile-source'))
  assert.ok(html.includes('id="cr-fix-plan-preview-slot"'))
  assert.ok(html.includes('data-fix-plan-executor'))
  assert.ok(html.includes('cr.setWorkspaceFocus'))
  assert.ok(html.includes('cr.saveWorkspaceAsGlobalDefault'))
  assert.ok(html.includes('cr.resetWorkspaceProfile'))
  assert.ok(html.includes('data-action="toggle-reviewer"'))
  assert.ok(html.includes('data-action="run-review"'))
  assert.ok(html.includes('data-action="stop-review"'))
  assert.ok(html.includes('data-action="poll-run"'))
  assert.ok(html.includes('data-action="open-report"'))
  assert.ok(html.includes('data-action="open-report-dir"'))
  assert.ok(html.includes('data-action="open-summary-doc"'))
  assert.ok(html.includes('data-action="open-agent-report"'))
  assert.ok(html.includes('data-action="open-fix-report"'))
  assert.ok(html.includes('data-action="close-report-viewer"'))
  assert.ok(html.includes('data-action="switch-report-tab"'))
  assert.ok(html.includes('cr.readReport'))
  assert.equal(html.includes('data-action="copy-report-dir"'), false, 'footer Copy button should open report directly instead of copying path')
  assert.equal(html.includes('data-action="copy-summary-doc"'), false, 'footer Summary button should open summary report directly instead of copying path')
  assert.equal(html.includes('data-action="copy-cr-cmd"'), false, 'manual Copy /cr button should be removed')
  assert.ok(html.includes('data-action="step-max-rounds"'))
  assert.ok(html.includes('data-action="auto-close-sessions"'))
  assert.ok(html.includes('data-action="open-finding-file"'))
  assert.ok(html.includes('data-action="toggle-findings-list"'))
  assert.ok(html.includes('data-action="revert-fix-patch"'))
  assert.ok(html.includes('cr.openFindingFile'))
  assert.ok(html.includes('cr.revertFixPatch'))
  assert.ok(html.includes('setPointerCapture'))
  assert.ok(html.includes('is-drop-target'))
  assert.ok(html.includes("cr.pingVisibility"))
  assert.ok(html.includes("cr.pongVisibility"))
  assert.ok(html.includes("cr.getState"))
  assert.ok(html.includes("cr.stateChanged"))
  assert.ok(html.includes('id="app-version"'))
  assert.ok(html.includes('pluginVersion'))
  assert.ok(html.includes('pluginVersionTitle'))
  assert.equal(html.includes('class="app-title"'), false, 'duplicate mini-app title chrome must be removed in favor of Orca sidebar header')
  assert.equal(html.includes('class="brand-mark"'), false, 'duplicate mini-app brand icon must be removed in favor of Orca sidebar header')
  assert.equal(html.includes('<footer class="footer">'), false, 'developer footer must be removed from sidebar chrome')
  assert.ok(html.includes("window.orca.on('theme'"), 'panel must listen to Orca theme events')
  for (const token of [
    '--orca-background',
    '--orca-card',
    '--orca-foreground',
    '--orca-secondary',
    '--orca-secondary-foreground',
    '--orca-muted',
    '--orca-muted-foreground',
    '--orca-accent',
    '--orca-accent-foreground',
    '--orca-destructive',
    '--orca-destructive-foreground',
    '--orca-border',
    '--orca-input',
    '--orca-ring',
    '--orca-radius',
    '--orca-font-sans',
    '--orca-font-mono'
  ]) {
    assert.ok(html.includes(token), `panel CSS must map official Orca token ${token}`)
  }
  const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifestJson.version, '2.3.1', 'manifest version must remain 2.3.1')
  assert.equal(manifestJson.engines?.orca, '>=1.4.291', 'engines.orca must satisfy >=1.4.291 for whenHidden: keep')
  assert.equal(manifestJson.contributes?.panels?.[0]?.whenHidden, 'keep', 'panel contribution must set whenHidden: keep')
  assert.equal((manifestJson.capabilities || []).length, 5, 'capabilities must stay at exact 5')
  assert.equal((manifestJson.contributes?.commands || []).length, 3, 'commands must stay at exact 3')
  assert.ok(manifestVersion.length > 0, 'orca-plugin.json must define version')
  assert.equal(html.includes(manifestVersion), false, 'panel HTML must not hardcode plugin version')

  // Official brand logos loaded locally (zero external URLs, zero inline Base64 blobs)
  assert.ok(html.includes('fill="#D97757"'), 'Claude official starburst SVG must be embedded')
  assert.ok(html.includes('M9.205 8.658v-2.26'), 'Codex/OpenAI official swirl SVG must be embedded')
  assert.ok(html.includes('M165.29 165.29 H517.36'), 'Pi official logo SVG must be embedded')
  assert.ok(html.includes('M384 416H128V96H384V416Z'), 'OpenCode official logo SVG must be embedded')
  assert.equal(/data:image\/[^;]+;base64,/i.test(html), false, 'panel HTML should not embed Base64 image blobs')
  for (const agent of ['devin', 'antigravity', 'cursor', 'mimo-code']) {
    const logoRel = `./logos/${agent}.png`
    assert.ok(html.includes(`src="${logoRel}"`), `panel HTML must reference ${logoRel}`)
    const logoPath = path.resolve(process.cwd(), 'panel', 'logos', `${agent}.png`)
    const bytes = fs.readFileSync(logoPath)
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${logoPath} must be a valid PNG`)
  }

  // All 11 locales include full-repo scope keys, tooltips, and drop outdated copy
  const i18nEval = new vm.Script(
    '(' +
      html.match(/var I18N = (\{[\s\S]*?\n        \})\n\n        function T/)?.[1] +
      ')'
  ).runInNewContext({}) as Record<string, Record<string, string>>
  const allLocales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  const requiredScopeKeys = [
    'scopeAuto',
    'scopeUncommitted',
    'scopeBranch',
    'scopeLastCommit',
    'scopeFullRepo',
    'scopeConversation',
    'scopePrefix',
    'scopePreviewFullRepo',
    'scopeNoWorkspace', 'scopeRemoteUnsupported', 'scopeBlockedPath', 'scopeReadFailed',
    'maxRounds', 'autoPass', 'autoPassOn', 'autoPassOff',
    'autoClose', 'autoCloseOn', 'autoCloseOff', 'toastAutoCloseOn', 'toastAutoCloseOff',
    'wsSourceWorkspace', 'wsSourceInherited', 'wsSourceGlobal',
    'wsSaveGlobal', 'wsSaveGlobalTip', 'wsResetGlobal', 'wsResetGlobalTip',
    'toastWsSavedGlobal', 'toastWsResetGlobal',
    'v3FixOff', 'v3FixOrigin', 'v3FixReviewers',
    'vFixingOrigin', 'stWaitingReReview', 'undoBlockedFixingTip',
    'addSlotTitle', 'addSlotAria', 'removeSlotTitle', 'removeSlotAria',
    'slotLimitAgentTip', 'slotLimitTotalTip', 'toastSlotAdded', 'toastSlotRemoved',
    'devinExtraHint', 'orcaCache', 'devinCli', 'covIncompleteTip'
  ]
  const enKeys = Object.keys(i18nEval.en).sort()
  assert.ok(enKeys.length >= 250, `expected full en locale dictionary, got ${enKeys.length} keys`)
  const i18nRawBlock = html.match(/var I18N = (\{[\s\S]*?\n        \})\n\n        function T/)?.[1] || ''
  const htmlWithoutI18n = html.replace(i18nRawBlock, '')
  const literalTKeys = [...htmlWithoutI18n.matchAll(/\bT\(\s*['"]([a-zA-Z0-9_]+)['"]/g)].map(m => m[1])
  const missingTKeys = [...new Set(literalTKeys.filter(k => !Object.prototype.hasOwnProperty.call(i18nEval.en, k)))]
  assert.deepEqual(missingTKeys, [], `every literal T(...) call must exist in I18N.en: ${missingTKeys.join(', ')}`)
  for (const key of enKeys) {
    assert.equal(/[\u4e00-\u9fff]/.test(i18nEval.en[key]), false, `en.${key} must not leak CJK characters`)
  }
  for (const loc of allLocales) {
    const dict = i18nEval[loc]
    assert.ok(dict, `missing locale ${loc}`)
    assert.deepEqual(Object.keys(dict).sort(), enKeys, `${loc} must match en key set exactly (0 missing / 0 extra)`)
    for (const key of enKeys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].trim().length > 0, `${loc}.${key} must be non-empty`)
    }
    for (const key of requiredScopeKeys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].trim().length > 0, `${loc}.${key} must be non-empty`)
    }
    assert.equal(/[:：]/.test(dict.scopePrefix), false, `${loc}.scopePrefix should be a clean label without trailing colon`)
    for (const optKey of ['scopeAuto', 'scopeUncommitted', 'scopeBranch', 'scopeLastCommit', 'scopeFullRepo']) {
      assert.equal(dict[optKey].toLowerCase().includes(dict.scopePrefix.toLowerCase()), false, `${loc}.${optKey} must not repeat scopePrefix`)
      assert.equal(/[:：]/.test(dict[optKey]), false, `${loc}.${optKey} must not include a prefix colon`)
    }
    assert.ok(
      /Devin[- ]CLI/i.test(dict.autoCloseOn) &&
      dict.autoCloseOn.includes('Codex') &&
      dict.autoCloseOn.includes('sessions.db') &&
      dict.autoCloseOn.includes('~/.codex/sessions'),
      `${loc}.autoCloseOn must transparently disclose Devin CLI deletion, Codex archiving, sessions.db, and ~/.codex/sessions`
    )
  }
  // Exact verified Simplified Chinese copy assertions
  assert.equal(i18nEval.zh.scopeBranch, '分支改动')
  assert.equal(i18nEval.zh.scopeFullRepo, '全仓库')
  assert.equal(i18nEval.zh.scopePreviewFullRepo, '全仓库源码（排除忽略与二进制文件）')
  assert.equal(i18nEval.zh.maxRounds, '最大评审轮数')
  assert.equal(i18nEval.zh.autoPass, '仅剩低优自动通过')
  assert.equal(i18nEval.zh.autoPassOn, '无中高危缺陷时任意轮次直接通过，仅列低优建议')
  assert.equal(i18nEval.zh.autoPassOff, '仅剩低优建议时，任意轮次均需人工确认')
  assert.equal(i18nEval.zh.vFixingOrigin, '原对话修复中')
  assert.equal(i18nEval.zh.stWaitingReReview, '待复审')
  assert.equal(i18nEval.zh.crossReviewBadge, '回归复核')
  assert.equal(i18nEval.zh.autoClose, '审完关闭子评审对话')
  assert.equal(i18nEval.zh.autoCloseOn, '审完关闭子评审标签（保留主控对话与纪要）；将永久删除匹配的 Devin CLI 会话并归档匹配的 Codex 会话，为此会在本机读取 Devin 的 sessions.db（对话文本）与 ~/.codex/sessions')
  assert.equal(i18nEval.en.autoCloseOn, "Close sub-review tabs when done (keeps coordinator & summaries). Permanently deletes matching Devin CLI sessions and archives matching Codex sessions by locally reading Devin's sessions.db (chat text) and ~/.codex/sessions.")
  assert.equal(i18nEval.zh.autoCloseOff, '审完保留全部评审窗口（纪要仍自动存档）')
  assert.equal(i18nEval.zh.toastAutoCloseOn, '已开启：审完关闭其他评审窗口，仅保留主控对话看结果')
  assert.equal(i18nEval.zh.toastAutoCloseOff, '已关闭：审完保留全部评审窗口（纪要仍自动存档）')
  assert.equal(i18nEval.zh.wsSourceWorkspace, '当前工作区')
  assert.equal(i18nEval.zh.wsSourceInherited, '继承同仓配置')
  assert.equal(i18nEval.zh.wsSourceGlobal, '全局默认')
  assert.equal(i18nEval.zh.wsSaveGlobal, '设为全局默认')
  assert.equal(i18nEval.zh.wsResetGlobal, '恢复全局默认')
  assert.equal(i18nEval.zh.orcaCache, 'Orca 本地缓存')
  assert.equal(i18nEval.zh.devinCli, 'Devin CLI')
  assert.equal(i18nEval.en.devinCli, 'Devin CLI')
  assert.ok(i18nEval.zh.toastSlotAdded.includes('{name}') && i18nEval.zh.toastSlotAdded.includes('{model}'))
  assert.ok(i18nEval.zh.toastSlotRemoved.includes('{name}'))
  assert.ok(html.includes('cr.addExtraSlot') && html.includes('cr.removeExtraSlot'))
  assert.ok(html.includes('data-action="add-extra-slot"') && html.includes('data-action="remove-extra-slot"'))
  assert.ok(html.includes('slot-badge') && html.includes('run-finding-src-chip'))
})

type ChromiumTestContext = { skip?: (message: string) => void }

function runPanelInChromium(
  t: ChromiumTestContext | undefined,
  scenario: string,
  viewport: { width: number; height: number } = { width: 330, height: 720 }
): void {
  const chrome = process.env.CR_TEST_CHROME || [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].find(p => fs.existsSync(p))
  if (!chrome) {
    if (process.env.CR_TEST_REQUIRE_CHROME === '1') {
      assert.ok(chrome, 'Local Chromium or CR_TEST_CHROME is required when CR_TEST_REQUIRE_CHROME=1')
    }
    t?.skip?.('本机未找到 Chromium，跳过浏览器测试')
    return
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-dom-'))
  try {
    const config = createDefaultConfig()
    const special = '模型<&"\'>' 
    config.agents.codex = { model: special }
    config.presets.deep.label = special
    const catalog = discoverCatalog(true)
    catalog.devinVendors = [
      ...catalog.devinVendors,
      { vendor: 'Other', models: [{ family: 'Nemotron 3.5', efforts: [{ id: 'nemotron-3-5', label: 'Default' }] }] }
    ]
    const snapshot = { config, catalog, launchCapabilities, revision: 1, uiLocale: 'en', configPath: '测试目录', pluginVersion: manifestVersion }
    const csp = "default-src 'self'; connect-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; base-uri 'none'; form-action 'none'"
    const bridge = `<script>
      window.fixture = ${JSON.stringify(snapshot).replace(/</g,'\\u003c')};
      const events = {}, hostEvents = {}, calls = [], pending = {}, errors = [];
      addEventListener('securitypolicyviolation', e => errors.push(e.violatedDirective));
      addEventListener('error', e => errors.push(e.message));
      function copy(v) { return JSON.parse(JSON.stringify(v)) }
      window.orca = { on: (name, fn) => { hostEvents[name] = fn }, plugin: { on: (name, fn) => { events[name] = fn }, request: (method, input) => {
        calls.push({method,input});
        if (method === 'cr.getState') return Promise.resolve(copy(fixture));
        if (method === 'cr.getScopePreview') {
          if (window.scopePreviewError) return Promise.reject(window.scopePreviewError);
          const reqScope = (input && input.scope) || (fixture.config.reviewPolicy && fixture.config.reviewPolicy.reviewScope) || 'auto';
          const reqMode = (input && input.mode) || fixture.config.reviewMode || 'code';
          const withFixPlan = res => {
            let out = window.nextFixPlanPreview ? { ...res, fixPlanPreview: copy(window.nextFixPlanPreview) } : res;
            if (window.nextRetryPreview) out = { ...out, retryPreview: copy(window.nextRetryPreview) };
            return out;
          };
          if (reqMode === 'architecture') {
            const archFixPlan = { executor: 'none', reason: 'architecture-mode', autoFixRequested: Boolean(fixture.config.reviewPolicy.autoFixAndReReview), fixWithReviewerRequested: Boolean(fixture.config.reviewPolicy.fixWithReviewer), hasIndependentReReview: false };
            if (reqScope === 'full-repo') return Promise.resolve({ scopeToken: 'scope-arch-full', reviewMode: 'architecture', requestedMode: 'full-repo', effectiveMode: 'full-repo', isGit: true, uncommittedCount: 0, summary: 'architecture · full-repo (main@fd12c7f)', fixPlanPreview: archFixPlan });
            return Promise.resolve({ scopeToken: 'scope-arch-clean-' + reqScope, reviewMode: 'architecture', requestedMode: reqScope, effectiveMode: 'architecture-baseline', isGit: true, branch: 'main', headShort: 'fd12c7f', uncommittedCount: 0, commitCount: 0, summary: 'architecture-baseline (main@fd12c7f)', fixPlanPreview: archFixPlan });
          }
          if (reqScope === 'full-repo') return Promise.resolve(withFixPlan({ scopeToken: 'scope-full-repo', requestedMode: 'full-repo', effectiveMode: 'full-repo', isGit: !window.nonGitFullRepo, uncommittedCount: 0, summary: window.nonGitFullRepo ? 'full-repo (non-git)' : 'full-repo (main@fd12c7f)' }));
          if (window.noBase && reqScope === 'branch') return Promise.resolve(withFixPlan({ scopeToken: 'trunk', requestedMode: reqScope, effectiveMode: 'branch', branch: 'trunk', commitCount: 4, uncommittedCount: 0 }));
          if (window.cleanUncommitted && reqScope === 'uncommitted') return Promise.resolve(withFixPlan({ scopeToken: 'scope-clean', requestedMode: 'uncommitted', effectiveMode: 'uncommitted', isGit: true, uncommittedCount: 0, summary: 'uncommitted (clean)' }));
          if (reqScope === 'uncommitted') return Promise.resolve(withFixPlan({ scopeToken: 'scope-dirty', requestedMode: 'uncommitted', effectiveMode: 'uncommitted', isGit: true, uncommittedCount: window.dirtyCount || 3, summary: 'uncommitted (3 paths)' }));
          if (reqScope === 'conversation') return Promise.resolve(withFixPlan({ scopeToken: 'scope-conv', requestedMode: 'conversation', effectiveMode: 'conversation', isGit: !window.nonGitFullRepo, branch: 'main', headShort: 'fd12c7f', uncommittedCount: 0, summary: 'conversation (main@fd12c7f)' }));
          if (reqScope === 'last-commit') return Promise.resolve(withFixPlan({ scopeToken: window.changedRange || 'scope-commit', requestedMode: 'last-commit', effectiveMode: 'last-commit', isGit: true, headShort: 'fd12c7f', range: window.changedRange || '9a12b0c..fd12c7f', uncommittedCount: 0, commitCount: 1, summary: 'last-commit 9a12b0c..fd12c7f' }));
          return Promise.resolve(withFixPlan({ scopeToken: 'scope-auto', requestedMode: reqScope, effectiveMode: 'branch', isGit: true, branch: 'feat/demo', baseline: 'origin/main', headShort: 'fd12c7f', range: 'abc1234..fd12c7f', uncommittedCount: 1, commitCount: 2, summary: 'origin/main..feat/demo (2 commits) · +1 uncommitted' }));
        }
        if (method === 'cr.listDesignDocs') {
          return Promise.resolve(copy(window.nextDesignDocsList || { workspacePath: '/sample-app', candidates: [], hasFocusedConversation: true }));
        }
        if (method === 'cr.validateDesignDoc') {
          if (typeof window.mockValidateDesignDoc === 'function') return Promise.resolve(window.mockValidateDesignDoc(input));
          const p = String(input && input.path || '').trim();
          if (p === '.env') return Promise.resolve({ ok: false, errorCode: 'sensitive-path', error: 'Access to sensitive files is blocked.' });
          return Promise.resolve({ ok: true, doc: { inputPath: p, resolvedPath: '/sample-app/' + p, relPath: p, name: p.split('/').pop() || p, isExternal: p.startsWith('/'), bytes: 420, lineCount: 24, mtimeMs: Date.now() } });
        }
        if (method === 'cr.getLatestRun') return Promise.resolve(window.nextLatestRun ? copy(window.nextLatestRun) : null);
        if (method === 'cr.getRunStatus') return Promise.resolve(window.nextRunStatus ? copy(window.nextRunStatus) : null);
        if (method === 'cr.clearLatestRun') { window.nextLatestRun = null; return Promise.resolve({ cleared: true }); }
        return new Promise((ok,no) => {pending[method] = {ok,no}});
      }}};
      Object.defineProperty(navigator,'clipboard',{value:{writeText: s => {window.copied = s;return Promise.resolve()}}});
    </script>`
    fs.cpSync(path.resolve(process.cwd(), 'panel', 'logos'), path.join(dir, 'logos'), { recursive: true })
    const page = readPanelHtml().replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + csp + '">')
      .replace('<script>', bridge + '<script>').replace('</body>', scenario + '</body>')
    fs.writeFileSync(path.join(dir,'frame.html'),page)
    const index = path.join(dir,'index.html')
    fs.writeFileSync(index, `<!doctype html><meta charset="utf-8"><pre id="result">等待完成</pre><script>onmessage=e=>document.getElementById("result").textContent=e.data</script><iframe style="width:${viewport.width}px;height:${viewport.height}px;border:0" src="frame.html"></iframe>`)
    const chromeArgs = [
      '--headless',
      '--disable-gpu',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-background-networking',
      '--disable-crash-reporter',
      '--disable-breakpad',
      '--no-first-run',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + path.join(dir, 'profile'),
      '--virtual-time-budget=8000',
      '--dump-dom',
      'file://' + index
    ]
    let result: string
    try {
      result = execFileSync(chrome, chromeArgs, { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err: unknown) {
      const e = err as { status?: number | null; signal?: string | null; stdout?: string | Buffer; stderr?: string | Buffer }
      const stdout = typeof e?.stdout === 'string' ? e.stdout : Buffer.isBuffer(e?.stdout) ? e.stdout.toString('utf8') : ''
      const stderr = typeof e?.stderr === 'string' ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf8') : ''
      const domResult = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1]
      const isTeardownWatchdogOnly =
        e?.status === 2 &&
        e?.signal == null &&
        stderr.includes('Teardown watchdog expired') &&
        stdout.trimEnd().endsWith('</html>') &&
        domResult === '通过'
      if (!isTeardownWatchdogOnly) throw err
      result = stdout
    }
    assert.equal(result.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1], '通过')
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
}

test('real Chromium handles concurrency, IME composition, drag, keyboard, and 11-locale sync under host CSP at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const act = name => q('[data-action="'+name+'"]');
      const latest = method => calls.filter(c=>c.method===method).at(-1);
      const tick = () => new Promise(ok=>setTimeout(ok,0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      function broadcast(rev) { fixture.revision=rev;events['cr.stateChanged'](copy(fixture)) }
      function pointer(target,type,id,y=50) { target.dispatchEvent(new PointerEvent(type,{bubbles:true,button:0,pointerId:id,clientX:40,clientY:y})) }
      async function scenario() {
        await tick();
        const text = fixture.config.agents.codex.model;
        check(innerWidth===330 && document.documentElement.scrollWidth===330, '窄面板宽度 '+[innerWidth,document.documentElement.scrollWidth]);
        check(!q('.app-title') && !q('.brand-mark') && !q('.footer'), '无重复迷你应用标题栏和开发者路径页脚');
        const versionEl = q('#app-version');
        const refreshEl = q('#refresh-btn');
        check(Boolean(versionEl && refreshEl) && !versionEl.hidden, '顶栏版本号元素与刷新按钮可见');
        check(versionEl.textContent === 'v' + fixture.pluginVersion, '版本号渲染为 v<version>');
        check(versionEl.title === 'ReviewDock version ' + fixture.pluginVersion && versionEl.getAttribute('aria-label') === versionEl.title, '英文版本号提示文案正确');
        const verRect = versionEl.getBoundingClientRect();
        const refreshRect = refreshEl.getBoundingClientRect();
        check(verRect.width > 0 && verRect.height > 0 && verRect.height <= 22, '版本号单行显示无换行');
        check(verRect.right <= refreshRect.left + 1, '330px 下版本号不与刷新按钮重叠');
        check(Math.abs((verRect.top + verRect.height / 2) - (refreshRect.top + refreshRect.height / 2)) <= 6, '版本号与刷新按钮同排居中对齐');
        // Verify flattened native launch surface (no outer card wrapper around role-flow)
        const launchSurface = q('#cr-idle-launch-card');
        check(Boolean(launchSurface) && launchSurface.classList.contains('v3-launch-surface') && getComputedStyle(launchSurface).backgroundColor === 'rgba(0, 0, 0, 0)', '顶部启动区去外层卡片外壳直接铺在背景上');
        // Verify live Orca theme switching via orca.on('theme')
        hostEvents['theme']({ colorScheme: 'light' });
        check(document.documentElement.classList.contains('light') && document.documentElement.style.colorScheme === 'light' && getComputedStyle(versionEl).display !== 'none', 'orca.on(theme) 切换到亮色主题正常生效');
        hostEvents['theme']({ colorScheme: 'dark' });
        check(!document.documentElement.classList.contains('light') && document.documentElement.classList.contains('dark') && document.documentElement.style.colorScheme === 'dark', 'orca.on(theme) 切换回暗色主题正常生效');
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        const model = q('[data-action="select-model"][data-agent="codex"]');
        check(model.value===text && model.title===text && /(目录未收录|unlisted)/.test(model.selectedOptions[0].textContent),'模型及属性往返');
        check([...q('#cr-preset-select').options].some(o => o.value === 'deep' && o.textContent === text),'自定义预设名称');
        act('toggle-other').click();
        q('[data-agent-card="mimo-code"] [data-action="toggle-card-expand"]').click();
        check(q('[data-agent="mimo-code"][data-action="select-model"]').disabled,'MiMo 模型控件');
        act('toggle-other').click();
        const focus = q('#cr-focus-input'); focus.focus(); focus.value=text; focus.setSelectionRange(1,3);
        focus.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));
        focus.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:'中'}));
        let ended = false; focus.oncompositionend=()=>{ended=true};
        broadcast(2);
        check(q('#cr-focus-input')===focus && document.activeElement===focus && focus.selectionStart===1 && focus.selectionEnd===3 && !ended,'输入法焦点选区');
        focus.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
        const toggle = q('.agent-card [data-action="toggle-reviewer"][data-agent="devin"]'); toggle.click();act('run-review').click();
        check(!latest('cr.runReview') && act('run-review').disabled, '等待保存');
        fixture.config.reviewers=['codex','devin']; const stale=copy(fixture);stale.revision=3;
        fixture.config.reviewers.push('pi');broadcast(4);pending['cr.toggleReviewer'].ok(stale);await tick();
        check(q('#cr-agents-section .section-label').textContent.includes('(3)') && q('#cr-sticky-footer .launch-primary-btn').textContent.includes('(3)'),'迟到的保存回执');
        events['cr.stateChanged'](stale);check(q('#cr-agents-section .section-label').textContent.includes('(3)') && q('#cr-sticky-footer .launch-primary-btn').textContent.includes('(3)'),'迟到的广播');
        act('run-review').click();await tick();
        const submit=latest('cr.runReview').input;
        check(submit.expectedRevision===4 && !('reviewers' in submit) && submit.focus===text,'启动采用确认版本');
        const run={runId:'run',revision:2,round:1,maxRounds:3,startedAt:Date.now()-12000,allowPassAtMaxRoundsWithoutMediumOrHigh:true,clientRequestId:submit.clientRequestId,project:'项目',reportDir:'/tmp/reports/demo/20261201-run',launched:[{agent:'codex',status:'accepted',stage:'promptDelivered',liveState:'working',startedAt:Date.now()-12000,effective:{model:text}},{agent:'antigravity',status:'accepted',stage:'reportReady',effective:{model:'gemini-4-carbon',effort:'high'},findings:{parsed:true,verdict:'blocked',high:0,medium:2,low:3,info:0,blocking:2,total:5}}]};
        events['cr.runChanged'](run); pending['cr.runReview'].ok({...run,revision:1,launched:[]});await tick();
        check(!act('command-syntax') && !act('copy-cr-cmd'), '移除聊天指令与手动复制 /cr 按钮');
        check(Boolean(q('.run-progress')) && q('.run-round-pill').textContent.includes('1 / 3') && Boolean(q('.live-pulse-dot')) && Boolean(act('poll-run')) && Boolean(act('stop-review')),'展示评审轮次、实时进度与停止按钮');
        check(q('#app').getAttribute('aria-live') === null && q('.run-progress').getAttribute('aria-live') === null && q('.run-verdict-badge').getAttribute('aria-live') === 'polite' && all('.run-elapsed').every(el => el.getAttribute('aria-live') === 'off'), 'L14：计时器不触发 aria-live 读屏轰炸，仅结论徽章声明 aria-live=polite');
        // Running activity bar renders compact right-aligned macOS Stop control inside #cr-sticky-footer
        check(!act('focus-run-session') && !q('[data-session-peek-drawer]') && !q('#cr-session-peek-slot'), '审阅进行中不展示打开会话按钮或会话实况抽屉');
        const stopBarEn = act('stop-review').closest('.rd-footer-bar.is-running');
        const stopRectEn = act('stop-review').getBoundingClientRect();
        check(Boolean(stopBarEn) && stopRectEn.width > 0 && stopRectEn.width < 140 && stopRectEn.right <= window.innerWidth, '停止按钮为紧凑右对齐 macOS 控件');
        check(document.documentElement.scrollWidth <= 330, '精简运行主面板在 330px 窄栏无横向溢出');
        window.nextRunStatus = null;
        // Click Stop while active -> invokes cr.stopReview and switches verdict badge to Stopping…
        act('stop-review').click();await tick();
        check(latest('cr.stopReview').input.clientRequestId===submit.clientRequestId,'点击停止发送当前运行 ID');
        const stoppedRun={...run,revision:2,stopRequestedAt:Date.now(),stopNotifiedAgents:['codex']};
        pending['cr.stopReview'].ok({run:stoppedRun,notified:['codex'],aborted:[],failed:[]});await tick();
        check(q('.run-verdict-badge.is-warn').textContent==='Stopping…','停止后展示收尾汇总状态');
        // Same-revision liveState update from working -> done shows Finalizing without needing a revision bump
        events['cr.runChanged']({...stoppedRun,launched:[{...run.launched[0],liveState:'done',liveUpdatedAt:Date.now()},run.launched[1]]});
        check(q('[data-progress-agent="codex"]').textContent.includes('Finalizing'),'同版本实时状态更新为整理报告');
        // Poll picks up a brand-new external Round 2 run with a different runId & clientRequestId!
        window.nextLatestRun={...run,runId:'run-round-2',clientRequestId:'external-round2-abcdef1234',revision:1796094200000,round:2,maxRounds:5,stopRequestedAt:undefined,launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'blocked',high:4,medium:3,low:0,info:0,blocking:7,total:7}},{agent:'antigravity',status:'accepted',stage:'promptDelivered',liveState:'working',startedAt:Date.now()-5000,effective:{model:'gemini-4-carbon'}}]};
        act('poll-run').click();await tick();
        check(q('.run-round-pill').textContent.includes('2 / 5') && q('[data-progress-agent="codex"]').textContent.includes('4H'),'自动同步第 2 轮外部 /cr 评审进度');
        // Restore original Round 1 run: verify clean running view (read-only context strip + active zone, zero greyed-out form/agent walls, zero next-setup drawer), then settle to idle to test drag, keyboard reorder, and policy controls
        window.nextLatestRun=run; act('poll-run').click();await tick(); window.nextLatestRun=null;
        check(!q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && !q('#cr-options-drawer') && q('#cr-idle-launch-card')?.dataset.viewCard === 'running' && Boolean(q('#cr-running-context-strip')) && Boolean(q('#cr-run-active-zone')), '审阅进行中仅展示精简只读上下文条与活跃审阅区，无置灰表单墙/代理列表墙与底部抽屉');
        events['cr.runChanged']({...run,revision:2.5,reportsComplete:true,launched:[{...run.launched[0],stage:'reportReady',liveState:'done',findings:{parsed:true,verdict:'pass',high:0,medium:0,low:0,info:0,blocking:0,total:0}},run.launched[1]]});await tick();
        const panel=q('.disclosure-panel');check(panel.inert,'折叠 inert');
        const hidden=panel.querySelector('button');hidden.focus();check(document.activeElement!==hidden,'隐藏控件焦点');
        act('toggle-other').click();check(!panel.inert,'展开');act('toggle-other').click();
        const head=()=>q('[data-agent-card="codex"] .card-head');
        pointer(head(),'pointerdown',11);broadcast(5);pointer(window,'pointermove',11,100);pointer(window,'pointerup',11,100);
        check(!document.body.classList.contains('is-dragging') && all('[data-agent-card]').length===8 && !latest('cr.setAgentLayout'),'按下后广播');
        pointer(head(),'pointerdown',12);pointer(window,'pointermove',12,100);check(document.body.classList.contains('is-dragging'),'开始拖动');
        const list=q('#primary-list'), tail=q('#other-trigger').getBoundingClientRect().top-12;
        pointer(window,'pointermove',12,tail);
        const observer=new MutationObserver(()=>{});observer.observe(list,{childList:true});
        pointer(window,'pointermove',12,tail);pointer(window,'pointermove',12,tail);
        check(observer.takeRecords().length===0,'等价位置重复重排');observer.disconnect();
        pointer(window,'pointercancel',13);check(document.body.classList.contains('is-dragging'),'其他指针取消');
        pointer(window,'pointercancel',12);check(!document.body.classList.contains('is-dragging'),'原指针取消');
        const grip = () => q('[data-agent-card="codex"] .drag-grip')
        grip().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));await tick();
        let move=latest('cr.setAgentLayout').input;
        check(move.before==='antigravity' && move.group==='primary' && move.expectedRevision===5,'键盘排序意图');
        fixture.config.primaryAgents=['devin','codex','antigravity','cursor'];fixture.config.agentOrder=['devin','codex','antigravity','cursor','claude','pi','mimo-code','opencode'];fixture.revision=6;
        pending['cr.setAgentLayout'].no(Error('并发冲突'));await tick();
        check(q('#primary-list [data-agent-card]').dataset.agentCard==='devin' && calls.filter(c=>c.method==='cr.getState').length>=2,'冲突重载');
        grip().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));await tick();move=latest('cr.setAgentLayout').input;
        check(move.group==='secondary' && move.expectedRevision===6,'键盘跨组');
        fixture.config.primaryAgents=fixture.config.primaryAgents.filter(x=>x!=='codex');fixture.revision=7;
        pending['cr.setAgentLayout'].ok(copy(fixture));await tick();
        check(q('#secondary-list [data-agent-card="codex"]') && document.activeElement.id==='other-trigger','键盘跨组及焦点');
        act('toggle-options-drawer').click();await tick();
        act('allow-pass').click();check(latest('cr.setReviewPolicy').input.allowPassAtMaxRoundsWithoutMediumOrHigh===false,'关闭满轮放行');
        fixture.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh=false;fixture.revision=8;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();
        q('[data-delta="1"]').click();check(!('allowPassAtMaxRoundsWithoutMediumOrHigh' in latest('cr.setReviewPolicy').input),'步进保留布尔值');
        fixture.config.reviewPolicy.maxRounds=4;fixture.revision=9;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="origin"]').getAttribute('aria-checked')==='true','自动修复默认选中当前会话');
        q('[data-action="set-fix-mode"][data-fix-mode="off"]').click();await tick();
        check(latest('cr.setReviewPolicy').input.autoFixAndReReview===false && latest('cr.setReviewPolicy').input.allowDirectFixAndReReview===false && !('allowPassAtMaxRoundsWithoutMediumOrHigh' in latest('cr.setReviewPolicy').input),'关闭自动修复且保留其他策略');
        fixture.config.reviewPolicy.autoFixAndReReview=false;fixture.config.reviewPolicy.allowDirectFixAndReReview=false;fixture.revision=10;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="off"]').getAttribute('aria-checked')==='true' && q('#toast').textContent.includes('read-only'),'关闭自动修复回执更新与提示');
        check(act('auto-close-sessions').getAttribute('aria-checked')==='true','自动关闭审阅对话开关默认开启');
        act('auto-close-sessions').click();check(latest('cr.setReviewPolicy').input.autoCloseCompletedSessions===false && !('allowDirectFixAndReReview' in latest('cr.setReviewPolicy').input),'切换自动关闭对话开关且保留其他策略');
        fixture.config.reviewPolicy.autoCloseCompletedSessions=false;fixture.revision=11;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();
        check(act('auto-close-sessions').getAttribute('aria-checked')==='false' && q('#toast').textContent.includes('summaries are still saved'),'自动关闭开关回执更新与精修提示');
        if (q('[data-agent-card="devin"]').getAttribute('data-card-expanded') === 'false') {
          q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();await tick();
        }
        const vendorLabels = () => [...q('[data-action="select-devin-vendor"]').options].map(o => o.textContent);
        check(document.documentElement.lang==='en' && vendorLabels().includes('Other') && !vendorLabels().includes('其他'),'英文界面无中文其他泄露');
        // Test per-reviewer self-fix queue with M7 inline Undo confirmation + Reapply and linked Round 2 cross-review switch
        events['cr.runChanged']({...run,revision:3,allowDirectFixAndReReview:true,launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'blocked',high:2,medium:4,low:0,info:0,blocking:6,total:6}},run.launched[1]],fixHandoff:{mode:'multiAgentCrossReview',fixer:'antigravity',queue:[{agent:'codex',phase:'fixed',startedAt:Date.now()-9000,completedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-codex.md',patchPath:'/tmp/reports/demo/fix-codex.patch',changedFiles:['src/auth.ts'],patchLines:12},{agent:'antigravity',phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}],reReviewers:['codex','antigravity'],phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}});
        check(all('[data-fix-agent]').length===2 && q('.run-verdict-badge.is-running').textContent.includes('Fixing Antigravity (2/2)') && q('[data-fix-agent="codex"]').textContent.includes('Fixed') && Boolean(act('revert-fix-patch')) && Boolean(act('stop-review')),'展示多代理自修队列与单代理 Undo Patch 按钮');
        // M7 Step 1: Click Undo opens inline confirmation listing affected files (does NOT revert immediately)
        act('revert-fix-patch').click();await tick();
        check(Boolean(q('.run-undo-confirm')) && q('.run-undo-confirm').textContent.includes('src/auth.ts') && !latest('cr.revertFixPatch'),'点击撤销先展示受影响文件的内联确认栏而非立即撤销');
        // Cancel dismisses confirmation cleanly
        act('cancel-revert-fix-patch').click();await tick();
        check(!q('.run-undo-confirm'),'点击取消收起内联撤销确认栏');
        // Step 2: Re-open and confirm -> calls cr.revertFixPatch, updates row to Reverted + Reapply button
        act('revert-fix-patch').click();await tick();
        act('confirm-revert-fix-patch').click();await tick();
        check(latest('cr.revertFixPatch').input.agent==='codex','确认撤销调用 cr.revertFixPatch');
        const revertedRun={...run,revision:4,allowDirectFixAndReReview:true,launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'blocked',high:2,medium:4,low:0,info:0,blocking:6,total:6}},run.launched[1]],fixHandoff:{mode:'multiAgentCrossReview',fixer:'antigravity',queue:[{agent:'codex',phase:'fixed',startedAt:Date.now()-9000,completedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-codex.md',patchPath:'/tmp/reports/demo/fix-codex.patch',changedFiles:['src/auth.ts'],patchLines:12,revertedAt:Date.now()},{agent:'antigravity',phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}],reReviewers:['codex','antigravity'],phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}};
        pending['cr.revertFixPatch'].ok({reverted:true,run:revertedRun});await tick();
        check(q('[data-fix-agent="codex"] .run-reverted-tag').textContent==='Reverted' && Boolean(act('reapply-fix-patch')),'撤销后显示 Reverted 状态与 Reapply 重新应用按钮');
        // Click Reapply -> calls cr.reapplyFixPatch and clears Reverted tag
        act('reapply-fix-patch').click();await tick();
        check(latest('cr.reapplyFixPatch').input.agent==='codex','点击 Reapply 调用 cr.reapplyFixPatch');
        const reappliedRun={...run,revision:5,allowDirectFixAndReReview:true,launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'blocked',high:2,medium:4,low:0,info:0,blocking:6,total:6}},run.launched[1]],fixHandoff:{mode:'multiAgentCrossReview',fixer:'antigravity',queue:[{agent:'codex',phase:'fixed',startedAt:Date.now()-9000,completedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-codex.md',patchPath:'/tmp/reports/demo/fix-codex.patch',changedFiles:['src/auth.ts'],patchLines:12},{agent:'antigravity',phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}],reReviewers:['codex','antigravity'],phase:'fixing',startedAt:Date.now()-4000,reportPath:'/tmp/reports/demo/fix-summary-antigravity.md'}};
        pending['cr.reapplyFixPatch'].ok({reapplied:true,run:reappliedRun});await tick();
        check(!q('[data-fix-agent="codex"] .run-reverted-tag') && Boolean(act('revert-fix-patch')),'重新应用后恢复为可撤销状态');
        events['cr.runChanged']({...run,runId:'run-cross-r2',previousRunId:run.runId,fixedBy:'codex',fixedByAgents:['codex','antigravity'],clientRequestId:'rereview-cross-abcdef1234',revision:1,round:2,maxRounds:4,allowDirectFixAndReReview:true,launched:[{agent:'codex',status:'accepted',stage:'promptDelivered',liveState:'working',startedAt:Date.now()-1000,effective:{model:text}},{agent:'antigravity',status:'accepted',stage:'promptDelivered',liveState:'working',startedAt:Date.now()-1000,effective:{model:'gemini-4-carbon'}}]});
        check(q('.run-round-pill').textContent.includes('2 / 4') && q('.run-fix-badge').textContent==='Re-review' && q('.run-fix-badge').title.includes('Codex, Antigravity'),'通过 previousRunId 自动切至第 2 轮回归复核');
        // Restore Round 1 settled run with deduplicated findings (5 items -> collapsed to 4 + Show all), closed sessions badge, clickable file:line jump, and Summary copy
        const sampleFindings=[
          {id:'f1',severity:'high',file:'src/auth.ts',line:42,title:'Missing session expiry verification',sources:['codex','antigravity']},
          {id:'f2',severity:'medium',file:'src/db.ts',line:18,title:'Unbounded query limit',sources:['codex']},
          {id:'f3',severity:'medium',file:'src/api.ts',line:90,title:'Unchecked JSON parse',sources:['antigravity']},
          {id:'f4',severity:'low',file:'src/ui.ts',line:7,title:'Unused import',sources:['codex']},
          {id:'f5',severity:'low',file:'src/log.ts',line:15,title:'Verbose debug log',sources:['antigravity']}
        ];
        window.nextLatestRun={...run,revision:5,summaryDocPath:run.reportDir+'/review-summary.md',summaryUpdatedAt:Date.now(),sessionsClosedCount:2,dedupedFindings:sampleFindings,launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'blocked',high:2,medium:4,low:0,info:0,blocking:6,total:6}},run.launched[1]]};
        act('poll-run').click();await tick();window.nextLatestRun=null;
        check(q('.run-verdict-badge.is-blocked').textContent==='Blocked' && q('.run-total-metric').textContent.includes('11 issues'),'汇总阻塞结论与剩余问题总数');
        check(q('.run-closed-meta').textContent.includes('2 closed') && Boolean(act('open-summary-doc')) && Boolean(act('open-report')),'展示已关闭对话计数与直接打开纪要/报告按钮');
        check(all('.run-finding-row').length===4 && q('.run-finding-sources-line').textContent.includes('Codex') && q('.run-finding-sources-line').textContent.includes('Antigravity') && act('toggle-findings-list').textContent.includes('5'),'去重缺陷列表默认折叠展示 4 条与合并单行来源');
        act('toggle-findings-list').click();check(all('.run-finding-row').length===5,'点击展开全部去重缺陷');
        q('[data-action="open-finding-file"][data-file="src/auth.ts"]').click();await tick();
        check(latest('cr.openFindingFile').input.file==='src/auth.ts' && latest('cr.openFindingFile').input.line===42,'点击文件行号调用 cr.openFindingFile');
        pending['cr.openFindingFile'].ok({opened:true,path:'src/auth.ts'});await tick();
        act('open-summary-doc').click();await tick();
        check(latest('cr.readReport').input.kind==='summary' && latest('cr.readReport').input.clientRequestId===run.clientRequestId,'点击纪要直接调用 cr.readReport(summary) 在 Orca 内打开');
        const sampleDocs=[{id:'summary',kind:'summary',fileName:'review-summary.md',mtimeMs:1,size:200},{id:'agent:codex',kind:'agent',agent:'codex',fileName:'codex-review.md',mtimeMs:2,size:300},{id:'history',kind:'history',fileName:'HISTORY.md',mtimeMs:3,size:400}];
        pending['cr.readReport'].ok({ok:true,activeId:'summary',fileName:'review-summary.md',docs:sampleDocs,content:'<!-- reviewdock-run-summary {"verdict":"BLOCKED"} -->\\n# Summary\\n\\n| Reviewer | Report |\\n| --- | --- |\\n| codex | [\`codex-review.md\`](./codex-review.md) |\\n\\n- Check \`src/auth.ts:42\` & <img src=x onerror="window.__xss=1">\\n'});await tick();
        check(!q('#report-viewer').hidden && q('.report-md').textContent.includes('Summary') && !window.__xss && document.documentElement.scrollWidth<=document.documentElement.clientWidth,'内置报告阅读器在 Orca 面板内安全渲染 Markdown 且 330px 无横向溢出');
        q('#report-viewer [data-action="open-finding-file"][data-file="src/auth.ts"]').click();await tick();
        check(latest('cr.openFindingFile').input.file==='src/auth.ts' && latest('cr.openFindingFile').input.line===42,'点击报告正文内的 file:line 直接跳转 Orca 编辑器');
        pending['cr.openFindingFile'].ok({opened:true,path:'src/auth.ts'});await tick();
        q('#report-viewer [data-action="switch-report-tab"][data-agent="codex"]').click();await tick();
        check(latest('cr.readReport').input.kind==='agent' && latest('cr.readReport').input.agent==='codex','点击报告内链接或 Tab 切换至 Codex 详细报告');
        pending['cr.readReport'].ok({ok:true,activeId:'agent:codex',fileName:'codex-review.md',docs:sampleDocs,content:'# Codex Report\\n\\nAll good.\\n'});await tick();
        check(q('.report-viewer-title').textContent==='codex-review.md','阅读器切换至 codex-review.md');
        act('close-report-viewer').click();await tick();
        check(q('#report-viewer').hidden,'点击返回关闭内置阅读器');
        check(q('[data-progress-agent="codex"]').textContent.includes('2H') && q('[data-progress-agent="codex"]').textContent.includes('4M'),'展示单代理严重度计数');
        q('[data-action="open-agent-report"][data-agent="codex"]').click();await tick();
        check(latest('cr.readReport').input.kind==='agent' && latest('cr.readReport').input.agent==='codex','点击已完成代理行直接打开其审阅报告');
        pending['cr.readReport'].ok({ok:true,activeId:'agent:codex',fileName:'codex-review.md',docs:sampleDocs,content:'# Codex Report\\n'});await tick();
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));await tick();
        check(q('#report-viewer').hidden,'按 Escape 关闭内置阅读器');
        check(act('run-review').textContent.includes('Round 2'),'有未决问题时主按钮提示第 2 轮');
        act('open-report').click();await tick();
        check(latest('cr.readReport').input.kind==='report','点击报告按钮在 Orca 内直接打开详细报告');
        pending['cr.readReport'].ok({ok:true,activeId:'agent:codex',fileName:'codex-review.md',docs:sampleDocs,content:'# Codex Report\\n'});await tick();
        act('close-report-viewer').click();await tick();
        act('open-report-dir').click();await tick();
        check(latest('cr.readReport').input.kind==='summary','点击底部目录标签也在 Orca 内直接打开阅读器');
        pending['cr.readReport'].ok({ok:true,activeId:'summary',fileName:'review-summary.md',docs:sampleDocs,content:'# Summary\\n'});await tick();
        act('close-report-viewer').click();await tick();
        check(!window.copied,'纪要与报告按钮不再写入剪贴板复制路径');
        // M10: Report viewer preserves scrollTop and model <select> DOM nodes survive liveUpdatedAt & progress polling
        act('open-summary-doc').click();await tick();
        const longMarkdown = '# Long Audit Summary\\n\\n' + Array.from({length:45}, (_,i) => '- Finding line ' + (i+1) + ' describing code details in \`src/mod' + i + '.ts:10\`.').join('\\n');
        pending['cr.readReport'].ok({ok:true,activeId:'summary',fileName:'review-summary.md',docs:sampleDocs,content:longMarkdown});await tick();
        const viewerBody = q('#report-viewer .report-viewer-body');
        const viewerArticleBefore = q('#report-viewer .report-md');
        viewerBody.scrollTop = 180;
        const scrolledPos = viewerBody.scrollTop;
        check(scrolledPos > 0,'长报告在 330px 阅读器中可向下滚动');
        // Deliver repeated polls with changing liveUpdatedAt AND an actual progress revision update
        events['cr.runChanged']({...run,runId:'run-m10-poll',revision:1,round:1,maxRounds:3,launched:[{agent:'codex',status:'accepted',stage:'promptDelivered',liveState:'working',liveUpdatedAt:Date.now(),startedAt:Date.now()-2000,effective:{model:text}},run.launched[1]]});
        events['cr.runChanged']({...run,runId:'run-m10-poll',revision:1,round:1,maxRounds:3,launched:[{agent:'codex',status:'accepted',stage:'promptDelivered',liveState:'working',liveUpdatedAt:Date.now()+3000,startedAt:Date.now()-2000,effective:{model:text}},run.launched[1]]});
        events['cr.runChanged']({...run,runId:'run-m10-poll',revision:2,round:1,maxRounds:3,launched:[{agent:'codex',status:'accepted',stage:'promptDelivered',liveState:'waiting',waitingOnHuman:true,liveUpdatedAt:Date.now()+6000,startedAt:Date.now()-2000,effective:{model:text}},run.launched[1]]});
        await tick();
        check(!q('#report-viewer').hidden && q('#report-viewer .report-md')===viewerArticleBefore && q('#report-viewer .report-viewer-body').scrollTop===scrolledPos,'M10：活跃轮询与 liveUpdatedAt 变化不重建阅读器且保持 scrollTop 纹丝不动');
        act('close-report-viewer').click();await tick();
        // M1 + M2 + M3 + M8 + M9 panel UI parity at 330px (using real flat CrRunGate schema)
        events['cr.runChanged']({...run,runId:'run-m2-notes',revision:1,round:1,maxRounds:4,gate:{verdict:'PASS_WITH_NOTES',reason:'advisoryOnly',high:0,medium:0,low:2,info:0,blocking:0,advisory:2,total:2,parsedCount:2,reportsComplete:true,anyBlockedVerdict:false,needsNextRound:false,nextRound:1,canAutoPass:false},launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'pass',high:0,medium:0,low:2,info:0,blocking:0,total:2}},{agent:'antigravity',status:'accepted',stage:'reportReady',effective:{model:'gemini-4-carbon'},findings:{parsed:true,verdict:'pass',high:0,medium:0,low:0,info:0,blocking:0,total:0}}]});
        check(q('.run-verdict-badge').textContent==='Pass w/ notes' && act('run-review').textContent.includes('Start Review'),'M2：仅 Low 建议展示 Pass w/ notes 且不诱导 Start Round 2');
        events['cr.runChanged']({...run,runId:'run-m2-signoff',revision:1,round:4,maxRounds:4,allowPassAtMaxRoundsWithoutMediumOrHigh:false,gate:{verdict:'NEEDS_SIGN_OFF',reason:'manualSignOffRequired',high:0,medium:0,low:1,info:0,blocking:0,advisory:1,total:1,parsedCount:1,reportsComplete:true,anyBlockedVerdict:false,needsNextRound:false,nextRound:1,canAutoPass:false},launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'pass',high:0,medium:0,low:1,info:0,blocking:0,total:1}}]});
        check(q('.run-verdict-badge').textContent==='Sign-off' && q('#cr-hero-card').dataset.viewCard==='signoff' && Boolean(act('sign-off-run')),'M2：满轮仅 Low 且关闭自动通过进入 Sign-off 顶卡');
        events['cr.runChanged']({...run,runId:'run-m1-m9-stop',revision:1,round:2,maxRounds:4,stopRequestedAt:Date.now(),stopCoordinatorDelivery:'checkpointOnly',gate:{verdict:'STOPPED',reason:'stopped',high:0,medium:0,low:0,info:0,blocking:0,advisory:0,total:0,parsedCount:0,reportsComplete:false,anyBlockedVerdict:false,needsNextRound:false,nextRound:2,canAutoPass:true},launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text}}]});
        check(q('.run-verdict-badge').textContent==='Stopped' && q('#cr-hero-card').dataset.viewCard==='retry' && act('run-review').textContent.includes('Retry Round 2') && Boolean(q('.run-stop-checkpoint-note')),'M1+M9：停止态进入按当前设置重试顶卡并展示 checkpointOnly 提示');
        events['cr.runChanged']({...run,runId:'run-m3-m8',revision:1,round:3,maxRounds:4,availableRounds:[{round:1,runId:'run-r1-hist',storageKind:'sibling-dir',verdict:'BLOCKED',high:1,medium:0,low:0,hasFixProcess:true,isCurrent:false},{round:2,runId:'run-r2-fail',storageKind:'sibling-dir',verdict:'BLOCKED',high:1,medium:0,low:0,hasFixProcess:true,isCurrent:false},{round:3,runId:'run-m3-m8',storageKind:'root',verdict:'PASS',high:0,medium:0,low:0,hasFixProcess:true,isCurrent:true}],fixHandoff:{mode:'multiAgentCrossReview',owner:'originalSession',fixer:'antigravity',reReviewers:['codex'],phase:'skipped',reason:'All items false positives',startedAt:Date.now()-3000,completedAt:Date.now(),reportPath:'/tmp/reports/demo/r3/fix-summary-antigravity.md',queue:[{agent:'antigravity',phase:'skipped',reason:'All items false positives',reportPath:'/tmp/reports/demo/r3/fix-summary-antigravity.md'}]},fixHistory:[{runId:'run-r1-hist',round:1,agent:'antigravity',phase:'fixed',reportDir:'/tmp/reports/demo/r1',reportPath:'/tmp/reports/demo/r1/fix-summary-antigravity.md',patchPath:'/tmp/reports/demo/r1/fix-antigravity.patch',declaredFiles:['src/r1.ts']},{runId:'run-r2-fail',round:2,agent:'codex',phase:'failed',reportDir:'/tmp/reports/demo/r2-fail',reportPath:'/tmp/reports/demo/r2-fail/fix-summary-codex.md',declaredFiles:['src/fail.ts']},{runId:'run-r2-stop',round:2,agent:'devin',phase:'stopped',reportDir:'/tmp/reports/demo/r2-stop',reportPath:'/tmp/reports/demo/r2-stop/fix-summary-devin.md'}],launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text},findings:{parsed:true,verdict:'pass',high:0,medium:0,low:0,info:0,blocking:0,total:0}}]});
        check(q('[data-fix-handoff="skipped"]').textContent.includes('Skipped') && !q('[data-fix-history-round="1"]'),'Item #122：第 3 轮卡片展示当前 skipped 修复决策且不再混入第 1 轮历史修复行');
        // Navigate via multi-round pager to Round 1 to verify historical Undo/Reapply controls + declaredFiles inline confirm
        q('[data-action="round-prev"]').click();await tick();
        pending['cr.getRoundSnapshot'].ok({ok:true,snapshot:{schemaVersion:1,round:2,maxRounds:4,runId:'run-r2-fail',storageKind:'sibling-dir',reviewMode:'code',gate:{verdict:'BLOCKED',reason:'fixFailed',high:1,medium:0,low:0,info:0,blocking:1,advisory:0,total:1,parsedCount:1,reportsComplete:true,anyBlockedVerdict:true,needsNextRound:false,nextRound:2,canAutoPass:true},launched:[{agent:'codex',stage:'reportReady',hasReport:true}],fixProcess:{timing:'post-review',steps:[{agent:'codex',role:'reviewer',phase:'failed',hasFixSummary:true,hasPatch:false},{agent:'devin',role:'reviewer',phase:'stopped',hasFixSummary:true,hasPatch:false}]},findings:[],newInRoundCount:0,verifiedInRoundCount:0,hasReviewSummaryDoc:true}});await tick();
        const histFailRow = all('[data-hist-fix-slot]').find(el => el.dataset.histFixSlot === 'codex');
        const histStopRow = all('[data-hist-fix-slot]').find(el => el.dataset.histFixSlot === 'devin');
        check(Boolean(histFailRow) && histFailRow.querySelector('.run-stage-tag').textContent === 'Failed' && !histFailRow.textContent.includes('Fixed'),'历史第 2 轮失败修复行准确展示 Failed');
        check(Boolean(histStopRow) && histStopRow.querySelector('.run-stage-tag').textContent === 'Cancelled' && !histStopRow.textContent.includes('Fixed'),'历史第 2 轮停止修复行准确展示 Cancelled');
        q('[data-action="round-prev"]').click();await tick();
        pending['cr.getRoundSnapshot'].ok({ok:true,snapshot:{schemaVersion:1,round:1,maxRounds:4,runId:'run-r1-hist',storageKind:'sibling-dir',reviewMode:'code',gate:{verdict:'BLOCKED',reason:'blockingFindings',high:1,medium:0,low:0,info:0,blocking:1,advisory:0,total:1,parsedCount:1,reportsComplete:true,anyBlockedVerdict:true,needsNextRound:true,nextRound:2,canAutoPass:true},launched:[{agent:'codex',stage:'reportReady',hasReport:true}],fixProcess:{timing:'post-review',steps:[{agent:'antigravity',role:'origin',phase:'fixed',hasFixSummary:true,hasPatch:true,patchLines:12,patchFiles:['src/r1.ts']}]},findings:[],newInRoundCount:0,verifiedInRoundCount:0,hasReviewSummaryDoc:true}});await tick();
        q('[data-fix-history-round="1"] [data-action="revert-fix-patch"]').click();await tick();
        check(Boolean(q('[data-fix-history-round="1"] .run-undo-confirm')) && q('[data-fix-history-round="1"] .run-undo-confirm').textContent.includes('src/r1.ts'),'Item #122：历史第 1 轮补丁撤销内联确认正确列出 declaredFiles');
        q('[data-fix-history-round="1"] [data-action="confirm-revert-fix-patch"]').click();await tick();
        check(latest('cr.revertFixPatch').input.targetRunId==='run-r1-hist' && latest('cr.revertFixPatch').input.targetReportDir==='/tmp/reports/demo/r1' && latest('cr.revertFixPatch').input.targetRound===1,'Item #122：历史第 1 轮确认撤销正确透传 targetRunId、targetReportDir 与 targetRound');
        pending['cr.revertFixPatch'].ok({reverted:true,run:{...run,runId:'run-m3-m8',revision:2,round:3,maxRounds:4,availableRounds:[{round:1,runId:'run-r1-hist',storageKind:'sibling-dir',verdict:'BLOCKED',high:1,medium:0,low:0,hasFixProcess:true,isCurrent:false},{round:2,runId:'run-r2-fail',storageKind:'sibling-dir',verdict:'BLOCKED',high:1,medium:0,low:0,hasFixProcess:true,isCurrent:false},{round:3,runId:'run-m3-m8',storageKind:'root',verdict:'PASS',high:0,medium:0,low:0,hasFixProcess:true,isCurrent:true}],fixHistory:[{runId:'run-r1-hist',round:1,agent:'antigravity',phase:'fixed',reportDir:'/tmp/reports/demo/r1',reportPath:'/tmp/reports/demo/r1/fix-summary-antigravity.md',patchPath:'/tmp/reports/demo/r1/fix-antigravity.patch',declaredFiles:['src/r1.ts'],revertedAt:Date.now()}],launched:[{agent:'codex',status:'accepted',stage:'reportReady',effective:{model:text}}]}});await tick();
        check(Boolean(q('[data-fix-history-round="1"] [data-action="reapply-fix-patch"]')),'Item #122：历史第 1 轮撤销后立即刷新缓存并切换为可重新应用状态');
        q('[data-action="round-back-latest"]').click();await tick();
        check(document.documentElement.scrollWidth===330,'M1-M10 与 I-1 新增 UI 在 330px 窄栏零横向溢出');
        // Persistent top-right Reset (cr.clearLatestRun) clears run state cleanly while preserving selected reviewers; Clear selection remains decoupled!
        const clearCallsBefore = calls.filter(c=>c.method==='cr.clearLatestRun').length;
        check(Boolean(q('.run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'),'结束态右上角显示重置按钮且移除收起结果');
        act('clear-run').click();await tick();
        check(calls.filter(c=>c.method==='cr.clearLatestRun').length===clearCallsBefore+1,'点击重置按钮调用 cr.clearLatestRun');
        check(!q('#cr-compact-result-card') && !q('#cr-collapsed-result-strip') && act('run-review').textContent.includes('Start Review (3)'),'重置后清空结果卡并保留已选代理回到第 1 轮首屏');
        const clearCallsAfterReset = calls.filter(c=>c.method==='cr.clearLatestRun').length;
        act('clear-selected-reviewers').click();await tick();
        const resetCall = latest('cr.setReviewers').input;
        check(Array.isArray(resetCall.reviewers) && resetCall.reviewers.length===0 && resetCall.expectedRevision===11,'清空选择发送空数组');
        fixture.config.reviewers=[];fixture.revision=12;pending['cr.setReviewers'].ok(copy(fixture));await tick();
        check(calls.filter(c=>c.method==='cr.clearLatestRun').length===clearCallsAfterReset,'清空选择完全解耦，绝不调用 cr.clearLatestRun');
        check(!q('#cr-clear-selection-btn') && act('run-review').disabled,'清空选择后隐藏清空按钮且禁用启动');
        fixture.uiLocale='zh';broadcast(13);
        if (q('[data-agent-card="devin"]').getAttribute('data-card-expanded') === 'false') {
          q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();await tick();
        }
        check(document.documentElement.lang==='zh' && vendorLabels().includes('其他') && q('#cr-agents-section .section-label').textContent.includes('评审代理'),'跟随 Orca 中文设置');
        fixture.uiLocale='ja';broadcast(14);
        check(document.documentElement.lang==='ja' && vendorLabels().includes('その他') && q('#cr-agents-section .section-label').textContent.includes('レビュアー'),'支持 Orca 日语对齐');
        q('.agent-card [data-action="toggle-reviewer"][data-agent="antigravity"]').click();await tick();
        fixture.config.reviewers=['antigravity'];fixture.revision=15;pending['cr.toggleReviewer'].ok(copy(fixture));await tick();
        check(Boolean(q('#cr-clear-selection-btn')) && !act('run-review').disabled,'重新添加代理恢复可用');
        // 6-tier unified native <select> review scope selector (including full-repo & conversation) & live preview + 330px 11-locale layout check
        fixture.uiLocale='en';broadcast(16);await tick();
        const scopeSelect = () => q('#cr-scope-select');
        const scopeOptsInit = [...scopeSelect().options];
        check(scopeOptsInit.length===6,'展示 6 档统一审阅范围下拉选项');
        check(scopeOptsInit.map(o=>o.value).join(',')==='auto,uncommitted,last-commit,branch,full-repo,conversation','6 档审阅范围顺序正确');
        check(scopeSelect().value==='auto','默认选中自动范围');
        check(Boolean(q('.v3-scope-meta')) && q('.v3-scope-meta').textContent.includes('origin/main..feat/demo'),'展示实时范围预览');
        scopeSelect().value = 'last-commit';
        scopeSelect().dispatchEvent(new Event('change', { bubbles: true }));await tick();
        check(latest('cr.setReviewPolicy').input.reviewScope==='last-commit','切换最近提交范围发送 reviewScope');
        fixture.config.reviewPolicy.reviewScope='last-commit';fixture.revision=17;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();
        check(scopeSelect().value==='last-commit','最近提交范围激活态');
        check(q('.v3-scope-meta').textContent.includes('9a12b0c..fd12c7f'),'预览实时更新为最近提交 range');
        act('run-review').click();await tick();
        check(latest('cr.runReview').input.expectedScopeToken==='scope-commit','启动携带当前显示范围的标识');
        window.changedRange='fd12c7f..cc12345';
        const submissions=calls.filter(c=>c.method==='cr.runReview').length;
        pending['cr.runReview'].no({code:'action_failed',message:'REVIEW_SCOPE_CHANGED'});await tick();
        check(q('.v3-scope-meta').textContent.includes(window.changedRange),'过期范围先更新预览');
        check(calls.filter(c=>c.method==='cr.runReview').length===submissions,'范围变化后不会自动再次启动');
        window.noBase=true;
        scopeSelect().value = 'branch';
        scopeSelect().dispatchEvent(new Event('change', { bubbles: true }));await tick();
        fixture.config.reviewPolicy.reviewScope='branch';fixture.revision=18;pending['cr.setReviewPolicy'].ok(copy(fixture));await tick();
        check(q('.v3-scope-meta').textContent.includes('4 commits reachable from trunk') && !q('.v3-scope-meta').textContent.includes('main..'),'无基线预览显示可达提交');
        const normalPreviewColor = getComputedStyle(q('.v3-scope-meta-text')).color;
        window.cleanUncommitted = true;
        scopeSelect().value = 'uncommitted';
        scopeSelect().dispatchEvent(new Event('change', { bubbles: true }));await tick();
        fixture.config.reviewPolicy.reviewScope = 'uncommitted';
        fixture.revision = 19;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        check(q('.v3-scope-meta').classList.contains('is-warn') && getComputedStyle(q('.v3-scope-meta-text')).color !== normalPreviewColor, '--status-warn 警告色真实生效');
        window.cleanUncommitted = false;
        window.dirtyCount = 5;
        const activeReqId = latest('cr.runReview').input.clientRequestId;
        const previewCallsBeforeSettle = calls.filter(c => c.method === 'cr.getScopePreview').length;
        events['cr.runChanged']({ ...run, clientRequestId: activeReqId, runId: 'run-settle-1', revision: 1, launched: [{ ...run.launched[0], status: 'accepted', stage: 'promptDelivered' }] });
        await tick();
        events['cr.runChanged']({ ...run, clientRequestId: activeReqId, runId: 'run-settle-1', revision: 2, reportsComplete: true, launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
        await tick();
        check(calls.filter(c => c.method === 'cr.getScopePreview').length > previewCallsBeforeSettle && q('.v3-scope-meta').textContent.includes('5 paths'), '运行收敛后自动刷新范围预览');
        // 非 Git 目录下切换到 full-repo 同样预览清晰且可点击发起评审
        window.nonGitFullRepo = true;
        scopeSelect().value = 'full-repo';
        scopeSelect().dispatchEvent(new Event('change', { bubbles: true }));await tick();
        check(latest('cr.setReviewPolicy').input.reviewScope === 'full-repo', '切换到全仓库范围');
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.revision = 20;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        check(q('.v3-scope-meta').textContent === 'Scope: Full repository source (excludes ignored & binary files)' && !q('.v3-scope-meta').classList.contains('is-warn'), '英文全仓库预览文案准确且无警告态');
        check(!act('run-review').disabled, '非 Git 目录下全仓库范围允许发起评审');
        act('run-review').click(); await tick();
        check(latest('cr.runReview').input.scope === 'full-repo' && latest('cr.runReview').input.expectedScopeToken === 'scope-full-repo', '全仓库范围发起评审携带正确 scope 与 scopeToken');
        pending['cr.runReview'].ok({ ...run, clientRequestId: latest('cr.runReview').input.clientRequestId, runId: 'run-full-repo-1', revision: 1, reviewScope: 'full-repo', reportsComplete: true, launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
        await tick();
        // 在全部 11 种语言下做真实 Chromium 330px 窄栏零溢出、零截断、零重叠核验
        const all11Locales = ['en','zh','zh-Hant','ja','ko','es','fr','pt','ru','tr','de'];
        const selectedScopeHints = {'zh-Hant':'所選範圍',ja:'選択した範囲',ko:'선택한 범위',es:'alcance seleccionado',fr:'périmètre choisi',pt:'escopo selecionado',ru:'выбранной области',tr:'Seçilen kapsamda',de:'gewählten Umfang'};
        const versionLocaleHints = {
          en: 'ReviewDock version',
          zh: 'ReviewDock 版本',
          'zh-Hant': 'ReviewDock 版本',
          ja: 'ReviewDock バージョン',
          ko: 'ReviewDock 버전',
          es: 'Versión de ReviewDock',
          fr: 'Version de ReviewDock',
          pt: 'Versão do ReviewDock',
          ru: 'Версия ReviewDock',
          tr: 'ReviewDock sürümü',
          de: 'ReviewDock-Version'
        };
        const scopePrefixByLocale = {
          en: 'Scope',
          zh: '范围',
          'zh-Hant': '範圍',
          ja: '範囲',
          ko: '범위',
          es: 'Alcance',
          fr: 'Portée',
          pt: 'Escopo',
          ru: 'Область',
          tr: 'Kapsam',
          de: 'Umfang'
        };
        let localeRevision=20;
        for (const lang of all11Locales) {
          fixture.uiLocale=lang;broadcast(++localeRevision);await tick();
          if (selectedScopeHints[lang]) {
            check(q('#cr-focus-input').title.includes(selectedScopeHints[lang]),'重点提示适用已选范围 '+lang);
          }
          check(versionEl.title.includes(versionLocaleHints[lang]) && versionEl.title.includes(fixture.pluginVersion) && versionEl.getAttribute('aria-label') === versionEl.title, '版本号提示对齐 11 语 ' + lang);
          check(document.documentElement.scrollWidth === 330, '330px 零横向溢出 ' + lang + ' (' + document.documentElement.scrollWidth + ')');
          const wrap = q('label.v3-scope-wrap');
          const prefixEl = q('.v3-scope-prefix');
          const sel = q('#cr-scope-select');
          const expectedPrefix = scopePrefixByLocale[lang];
          check(Boolean(wrap) && wrap.getAttribute('for') === 'cr-scope-select', '范围标签包裹原生下拉 ' + lang);
          check(Boolean(prefixEl) && prefixEl.textContent.trim() === expectedPrefix && prefixEl.getAttribute('aria-hidden') === 'true', '外部范围前缀文案准确且对读屏去重 ' + lang);
          check(Boolean(sel) && sel.options.length === 6 && Boolean(sel.getAttribute('aria-label')), '6 档原生范围下拉存在且具无障碍标签 ' + lang);
          check(wrap.getBoundingClientRect().right <= 330 && sel.getBoundingClientRect().right <= 330, '范围下拉框不超出 330px ' + lang);
          const optLabels = [...sel.options].map(o => o.textContent.trim());
          check(optLabels.every(lbl => lbl.length > 0 && !lbl.toLowerCase().includes(expectedPrefix.toLowerCase()) && !/[:：]/.test(lbl)), '所有 <option> 仅含简洁范围名且不重复前缀 ' + lang + ': ' + optLabels.join(', '));
          if (lang === 'en') {
            check(optLabels.join(',') === 'Auto,Uncommitted,Last commit,Branch,Full repo,Design / Plan (pre-impl)', '英文 6 档简洁范围选项文案: ' + optLabels.join(','));
            prefixEl.click();
            check(document.activeElement === sel, '点击外部前缀自然聚焦原生 <select>');
          }
          if (lang === 'zh') {
            check(optLabels.join(',') === '自动,未提交,最近提交,分支改动,全仓库,设计方案（实施前）', '中文 6 档简洁范围选项文案: ' + optLabels.join(','));
            check(q('.v3-scope-meta').textContent === '将审：全仓库源码（排除忽略与二进制文件）', '中文全仓库预览行');
            const appText = q('#app').textContent;
            check(appText.includes('最大评审轮数') && appText.includes('仅剩低优自动通过') && appText.includes('审完关闭子评审对话'), '中文折叠抽屉内策略文案完整');
          }
        }
        fixture.uiLocale='zh';broadcast(++localeRevision);await tick();
        check(versionEl.title.includes(versionLocaleHints.zh) && versionEl.textContent === 'v' + fixture.pluginVersion, '中文版本号提示与文本正确');
        fixture.uiLocale='en';broadcast(++localeRevision);await tick();
        // Missing, empty, whitespace, or bare-v pluginVersion hides badge safely without vundefined
        const savedVersion = fixture.pluginVersion;
        for (const badVersion of [undefined, null, '', '   ', 'v']) {
          fixture.pluginVersion = badVersion;
          broadcast(++localeRevision);
          await tick();
          check(versionEl.hidden && getComputedStyle(versionEl).display === 'none' && versionEl.textContent === '', '版本号缺失或非法时安全隐藏 ' + String(badVersion));
          check(!versionEl.hasAttribute('title') && !versionEl.hasAttribute('aria-label'), '隐藏时清理版本号提示属性');
          check(!/vundefined|vnull/i.test(q('#topbar').textContent), '顶栏不出现 vundefined 或 vnull');
        }
        // Leading-v version is normalized without double prefix
        fixture.pluginVersion = 'v' + savedVersion;
        broadcast(++localeRevision);
        await tick();
        check(!versionEl.hidden && versionEl.textContent === 'v' + savedVersion, '带 v 前缀版本不重复渲染 vv');
        // Extra-long version truncates cleanly inside 330px without wrapping or colliding with refresh button
        fixture.pluginVersion = '99.99.99-rc.1+very.long.build.identifier.20261203';
        broadcast(++localeRevision);
        await tick();
        const longVerRect = versionEl.getBoundingClientRect();
        const longRefreshRect = refreshEl.getBoundingClientRect();
        check(!versionEl.hidden && longVerRect.height <= 22 && longVerRect.right <= longRefreshRect.left + 1 && document.documentElement.scrollWidth === 330, '超长版本号在 330px 窄栏截断不溢出不重叠');
        fixture.pluginVersion = savedVersion;
        broadcast(++localeRevision);
        await tick();
        check(!versionEl.hidden && versionEl.textContent === 'v' + savedVersion, '恢复真实版本号显示正常');
        // Footer badge & report buttons never overflow or clip at 330px width
        const footRun = { ...run, runId: '20261202T134420145Z-very-long-id', reportDir: '/Users/dev/.orca/cr-reports/very-long-project-name-782849272ee3a942/20261202T134420145Z-very-long-id', summaryDocPath: '/Users/dev/.orca/cr-reports/very-long-project-name-782849272ee3a942/20261202T134420145Z-very-long-id/review-summary.md', coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'antigravity', handle: 'orca_session_id:chat-1', launchSurface: 'chat', specPath: '/tmp/c.md' } };
        window.nextLatestRun = footRun; document.dispatchEvent(new Event('visibilitychange')); await tick();
        const footEl = q('.run-progress-foot');
        const metaEl = q('.run-closed-meta');
        const actionsEl = q('.run-foot-actions');
        check(Boolean(footEl && metaEl && actionsEl), '底栏徽章与报告按钮存在');
        check(metaEl.textContent.includes('Active chat'), '复用原对话时显示 Active chat');
        check(actionsEl.getBoundingClientRect().right <= footEl.getBoundingClientRect().right + 1, '330px 下底栏按钮不溢出截断');
        check(metaEl.getBoundingClientRect().right <= actionsEl.getBoundingClientRect().left + 1, '330px 下复用标签不与按钮重叠');
        // Convergence circuit breaker renders warning verdict badge with tooltip in EN & ZH without overflow
        const haltedRun = { ...footRun, runId: 'run-halted-r2', clientRequestId: 'run-halted-r2-client', round: 2, maxRounds: 4, reportsComplete: true, launched: [{ ...run.launched[0], stage: 'reportReady', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2 } }, run.launched[1]], convergenceHalted: { reason: 'oscillation', previousRound: 1, previousBlocking: 2, currentBlocking: 2, files: ['src/a.ts'] } };
        window.nextLatestRun = haltedRun; document.dispatchEvent(new Event('visibilitychange')); await tick();
        const haltBadgeEn = q('.run-verdict-badge.is-warn');
        check(Boolean(haltBadgeEn) && haltBadgeEn.textContent === 'Paused · decide' && haltBadgeEn.title.includes('2') && haltBadgeEn.title.includes('src/a.ts'), '英文界面展示震荡熔断徽章与提示');
        fixture.uiLocale = 'zh'; broadcast(++localeRevision); await tick();
        const haltBadgeZh = q('.run-verdict-badge.is-warn');
        check(Boolean(haltBadgeZh) && haltBadgeZh.textContent === '已熔断 · 需裁决' && haltBadgeZh.title.includes('src/a.ts'), '中文界面展示震荡熔断徽章与提示');
        // Verify ZH simplified running card shows full-width Stop button only (NO Open session, NO Session Peek)
        const activeZhRun = { ...run, runId: 'run-zh-check', clientRequestId: 'run-zh-check-client', revision: 1 };
        window.nextLatestRun = activeZhRun; document.dispatchEvent(new Event('visibilitychange')); await tick();
        check(!act('focus-run-session') && !q('[data-session-peek-drawer]') && !q('#cr-next-setup-drawer'), '中文运行态不展示打开会话按钮、会话实况抽屉或独立下次设置抽屉');
        check(act('stop-review').textContent.trim() === '停止', '中文运行态展示紧凑 macOS 停止按钮');
        check(document.documentElement.scrollWidth <= 330, '中文运行态 330px 无横向溢出');
        window.nextRunStatus = null; window.nextLatestRun = null;
        // Settle activeZhRun cleanly to idle so options drawer & Wave 2 controls are unlocked and editable
        events['cr.runChanged']({ ...activeZhRun, revision: 2, reportsComplete: true, launched: [{ ...run.launched[0], stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }, run.launched[1]] }); await tick();
        if (!q('[data-ws-profile-source]') && act('toggle-options-drawer')) { act('toggle-options-drawer').click(); await tick(); }
        // Scope preview error classification, sanitized unknown error details, XSS safety, and 330px wrapping
        const triggerScopeRefresh = async () => {
          document.dispatchEvent(new Event('visibilitychange'));
          await tick();
          await tick();
        };
        fixture.uiLocale = 'zh'; broadcast(++localeRevision); await tick();
        // 1. Bot Home / blocked path error
        window.scopePreviewError = new Error('Project validation failed: Bot Home directories cannot be reviewed. Switch to a project workspace.');
        await triggerScopeRefresh();
        check(q('.v3-scope-meta').classList.contains('is-warn') && q('.v3-scope-meta').classList.contains('is-error'), 'Bot Home 报错展示警告错误态');
        check(q('.v3-scope-meta-text').textContent.includes('当前目录不可评审') && !q('.v3-scope-meta-text').textContent.includes('无法读取审阅范围'), 'Bot Home 报错显示精准中文提示而非吞错');
        check(!q('.scope-preview-detail') && document.documentElement.scrollWidth === 330, 'Bot Home 提示在 330px 正常换行无溢出');
        // 2. Unfocused / ambiguous workspace error
        window.scopePreviewError = new Error('Focus a target project workspace first');
        await triggerScopeRefresh();
        check(q('.v3-scope-meta-text').textContent.includes('请先在 Orca 中聚焦一个具体项目工作区') && !q('.v3-scope-meta-text').textContent.includes('无法读取审阅范围'), '未聚焦工作区显示精准中文提示');
        // 3. Remote workspace error
        window.scopePreviewError = new Error('Please select a local project workspace');
        await triggerScopeRefresh();
        check(q('.v3-scope-meta-text').textContent.includes('仅支持本地项目工作区') && !q('.v3-scope-meta-text').textContent.includes('无法读取审阅范围'), '远端工作区显示精准中文提示');
        // 4. Unknown runtime/git error: keeps scopeReadFailed + appends sanitized, truncated, XSS-escaped detail & title
        const longUnbroken = 'fatal: <img src=x onerror="window.__scopeXss=1"> ' + 'segment/'.repeat(30);
        window.scopePreviewError = new Error('Project validation failed: Error: ' + longUnbroken);
        await triggerScopeRefresh();
        check(q('.v3-scope-meta-text').textContent.includes('无法读取审阅范围'), '未知错误保留兜底主文案');
        const detailEl = q('.scope-preview-detail');
        check(Boolean(detailEl), '未知错误展示副文详情不黑盒吞错');
        check(detailEl.textContent.startsWith('fatal: <img src=x') && !detailEl.textContent.includes('Project validation failed'), '未知错误清洗重复前缀并保留原始原因');
        check(detailEl.textContent.length <= 160 && detailEl.textContent.endsWith('…'), '超长错误消息截断在 160 字符以内');
        check(!window.__scopeXss && !q('.v3-scope-meta img'), '未知错误副文严格 HTML 转义无 XSS');
        check(q('.v3-scope-meta').title.includes('无法读取审阅范围') && q('.v3-scope-meta').title.includes('fatal: <img src=x'), 'title tooltip 完整携带主文案与清洗后详情');
        check(document.documentElement.scrollWidth === 330, '超长无空格错误详情在 330px 侧栏正常换行零横向溢出');
        // Switch locale to EN while error is active -> localized label updates cleanly
        fixture.uiLocale = 'en'; broadcast(++localeRevision); await tick();
        check(q('.v3-scope-meta-text').textContent.includes('Could not read the review scope') && q('.scope-preview-detail').textContent.startsWith('fatal: <img src=x'), '切换英文后未知错误主文案跟随本地化且保留详情');
        // Bot Home error in EN
        window.scopePreviewError = new Error('Project validation failed: Target lies inside an internal directory. Switch to a project workspace.');
        await triggerScopeRefresh();
        check(q('.v3-scope-meta-text').textContent.includes('cannot be reviewed') && !q('.v3-scope-meta-text').textContent.includes('Could not read the review scope'), '英文内部目录报错显示精准分类提示');
        // Recover cleanly when error clears
        window.scopePreviewError = null;
        await triggerScopeRefresh();
        check(!q('.v3-scope-meta').classList.contains('is-error') && !q('.scope-preview-detail'), '恢复正常后清除错误态');

        // Wave 2: Workspace Profile inside Options Drawer (global / repo-inherited / workspace + RPC), per-worktree focus sync/debounce/IME guard, 3-way Auto-fix & 6-state fixPlanPreview
        const waitMs = ms => new Promise(ok => setTimeout(ok, ms));
        // 1. Workspace Profile 3 states + RPC actions inside #cr-options-drawer
        fixture.uiLocale = 'en';
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'Project Alpha', source: 'global', hasOverride: false, focus: '' };
        broadcast(++localeRevision); await tick();
        check(q('[data-ws-profile-source]').dataset.wsProfileSource === 'global' && q('.ws-profile-badge').textContent === 'Global default' && !act('save-workspace-global') && !act('reset-workspace-profile'), 'global 来源展示全局默认徽章且隐藏双操作按钮');
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'Project Alpha', source: 'repo-inherited', hasOverride: false, focus: '' };
        broadcast(++localeRevision); await tick();
        check(q('[data-ws-profile-source]').dataset.wsProfileSource === 'repo-inherited' && q('.ws-profile-badge').textContent === 'Repo inherited' && Boolean(act('save-workspace-global')) && Boolean(act('reset-workspace-profile')), 'repo-inherited 来源展示继承同仓徽章与双操作按钮');
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'very-long-workspace-name-for-330px-narrow-sidebar-truncation', source: 'workspace', hasOverride: true, focus: 'Check auth token expiry' };
        broadcast(++localeRevision); await tick();
        check(q('[data-ws-profile-source]').dataset.wsProfileSource === 'workspace' && q('.ws-profile-badge').textContent === 'Workspace' && q('#cr-focus-input').value === 'Check auth token expiry' && document.documentElement.scrollWidth === 330, 'workspace 来源展示独立设置徽章、同步工作区焦点且超长名称在 330px 零横向溢出');
        // Click Set global -> cr.saveWorkspaceAsGlobalDefault
        act('save-workspace-global').click(); await tick();
        check(latest('cr.saveWorkspaceAsGlobalDefault').input.expectedRevision === localeRevision, '点击设为全局默认调用 cr.saveWorkspaceAsGlobalDefault 并携带 expectedRevision');
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'Project Alpha', source: 'global', hasOverride: false, focus: 'Check auth token expiry' };
        fixture.revision = ++localeRevision;
        pending['cr.saveWorkspaceAsGlobalDefault'].ok(copy(fixture)); await tick();
        check(q('[data-ws-profile-source]').dataset.wsProfileSource === 'global' && q('#toast').textContent.includes('Saved current workspace settings as global default'), '设为全局默认回执更新状态并弹反馈');
        // Click Reset default -> cr.resetWorkspaceProfile({ scope: 'global' })
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'Project Alpha', source: 'workspace', hasOverride: true, focus: 'Temp focus to reset' };
        broadcast(++localeRevision); await tick();
        q('[data-action="reset-workspace-profile"][data-reset-scope="global"]').click(); await tick();
        const resetWsCall = latest('cr.resetWorkspaceProfile').input;
        check(resetWsCall.scope === 'global' && resetWsCall.expectedRevision === localeRevision, '点击恢复全局默认调用 cr.resetWorkspaceProfile(scope=global)');
        fixture.workspaceProfile = { workspaceKey: 'ws:alpha', displayName: 'Project Alpha', source: 'global', hasOverride: false, focus: '' };
        fixture.revision = ++localeRevision;
        pending['cr.resetWorkspaceProfile'].ok(copy(fixture)); await tick();
        check(q('[data-ws-profile-source]').dataset.wsProfileSource === 'global' && q('#cr-focus-input').value === '' && q('#toast').textContent.includes('Reset workspace to global default'), '恢复全局默认清空独立焦点并弹反馈');

        // 2. Per-worktree focus cross-switch sync, IME composition guard, 450ms debounce & focusout flush
        const focusEl = q('#cr-focus-input');
        focusEl.focus();
        const focusSaveCount0 = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        fixture.workspaceProfile = { workspaceKey: 'ws:beta', displayName: 'Project Beta', source: 'workspace', hasOverride: true, focus: 'Beta persisted focus' };
        broadcast(++localeRevision); await tick();
        check(q('#cr-focus-input').value === 'Beta persisted focus' && calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSaveCount0, '聚焦输入框时切换工作区立刻同步新工作区焦点且不误写回旧工作区');
        // IME composing must NEVER fire cr.setWorkspaceFocus even after debounce window
        const focusEl2 = q('#cr-focus-input');
        focusEl2.focus();
        focusEl2.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '测' }));
        focusEl2.value = '测试拼音组合中';
        focusEl2.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        await waitMs(520);
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSaveCount0, 'IME 组合输入期间超过防抖阈值仍绝不触发 cr.setWorkspaceFocus');
        // Composition end + 450ms debounce persists focus
        focusEl2.value = 'Beta security audit';
        focusEl2.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await waitMs(520);
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSaveCount0 + 1, 'IME 结束且经过 450ms 防抖后自动调用 cr.setWorkspaceFocus');
        check(latest('cr.setWorkspaceFocus').input.focus === 'Beta security audit' && latest('cr.setWorkspaceFocus').input.expectedRevision === localeRevision, '防抖保存携带最新焦点与 expectedRevision');
        fixture.workspaceProfile = { ...fixture.workspaceProfile, focus: 'Beta security audit' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture)); await tick();
        // Normal input + immediate focusout flushes without waiting for debounce
        focusEl2.value = 'Beta blur save';
        focusEl2.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusEl2.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSaveCount0 + 2 && latest('cr.setWorkspaceFocus').input.focus === 'Beta blur save', '失焦 focusout 立即落盘最新焦点');
        fixture.workspaceProfile = { ...fixture.workspaceProfile, focus: 'Beta blur save' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture)); await tick();

        // 3. 3-way Auto-fix segmented control & 6-state fixPlan preview
        window.nonGitFullRepo = false;
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.config.reviewers = ['codex', 'antigravity'];
        broadcast(++localeRevision); await tick();
        const fixPlanBox = () => q('#cr-fix-plan-preview-slot [data-fix-plan-executor]');
        check(q('[data-action="set-fix-mode"][data-fix-mode="off"]').getAttribute('aria-checked') === 'true', '自动修复当前为关闭态');
        check(fixPlanBox().dataset.fixPlanExecutor === 'none' && fixPlanBox().dataset.fixPlanReason === 'policy-off', 'fixPlanPreview 态 6：policy-off 展示只读态');
        // Switch to This session (origin)
        window.nextFixPlanPreview = { executor: 'origin', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true };
        q('[data-action="set-fix-mode"][data-fix-mode="origin"]').click(); await tick();
        check(latest('cr.setReviewPolicy').input.autoFixAndReReview === true && latest('cr.setReviewPolicy').input.allowDirectFixAndReReview === true && latest('cr.setReviewPolicy').input.fixWithReviewer === false, '切换当前会话修复同步发送策略字段');
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.revision = ++localeRevision;
        pending['cr.setReviewPolicy'].ok(copy(fixture)); await tick(); await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="origin"]').getAttribute('aria-checked') === 'true' && fixPlanBox().dataset.fixPlanExecutor === 'origin', 'fixPlanPreview 态 1：origin 由当前原对话修复');
        // Switch to Reviewers (reviewer) -> State 2: proposer-owned sequential self-fix (>= 2 reviewers)
        window.nextFixPlanPreview = { executor: 'reviewer', reviewerFixMode: 'proposer-sequential', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true };
        q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').click(); await tick();
        check(latest('cr.setReviewPolicy').input.fixWithReviewer === true, '切换评审代理修复发送 fixWithReviewer=true');
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.revision = ++localeRevision;
        pending['cr.setReviewPolicy'].ok(copy(fixture)); await tick(); await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').getAttribute('aria-checked') === 'true' && fixPlanBox().dataset.fixPlanExecutor === 'reviewer' && fixPlanBox().dataset.fixPlanReason === 'ok', 'fixPlanPreview 态 2：多评审员并行只读审计 + 顺序各自修复');
        // State 3: single-reviewer self-fix warning
        fixture.config.reviewers = ['antigravity'];
        window.nextFixPlanPreview = { executor: 'reviewer', agent: 'antigravity', reviewerFixMode: 'single-self-fix', reason: 'single-reviewer-direct', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false };
        broadcast(++localeRevision); await tick(); await tick();
        check(fixPlanBox().dataset.fixPlanExecutor === 'reviewer' && fixPlanBox().dataset.fixPlanReason === 'single-reviewer-direct' && Boolean(q('.role-flow-warn')), 'fixPlanPreview 态 3：单评审槽位提示无独立复核');
        // Backward compatibility: historical reviewer-fix-needs-peer preview
        window.nextFixPlanPreview = { executor: 'none', reason: 'reviewer-fix-needs-peer', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false };
        await triggerScopeRefresh();
        check(fixPlanBox().dataset.fixPlanExecutor === 'none' && fixPlanBox().dataset.fixPlanReason === 'reviewer-fix-needs-peer' && Boolean(q('.role-flow-warn')), 'fixPlanPreview 兼容态：历史 reviewer-fix-needs-peer 记录仍可正常渲染');
        // State 4: no-origin-session warning
        fixture.config.reviewPolicy.fixWithReviewer = false;
        window.nextFixPlanPreview = { executor: 'none', reason: 'no-origin-session', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false };
        broadcast(++localeRevision); await tick(); await tick();
        check(fixPlanBox().dataset.fixPlanExecutor === 'none' && fixPlanBox().dataset.fixPlanReason === 'no-origin-session' && Boolean(q('.role-flow-warn')), 'fixPlanPreview 态 4：无原对话降级只读警告态');
        // State 5: non-git warning
        window.nextFixPlanPreview = { executor: 'none', reason: 'non-git', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false };
        await triggerScopeRefresh();
        check(fixPlanBox().dataset.fixPlanExecutor === 'none' && fixPlanBox().dataset.fixPlanReason === 'non-git' && Boolean(q('.role-flow-warn')), 'fixPlanPreview 态 5：非 Git 目录降级只读警告态');

        // 4. All 11 locales 330px zero-horizontal-overflow check with Options Drawer + Role Flow warning visible
        fixture.workspaceProfile = { workspaceKey: 'ws:beta', displayName: 'long-project-name-check-330px', source: 'workspace', hasOverride: true, focus: 'Beta blur save' };
        for (const lang of all11Locales) {
          fixture.uiLocale = lang;
          broadcast(++localeRevision); await tick(); await tick();
          check(document.documentElement.scrollWidth === 330, 'Wave 2 完整 UI 在 330px 零横向溢出 ' + lang + ' (' + document.documentElement.scrollWidth + ')');
        }
        window.nextFixPlanPreview = null;

        // Max rounds stepper: panel caps at 5 (config validation still allows up to 20); legacy >5 values display and can decrease but never increase
        fixture.config.reviewPolicy.maxRounds = 5;
        broadcast(++localeRevision); await tick();
        check(q('[data-delta="1"]').disabled && !q('[data-delta="-1"]').disabled, '轮数 5 时步进加号禁用、减号可用');
        fixture.config.reviewPolicy.maxRounds = 8;
        broadcast(++localeRevision); await tick();
        check(q('.stepper-val').textContent.trim().startsWith('8') && q('[data-delta="1"]').disabled, '旧配置值 8 照常显示且加号仍禁用');
        q('[data-delta="-1"]').click(); await tick();
        check(latest('cr.setReviewPolicy').input.maxRounds === 7, '旧值 8 可减小为 7');
        fixture.config.reviewPolicy.maxRounds = 7;
        fixture.revision = ++localeRevision;
        pending['cr.setReviewPolicy'].ok(copy(fixture)); await tick();
        fixture.config.reviewPolicy.maxRounds = 3;
        broadcast(++localeRevision); await tick();

        // Preset apply result via compact <select>: summary + expandable per-agent detail; skipped agents highlight warn color + Re-apply button.
        fixture.uiLocale = 'en';
        broadcast(++localeRevision); await tick();
        const presetSel = q('#cr-preset-select');
        presetSel.value = 'fast';
        presetSel.dispatchEvent(new Event('change', { bubbles: true })); await tick();
        check(latest('cr.applyPreset').input.preset === 'fast', '切换预设下拉发起 cr.applyPreset');
        pending['cr.applyPreset'].ok({
          snapshot: copy(fixture),
          result: {
            preset: 'fast', changed: 4, unchanged: 3, skipped: 1,
            agents: [
              { agent: 'codex', status: 'changed', from: 'gpt-6.2-astra', to: 'gpt-6.2-sol' },
              { agent: 'devin', status: 'changed', from: 'claude-fable-5-2-high', to: 'claude-sonnet-5-5-medium' },
              { agent: 'antigravity', status: 'changed', from: 'gemini-4-neon', to: 'gemini-4-carbon' },
              { agent: 'claude', status: 'changed', from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' },
              { agent: 'pi', status: 'unchanged', to: 'default' },
              { agent: 'mimo-code', status: 'skipped' },
              { agent: 'cursor', status: 'unchanged', to: 'auto' },
              { agent: 'opencode', status: 'unchanged', to: 'default' }
            ]
          }
        }); await tick();
        check(q('.preset-apply-result') && q('.preset-apply-result').classList.contains('is-warn'), '套用结果显示且存在跳过时高亮警告色');
        check(all('.preset-apply-line').length === 8, '逐代理明细展示 8 个代理');
        check(q('.preset-apply-result summary').textContent.includes('4 changed') && q('.preset-apply-result summary').textContent.includes('1 skipped'), '套用结果汇总计数正确');
        check(q('.preset-apply-line').textContent.includes('gpt-6.2-astra') && all('.preset-apply-line')[5].textContent.includes('skipped'), '明细行展示变更来源与跳过原因');
        check(document.documentElement.scrollWidth === 330, '套用结果行 330px 无横向溢出');

        // Wave 3 (L1 + L3 + L4): expectedWorkspaceKey binding, workspace switch with different reviewScope enables Start Review,
        // IME reset on workspace switch, focus conflict & transient failure bounded retry, and in-flight focus await before runReview.
        fixture.uiLocale = 'en';
        fixture.config.reviewers = ['codex'];
        fixture.config.reviewPolicy.reviewScope = 'uncommitted';
        fixture.workspaceProfile = { workspaceKey: 'ws:beta', displayName: 'Project Beta', source: 'workspace', hasOverride: true, focus: 'Beta blur save' };
        broadcast(++localeRevision); await tick(); await tick();
        // L1: workspace-scoped writes carry expectedWorkspaceKey
        act('allow-pass').click(); await tick();
        check(latest('cr.setReviewPolicy').input.expectedWorkspaceKey === 'ws:beta', 'L1：工作区配置写请求自动携带 expectedWorkspaceKey');
        fixture.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh = true;
        fixture.revision = ++localeRevision;
        pending['cr.setReviewPolicy'].ok(copy(fixture)); await tick();

        // L3 + L4 (IME reset): switch via workspace.changed while composing in ws:beta -> gamma has reviewScope='full-repo'
        const focusBeta = q('#cr-focus-input');
        focusBeta.focus();
        focusBeta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '旧' }));
        focusBeta.value = '旧工作区未完成拼音';
        focusBeta.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        const focusCallsBeforeSwitch = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.workspaceProfile = { workspaceKey: 'ws:gamma', displayName: 'Project Gamma', source: 'workspace', hasOverride: true, focus: 'Gamma focus' };
        fixture.revision = ++localeRevision;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:gamma', displayName: 'Project Gamma', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(q('#cr-focus-input').value === 'Gamma focus', 'L4：IME 组合态切换工作区也无条件重置为新工作区焦点');
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusCallsBeforeSwitch, 'L1/L4：工作区切换后不向新工作区误写旧焦点');
        check(q('#cr-scope-select').value === 'full-repo' && q('.v3-scope-meta').textContent.includes('Full repository source'), 'L3：切至不同 reviewScope 的工作区后自动刷新对应范围预览');
        check(!act('run-review').disabled, 'L3：切至不同 reviewScope 的工作区后发起评审按钮立即可用');

        // L4a: focus save conflict triggers one cr.getState refresh and NEVER loops infinitely
        const focusGamma = q('#cr-focus-input');
        focusGamma.focus();
        focusGamma.value = 'Gamma conflict text';
        focusGamma.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusGamma.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        const focusCallsAfterConflict = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        const getStateCallsBeforeConflict = calls.filter(c => c.method === 'cr.getState').length;
        check(focusCallsAfterConflict === focusCallsBeforeSwitch + 1 && latest('cr.setWorkspaceFocus').input.expectedWorkspaceKey === 'ws:gamma', 'L1/L4：focus 保存携带 expectedWorkspaceKey');
        fixture.revision = ++localeRevision;
        fixture.workspaceProfile = { workspaceKey: 'ws:gamma', displayName: 'Project Gamma', source: 'workspace', hasOverride: true, focus: 'Gamma server focus' };
        pending['cr.setWorkspaceFocus'].no(new Error('WORKSPACE_CHANGED: Active workspace changed. Refresh and retry.'));
        await waitMs(1050);
        check(calls.filter(c => c.method === 'cr.getState').length > getStateCallsBeforeConflict, 'L4：focus 保存遇冲突时自动刷新 cr.getState');
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusCallsAfterConflict, 'L4：focus 保存遇冲突后停止重试，绝不死循环');

        // L4b: transient non-conflict focus save failure retries at most once, then stops
        const focusGamma2 = q('#cr-focus-input');
        focusGamma2.focus();
        focusGamma2.value = 'Gamma transient fail';
        focusGamma2.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusGamma2.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        const failCount1 = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        pending['cr.setWorkspaceFocus'].no(new Error('transient disk busy'));
        await waitMs(520);
        const failCount2 = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        check(failCount2 === failCount1 + 1, 'L4：普通失败允许有界重试 1 次');
        pending['cr.setWorkspaceFocus'].no(new Error('transient disk busy again'));
        await waitMs(650);
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === failCount2, 'L4：达到 1 次重试上限后彻底停止，不再循环');

        // L4c: clicking Start Review while cr.setWorkspaceFocus is in flight awaits focus save & submits updated revision
        const focusGamma3 = q('#cr-focus-input');
        focusGamma3.focus();
        focusGamma3.value = 'Gamma launch focus';
        focusGamma3.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusGamma3.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        const runCallsBeforeLaunch = calls.filter(c => c.method === 'cr.runReview').length;
        act('run-review').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeLaunch, 'L4：点击发起评审时存在在途 focus 保存，先等待保存落盘');
        fixture.workspaceProfile = { workspaceKey: 'ws:gamma', displayName: 'Project Gamma', source: 'workspace', hasOverride: true, focus: 'Gamma launch focus' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeLaunch + 1, 'L4：在途 focus 保存完成后自动继续发起评审');
        check(latest('cr.runReview').input.expectedRevision === localeRevision && latest('cr.runReview').input.focus === 'Gamma launch focus', 'L4：发起评审携带保存后的最新 revision，避免首次点击报 revision 冲突');
        check(latest('cr.runReview').input.expectedBotWorkspaceId === null, 'R3-M01: direct project launches explicitly exclude Bot coordinators');
        pending['cr.runReview'].ok({ ...run, clientRequestId: latest('cr.runReview').input.clientRequestId, runId: 'run-gamma-1', revision: 1, reviewScope: 'full-repo', reportsComplete: true, launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
        await tick();
        act('clear-run').click(); await tick();

        // M01 path 1: workspace switches while Start Review is awaiting in-flight cr.setWorkspaceFocus -> MUST abort launch and never target ws:delta
        const focusM01a = q('#cr-focus-input');
        focusM01a.focus();
        focusM01a.value = 'Gamma switching focus';
        focusM01a.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusM01a.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        const runCallsBeforeM01Switch = calls.filter(c => c.method === 'cr.runReview').length;
        act('run-review').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeM01Switch, 'M01(1)：点击发起评审后先等待在途 focus 保存');
        const oldGammaSnap = copy(fixture);
        oldGammaSnap.workspaceProfile = { workspaceKey: 'ws:gamma', displayName: 'Project Gamma', source: 'workspace', hasOverride: true, focus: 'Gamma switching focus' };
        oldGammaSnap.revision = ++localeRevision;
        fixture.workspaceProfile = { workspaceKey: 'ws:delta', displayName: 'Project Delta', source: 'workspace', hasOverride: true, focus: 'Delta clean focus' };
        fixture.revision = ++localeRevision;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:delta', displayName: 'Project Delta', branch: 'main' } });
        await tick(); await tick();
        pending['cr.setWorkspaceFocus'].ok(oldGammaSnap);
        await tick(); await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeM01Switch, 'M01(1)：等待在途 focus 保存期间切至 ws:delta 时必须中止启动，绝不向新工作区误发起评审');
        check(!act('run-review').disabled && q('#cr-focus-input').value === 'Delta clean focus', 'M01(1)：中止启动后按钮恢复可用且新工作区 focus 未被污染');

        // M01 path 2: same workspace ws:delta — user edits focus to "final instructions" while older "first draft" save is in-flight, then clicks Start Review
        const focusM01b = q('#cr-focus-input');
        focusM01b.focus();
        focusM01b.value = 'first draft';
        focusM01b.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusM01b.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        focusM01b.focus();
        focusM01b.value = 'final instructions';
        focusM01b.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        const runCallsBeforeM01Edit = calls.filter(c => c.method === 'cr.runReview').length;
        act('run-review').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeM01Edit, 'M01(2)：在途旧稿保存完成前先等待');
        fixture.workspaceProfile = { workspaceKey: 'ws:delta', displayName: 'Project Delta', source: 'workspace', hasOverride: true, focus: 'first draft' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeM01Edit + 1, 'M01(2)：同工作区旧稿保存完成后自动继续发起评审');
        check(
          latest('cr.runReview').input.expectedRevision === localeRevision &&
          latest('cr.runReview').input.focus === 'final instructions',
          'M01(2)：发起评审携带最新 revision 且保留用户最新输入的 final instructions（不被旧稿 first draft 覆写）'
        );
        check(q('#cr-focus-input').value === 'final instructions', 'M01(2)：输入框同样保持最新输入的 final instructions');
        const deltaReqId = latest('cr.runReview').input.clientRequestId;
        pending['cr.runReview'].ok({ ...run, clientRequestId: deltaReqId, runId: 'run-delta-1', revision: 1, reviewScope: 'full-repo', reportsComplete: true, launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady' }] });
        await tick();

        // R3-01: Workspace A has a completed run with an undoable patch; B has NO run.
        // Start Review on A while focus save is in-flight -> switch to B -> B's cr.getLatestRun returns null FIRST -> A's focus save settles ->
        // launch aborts cleanly, A's run & undo button are cleared, B consumes its own empty state and can NEVER issue cr.revertFixPatch for A.
        const deltaUndoRun = {
          ...run,
          clientRequestId: deltaReqId,
          runId: 'run-delta-1',
          revision: 6,
          reviewScope: 'full-repo',
          reportsComplete: true,
          allowDirectFixAndReReview: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: text }, findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } }
          ],
          fixHandoff: {
            mode: 'singleAgentDirectFix',
            fixer: 'codex',
            queue: [
              { agent: 'codex', phase: 'fixed', startedAt: Date.now() - 8000, completedAt: Date.now() - 2000, reportPath: '/tmp/reports/delta/fix-summary-codex.md', patchPath: '/tmp/reports/delta/fix-codex.patch', changedFiles: ['src/delta-only.ts'], patchLines: 8 }
            ],
            reReviewers: ['codex'],
            phase: 'fixed',
            startedAt: Date.now() - 8000,
            completedAt: Date.now() - 2000,
            reportPath: '/tmp/reports/delta/fix-summary-codex.md'
          }
        };
        events['cr.runChanged'](deltaUndoRun);
        await tick();
        check(Boolean(act('revert-fix-patch')), 'R3-01 前置：ws:delta 展示可撤销补丁按钮');
        const focusR301 = q('#cr-focus-input');
        focusR301.focus();
        focusR301.value = 'Delta focus in flight before switch';
        focusR301.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusR301.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        const runCallsBeforeR301 = calls.filter(c => c.method === 'cr.runReview').length;
        const latestRunCallsBeforeR301 = calls.filter(c => c.method === 'cr.getLatestRun').length;
        act('run-review').click();
        await tick();
        const staleDeltaSnap = copy(fixture);
        staleDeltaSnap.workspaceProfile = { workspaceKey: 'ws:delta', displayName: 'Project Delta', source: 'workspace', hasOverride: true, focus: 'Delta focus in flight before switch' };
        staleDeltaSnap.revision = ++localeRevision;
        window.nextLatestRun = null;
        fixture.workspaceProfile = { workspaceKey: 'ws:epsilon', displayName: 'Project Epsilon', source: 'workspace', hasOverride: true, focus: 'Epsilon clean focus' };
        fixture.revision = ++localeRevision;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:epsilon', displayName: 'Project Epsilon', branch: 'main' } });
        await tick(); await tick();
        // Now resolve A's in-flight focus save AFTER B's initial cr.getLatestRun(null) already resolved while launching=true
        pending['cr.setWorkspaceFocus'].ok(staleDeltaSnap);
        await tick(); await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeR301, 'R3-01：切至 ws:epsilon 后中止启动，绝不向 B 发起评审');
        check(!act('revert-fix-patch') && !q('.run-progress'), 'R3-01：取消 A 启动后立即清理 A 的旧运行卡片与补丁撤销按钮，B 无法操作 A 的补丁');
        check(calls.filter(c => c.method === 'cr.getLatestRun').length >= latestRunCallsBeforeR301 + 2, 'R3-01：启动取消后再次触发 restoreWorkspace 消费 B 的最新运行状态');
        check(!act('run-review').disabled && q('#cr-focus-input').value === 'Epsilon clean focus', 'R3-01：ws:epsilon 按钮可用且焦点准确');

        // R3-02: Submit draft-1 -> change to draft-2 -> click Start Review -> type draft-3 BEFORE draft-1 save settles ->
        // cr.runReview uses frozen draft-2, input preserves draft-3 (never reverted to draft-2), and debounce persists draft-3.
        const focusR302 = q('#cr-focus-input');
        focusR302.focus();
        focusR302.value = 'draft-1';
        focusR302.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusR302.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await tick();
        focusR302.focus();
        focusR302.value = 'draft-2';
        focusR302.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        const runCallsBeforeR302 = calls.filter(c => c.method === 'cr.runReview').length;
        act('run-review').click();
        await tick();
        // User continues editing after clicking Start while draft-1 save is still in flight
        focusR302.focus();
        focusR302.value = 'draft-3';
        focusR302.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
        focusR302.blur();
        fixture.workspaceProfile = { workspaceKey: 'ws:epsilon', displayName: 'Project Epsilon', source: 'workspace', hasOverride: true, focus: 'draft-1' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeR302 + 1, 'R3-02：draft-1 保存完成后正常发起本轮评审');
        check(latest('cr.runReview').input.focus === 'draft-2', 'R3-02：本轮评审携带点击时冻结的 draft-2');
        check(q('#cr-focus-input').value === 'draft-3', 'R3-02：等待保存期间绝不把输入框回写为 draft-2，完整保留点击后输入的 draft-3');
        // Simulate launch completion + backend materialization broadcast carrying draft-2
        pending['cr.runReview'].ok({ ...run, clientRequestId: latest('cr.runReview').input.clientRequestId, runId: 'run-epsilon-1', revision: 1, reviewScope: 'full-repo', reportsComplete: true, launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
        fixture.workspaceProfile = { workspaceKey: 'ws:epsilon', displayName: 'Project Epsilon', source: 'workspace', hasOverride: true, focus: 'draft-2' };
        broadcast(++localeRevision);
        await tick();
        check(q('#cr-focus-input').value === 'draft-3', 'R3-02：启动结束及服务端广播 draft-2 后仍保留未保存的 draft-3');
        const focusSavesBeforeDebounce = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        await waitMs(520);
        check(
          calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSavesBeforeDebounce + 1 &&
          latest('cr.setWorkspaceFocus').input.focus === 'draft-3' &&
          latest('cr.setWorkspaceFocus').input.expectedRevision === localeRevision,
          'R3-02：防抖窗口到期后自动使用最新 revision 保存第三稿 draft-3'
        );
        fixture.workspaceProfile = { workspaceKey: 'ws:epsilon', displayName: 'Project Epsilon', source: 'workspace', hasOverride: true, focus: 'draft-3' };
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick();
        act('clear-run').click(); await tick();

        // 运行成功时磁盘仍是旧稿。面板须单独保存点击稿。
        const finalFocus = q('#cr-focus-input');
        finalFocus.focus();
        finalFocus.value = '待保存的最终稿';
        finalFocus.dispatchEvent(new InputEvent('input', { bubbles: true }));
        act('run-review').click();
        await tick();
        const finalRequest = latest('cr.runReview').input;
        check(finalRequest.focus === finalFocus.value, '启动请求使用最终稿');
        pending['cr.runReview'].ok({ ...run, clientRequestId: finalRequest.clientRequestId, reportsComplete: true,
          launched: [{ ...run.launched[0], status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
        await tick();
        const savedDraft = latest('cr.setWorkspaceFocus').input;
        check(savedDraft.focus === '待保存的最终稿' && savedDraft.expectedWorkspaceKey === 'ws:epsilon', '运行成功后仍保存未确认的最终稿');
        fixture.workspaceProfile.focus = savedDraft.focus;
        fixture.revision = ++localeRevision;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick();
        act('clear-run').click();
        await tick();

        // 切区后才到达的旧启动失败回执不能将新工作区置于查询状态。
        act('run-review').click();
        await tick();
        const statusBeforeSwitch = calls.filter(c => c.method === 'cr.getRunStatus').length;
        fixture.workspaceProfile = { workspaceKey: 'ws:zeta', source: 'global', hasOverride: false, focus: '' };
        fixture.revision = ++localeRevision;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:zeta' } });
        await tick();
        pending['cr.runReview'].no(Object.assign(new Error('旧工作区的请求被拒绝'), { code: 'action_failed' }));
        await tick(); await tick();
        check(calls.filter(c => c.method === 'cr.getRunStatus').length === statusBeforeSwitch, '忽略旧回执，不查询空请求标识');
        check(!act('run-review').disabled && act('run-review').textContent.includes('Start Review'), '新工作区可立即启动评审');

        check(errors.length===0,errors.join('|'));check(document.documentElement.scrollWidth===330,'最终宽度');
      }
      scenario().then(()=>parent.postMessage('通过','*'),e=>parent.postMessage(e.message+' '+e.stack,'*'));
    </script>`
  runPanelInChromium(t, scenario)
})

function checkWorkspaceFocus(t: ChromiumTestContext | undefined, source: 'workspace' | 'global', steps: string): void {
  runPanelInChromium(t, `<script>
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const act = action => document.querySelector('[data-action="' + action + '"]');
    const focusInput = () => document.querySelector('#cr-focus-input');
    const requests = method => calls.filter(call => call.method === method).map(call => call.input);
    function check(value, message) { if (!value) throw Error(message) }
    function publishProfile(source, focus) {
      fixture.workspaceProfile = { workspaceKey: 'ws:a', displayName: 'A', source, hasOverride: source === 'workspace', focus };
      fixture.revision++;
      events['cr.stateChanged'](copy(fixture));
    }
    function editFocus(text) {
      const input = focusInput();
      input.focus();
      input.value = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      input.blur();
    }
    async function scenario() {
      await wait(0);
      fixture.config.reviewers = ['codex'];
      publishProfile('${source}', '${source === 'workspace' ? '已保存的重点' : ''}');
      await wait(0);
      ${steps}
      check(errors.length === 0, errors.join('|'));
    }
    scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
  </script>`)
}

test('R3-M03: continuous focus edits at the drain limit block a scope change', (t?: ChromiumTestContext) => {
  checkWorkspaceFocus(t, 'workspace', `
    editFocus('draft 1');
    const sel = document.querySelector('#cr-scope-select');
    sel.value = 'conversation';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    for (let n = 1; n <= 12; n++) {
      check(requests('cr.setWorkspaceFocus').at(-1)?.focus === 'draft ' + n, 'Expected an in-flight save for draft ' + n);
      editFocus('draft ' + (n + 1));
      fixture.workspaceProfile.focus = 'draft ' + n;
      fixture.revision++;
      pending['cr.setWorkspaceFocus'].ok(copy(fixture));
      await wait(0);
    }
    check(!requests('cr.setReviewPolicy').length && focusInput().value === 'draft 13', 'Keep the unsaved draft and original scope');
    check(document.querySelector('#toast.is-error.is-visible'), 'Report the unfinished save');
  `)
})

test('L-1: unsaveable focus (null workspaceKey) and >4000-char truncated focus never deadlock scope switch', (t?: ChromiumTestContext) => {
  checkWorkspaceFocus(t, 'global', `
    fixture.workspaceProfile = { workspaceKey: null, displayName: null, source: 'global', hasOverride: false, focus: '' };
    fixture.revision++;
    events['cr.stateChanged'](copy(fixture));
    await wait(0);

    editFocus('unsaved local focus without workspaceKey');
    const setScope = (val) => {
      const sel = document.querySelector('#cr-scope-select');
      sel.value = val;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setScope('conversation');
    await wait(0);
    check(requests('cr.setWorkspaceFocus').length === 0, 'Must not attempt cr.setWorkspaceFocus when workspaceKey is null');
    check(requests('cr.setReviewPolicy').length === 1 && requests('cr.setReviewPolicy')[0].reviewScope === 'conversation', 'Scope switch proceeds when workspaceKey is null');
    check(!document.querySelector('#toast.is-error.is-visible'), 'No false save-failed error toast when workspaceKey is null');

    fixture.config.reviewPolicy.reviewScope = 'conversation';
    fixture.revision++;
    pending['cr.setReviewPolicy'].ok(copy(fixture));
    await wait(0);
    check(document.querySelector('#cr-scope-select').value === 'conversation', 'Conversation scope active');
    check(focusInput().value === 'unsaved local focus without workspaceKey', 'Local focus text preserved across scope switch');

    publishProfile('workspace', '');
    await wait(0);
    const overlong = 'x'.repeat(4500);
    const truncated = 'x'.repeat(4000);
    editFocus(overlong);
    setScope('auto');
    await wait(0);
    check(requests('cr.setWorkspaceFocus').length === 1, 'Overlong focus sends a single save request');
    check(requests('cr.setWorkspaceFocus')[0].focus === truncated, 'Overlong focus normalized to 4000 chars before save');

    fixture.workspaceProfile.focus = truncated;
    fixture.revision++;
    pending['cr.setWorkspaceFocus'].ok(copy(fixture));
    await wait(0);
    check(requests('cr.setWorkspaceFocus').length === 1, 'Server-truncated 4000-char focus does not retry 12 times');
    check(requests('cr.setReviewPolicy').length === 2 && requests('cr.setReviewPolicy')[1].reviewScope === 'auto', 'Scope switch proceeds cleanly after 4000-char save');

    fixture.config.reviewPolicy.reviewScope = 'auto';
    fixture.revision++;
    pending['cr.setReviewPolicy'].ok(copy(fixture));
    await wait(0);
    check(document.querySelector('#cr-scope-select').value === 'auto', 'Auto scope active');
    check(!document.querySelector('#toast.is-error.is-visible'), 'No error toast after truncated focus save');
  `)
})

test('启动被拒绝后保留同一工作区的显式重置', (t?: ChromiumTestContext) => {
  checkWorkspaceFocus(t, 'workspace', `
    editFocus('第一稿');
    await wait(0);
    check(requests('cr.setWorkspaceFocus')[0]?.focus === '第一稿', '第一稿应开始保存');
    editFocus('最终稿');
    act('run-review').click();
    await wait(0);
    check(requests('cr.runReview').length === 0, '启动应等待第一稿的保存回执');

    fixture.workspaceProfile.focus = '第一稿';
    fixture.revision++;
    pending['cr.setWorkspaceFocus'].ok(copy(fixture));
    await wait(0);
    check(requests('cr.runReview')[0]?.focus === '最终稿', '启动应携带最终稿');
    publishProfile('global', '');
    await wait(0);
    pending['cr.runReview'].no(Object.assign(new Error('配置修订已变更'), { code: 'action_failed' }));
    await wait(550);

    const saved = requests('cr.setWorkspaceFocus').map(request => request.focus);
    check(saved.length === 1, '重置后不应写回旧稿，实际保存的重点为 ' + JSON.stringify(saved));
    check(focusInput().value === '', '启动被拒绝后，输入框应显示重置后的空值');
    editFocus('重置后输入的新稿');
    await wait(0);
    const next = requests('cr.setWorkspaceFocus');
    check(next.length === 2 && next[1].focus === '重置后输入的新稿' && next[1].expectedRevision === fixture.revision,
      '用户在重置后输入的新稿应使用当前修订保存');
  `)
})

test('并发修改最大轮数后保留草稿并在下一次启动时使用', (t?: ChromiumTestContext) => {
  checkWorkspaceFocus(t, 'global', `
    const draft = '尚未落盘的重点';
    editFocus(draft);
    await wait(0);
    check(requests('cr.setWorkspaceFocus')[0]?.focus === draft, '应先尝试保存草稿');
    act('run-review').click();
    await wait(0);
    pending['cr.setWorkspaceFocus'].no(new Error('配置文件正由其他进程写入'));
    await wait(0);
    const first = requests('cr.runReview')[0];
    check(first?.focus === draft, '保存失败后首次启动仍应携带草稿');

    // 其他入口只改轮数。新配置继承原来的空重点。
    fixture.config.reviewPolicy.maxRounds = 6;
    publishProfile('workspace', '');
    await wait(0);
    pending['cr.runReview'].ok({ clientRequestId: first.clientRequestId, runId: 'run-a', round: 1,
      maxRounds: 3, revision: 1, startedAt: Date.now(), project: 'A', reportDir: '/tmp/demo',
      reportsComplete: true, launched: [{ agent: 'codex', status: 'accepted', stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }] });
    await wait(550);
    const shown = focusInput().value;
    const saves = requests('cr.setWorkspaceFocus');
    if (saves.length > 1) {
      const retry = saves.at(-1);
      check(retry.focus === draft && retry.expectedWorkspaceKey === 'ws:a' && retry.expectedRevision === fixture.revision,
        '重试保存应携带原草稿和新配置的修订');
      fixture.workspaceProfile.focus = retry.focus;
      fixture.revision++;
      pending['cr.setWorkspaceFocus'].ok(copy(fixture));
      await wait(0);
    }
    act('clear-run').click();
    await wait(20);
    act('run-review').click();
    await wait(0);

    const runs = requests('cr.runReview');
    check(shown === draft && runs.length === 2 && runs[1].focus === draft,
      '应保留输入框和第二次启动的重点，实际值为 ' + JSON.stringify([shown, runs.map(run => run.focus)]));
    check(saves.length === 2, '首次保存失败后应使用新修订重试一次');
  `)
})

test('real Chromium supports same-tool multi-slot copies, limits, Devin extra slots, differentiated runs/reports, and workspace isolation at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const act = name => q('[data-action="'+name+'"]');
      const latest = method => calls.filter(c => c.method === method).at(-1);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        // Establish deterministic catalog + workspace profile for multi-slot testing
        fixture.workspaceProfile = { workspaceKey: 'ws:multi', displayName: 'MultiSlot', source: 'workspace', hasOverride: true, focus: '' };
        fixture.catalog.devinSource = 'orca-cache';
        fixture.catalog.agents.antigravity = [
          { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
          { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
          { id: 'gemini-3-flash', label: 'Gemini 3 Flash', efforts: ['low', 'high'] }
        ];
        fixture.config.agents.antigravity = { model: 'claude-opus-5-5', effort: 'high' };
        fixture.config.reviewers = ['antigravity'];
        fixture.config.defaultAgent = 'antigravity';
        fixture.config.extraSlots = undefined;
        fixture.revision = 2;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 1. Single-slot baseline: compact collapsed by default, expanding reveals '+' add-slot button, no '×' or '#n', no dev footer
        check(all('[data-agent-card]').length === 8, '单槽位初始仍为 8 张卡片');
        q('[data-agent-card="antigravity"] [data-action="toggle-card-expand"]').click();
        await tick();
        check(Boolean(q('[data-agent-card="antigravity"] [data-action="add-extra-slot"]')), '主卡片展开后展示 + 添加副本按钮');
        check(!q('[data-agent-card="antigravity"] [data-action="remove-extra-slot"]'), '主卡片不展示 × 移除按钮');
        check(!q('[data-agent-card="antigravity"] .slot-badge'), '主卡片不展示 #n 徽标');
        check(!q('.footer') && !q('.footer-meta') && !q('#app').textContent.includes('~/.orca/cr-models.json') && !q('#topbar').textContent.includes('~/.orca/cr-models.json'), '侧边栏不再暴露开发者路径页脚');
        check((q('#refresh-btn').title || '').includes('Orca cache'), 'Devin orca-cache 来源收进刷新按钮 tooltip');
        check(document.documentElement.scrollWidth === 330, '单槽位 330px 零横向溢出');

        // 2. Click '+' on Antigravity (including double-click protection while in flight)
        const addBtn = q('[data-agent-card="antigravity"] [data-action="add-extra-slot"]');
        addBtn.click();
        addBtn.click();
        await tick();
        check(calls.filter(c => c.method === 'cr.addExtraSlot').length === 1, '防连点仅发送一次 cr.addExtraSlot');
        const addReq = latest('cr.addExtraSlot').input;
        check(addReq.baseAgent === 'antigravity' && addReq.expectedRevision === 2 && addReq.expectedWorkspaceKey === 'ws:multi', 'cr.addExtraSlot 携带 baseAgent、expectedRevision 与 expectedWorkspaceKey');

        fixture.config.extraSlots = {
          antigravity__2: {
            id: 'antigravity__2',
            baseAgent: 'antigravity',
            choice: { model: 'gemini-4-carbon', effort: 'medium' }
          }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'antigravity', 'antigravity__2', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'antigravity', 'antigravity__2', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewers = ['antigravity', 'antigravity__2'];
        fixture.revision = 3;
        pending['cr.addExtraSlot'].ok({ snapshot: copy(fixture), slotId: 'antigravity__2' });
        await tick();

        const extraCard = q('[data-agent-card="antigravity__2"]');
        check(Boolean(extraCard) && extraCard.getAttribute('data-extra-slot') === 'true', '渲染副本卡片 antigravity__2');
        check(extraCard.querySelector('.slot-badge').textContent === '#2', '副本卡片标题旁显示 #2 徽标');
        check(Boolean(extraCard.querySelector('[data-action="remove-extra-slot"][data-slot-id="antigravity__2"]')), '副本卡片展示 × 移除按钮');
        check(!q('[data-agent-card="antigravity"] [data-action="remove-extra-slot"]'), '主卡片仍不显示 × 移除按钮');
        const summaryText = q('#active-summary').textContent;
        check(summaryText.includes('Claude Opus 5.5') && summaryText.includes('Gemini 4 Carbon'), '顶栏按模型名区分两个同工具槽位');
        const footerSummaryText = q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent;
        check(footerSummaryText.includes('Claude Opus 5.5') && footerSummaryText.includes('Gemini 4 Carbon'), '吸底摘要按模型名区分两个同工具槽位');
        check(document.documentElement.scrollWidth === 330, '添加副本后 330px 零横向溢出');

        // 3. Edit extra slot model, effort, and toggle selection
        const extraModelSel = q('[data-agent-card="antigravity__2"] [data-action="select-model"]');
        extraModelSel.value = 'gemini-3-flash';
        extraModelSel.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        const modelReq = latest('cr.setAgentModel').input;
        check(modelReq.agent === 'antigravity__2' && modelReq.model === 'gemini-3-flash' && modelReq.expectedWorkspaceKey === 'ws:multi', '修改副本模型发送 agent=antigravity__2');
        fixture.config.extraSlots.antigravity__2.choice = { model: 'gemini-3-flash', effort: 'high' };
        fixture.revision = 4;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();

        const lowEffortBtn = q('[data-agent-card="antigravity__2"] [data-action="set-effort"][data-effort="low"]');
        lowEffortBtn.click();
        await tick();
        check(latest('cr.setAgentModel').input.agent === 'antigravity__2' && latest('cr.setAgentModel').input.effort === 'low', '修改副本思考强度发送 agent=antigravity__2');
        fixture.config.extraSlots.antigravity__2.choice.effort = 'low';
        fixture.revision = 5;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();

        q('[data-agent-card="antigravity__2"] [data-action="toggle-reviewer"]').click();
        await tick();
        check(latest('cr.toggleReviewer').input.agent === 'antigravity__2', '切换副本勾选发送 agent=antigravity__2');
        fixture.config.reviewers = ['antigravity'];
        fixture.revision = 6;
        pending['cr.toggleReviewer'].ok(copy(fixture));
        await tick();

        // 4. Devin extra slot: independent 3-stage picker, no duplicate devinLaunchHook switch, sends slotId
        fixture.config.extraSlots.devin__2 = {
          id: 'devin__2',
          baseAgent: 'devin',
          choice: { vendor: 'Other', family: 'Nemotron 3.5', model: 'nemotron-3-5' }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewers = ['antigravity', 'antigravity__2'];
        fixture.config.extraSlots.antigravity__2.choice = { model: 'gemini-4-carbon', effort: 'high' };
        fixture.revision = 7;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Expand unselected Devin & Devin #2 cards in place to inspect 3-stage picker & launch hook
        q('[data-agent-card="devin__2"] [data-action="toggle-card-expand"]').click();
        q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();
        await tick();
        const devinExtraCard = q('[data-agent-card="devin__2"]');
        check(Boolean(devinExtraCard) && !devinExtraCard.querySelector('[data-action="toggle-devin-hook"]'), 'Devin 副本卡片不渲染全局开关');
        check(all('[data-action="toggle-devin-hook"]').length === 0, 'devinLaunchHook 关闭时不渲染全局开关');
        const devinExtraVendor = devinExtraCard.querySelector('[data-action="select-devin-vendor"]');
        const firstVendor = fixture.catalog.devinVendors[0].vendor;
        devinExtraVendor.value = firstVendor;
        devinExtraVendor.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        const devinExtraReq = latest('cr.setDevinModel').input;
        check(devinExtraReq.slotId === 'devin__2' && devinExtraReq.agent === 'devin__2' && devinExtraReq.vendor === firstVendor, 'Devin 副本切换模型发送 slotId=devin__2');
        fixture.config.extraSlots.devin__2.choice = { vendor: devinExtraReq.vendor, family: devinExtraReq.family, model: devinExtraReq.model };
        fixture.revision = 8;
        pending['cr.setDevinModel'].ok(copy(fixture));
        await tick();

        // Deprecated devinLaunchHook enabled via config write: switch renders with deprecation hint
        fixture.config.devinLaunchHook = true;
        fixture.revision = 9;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(all('[data-action="toggle-devin-hook"]').length === 1, '已开启的全局开关照常渲染且仅主 Devin 卡片有');
        check(!q('[data-agent-card="devin__2"] [data-action="toggle-devin-hook"]'), 'Devin 副本卡片不重复渲染全局开关');
        check(q('[data-agent-card="devin"] .switch-sub.is-warn') && q('[data-agent-card="devin"] .switch-sub.is-warn').textContent.includes('Deprecated'), '开启的全局开关显示弃用提示');

        // Turning it off sends enabled:false and removes the switch
        q('[data-agent-card="devin"] [data-action="toggle-devin-hook"]').click();
        await tick();
        check(latest('cr.setDevinLaunchHook').input.enabled === false, '关闭全局开关发送 enabled:false');
        fixture.config.devinLaunchHook = false;
        fixture.revision = 10;
        pending['cr.setDevinLaunchHook'].ok(copy(fixture));
        await tick();
        check(all('[data-action="toggle-devin-hook"]').length === 0, '关闭后全局开关消失');
        check(all('.switch-sub.is-warn').length === 0, '关闭后弃用提示消失');

        // 5. Per-agent limit (3 extra slots) and total limit (12 extra slots) disable '+' buttons with localized tips
        fixture.config.extraSlots.antigravity__3 = { id: 'antigravity__3', baseAgent: 'antigravity', choice: { model: 'gemini-3-flash' } };
        fixture.config.extraSlots.antigravity__4 = { id: 'antigravity__4', baseAgent: 'antigravity', choice: { model: 'claude-opus-5-5' } };
        fixture.revision = 11;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        await tick();
        const agAddLimited = q('[data-agent-card="antigravity"] [data-action="add-extra-slot"]');
        const codexAddOk = q('[data-agent-card="codex"] [data-action="add-extra-slot"]');
        check(agAddLimited.disabled && agAddLimited.title.includes('3'), '单工具达 3 个副本上限时禁用其 + 按钮并提示上限');
        check(!codexAddOk.disabled, '未达上限的其他工具 + 按钮仍可点击');

        const twelveExtras = {};
        for (const base of ['codex', 'devin', 'antigravity', 'cursor']) {
          for (const n of [2, 3, 4]) {
            const sid = base + '__' + n;
            twelveExtras[sid] = {
              id: sid,
              baseAgent: base,
              choice: base === 'devin'
                ? { vendor: 'Other', family: 'Nemotron 3.5', model: 'nemotron-3-5' }
                : { model: 'gemini-4-carbon' }
            };
          }
        }
        fixture.config.extraSlots = twelveExtras;
        fixture.revision = 12;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        q('[data-action="toggle-other"]').click();
        await tick();
        q('[data-agent-card="claude"] [data-action="toggle-card-expand"]').click();
        await tick();
        check(all('[data-action="add-extra-slot"]').every(b => b.disabled), '全局达 12 个副本上限时禁用全部 + 按钮');
        check(q('[data-agent-card="claude"] [data-action="add-extra-slot"]').title.includes('12'), '全局上限提示包含 12');

        // 6. Parallel dual same-tool run progress, 2x dedup source chips, per-slot patch undo/reapply, and in-Orca report viewer tabs
        fixture.config.extraSlots = {
          antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-4-carbon', effort: 'high' } },
          devin__2: { id: 'devin__2', baseAgent: 'devin', choice: { vendor: 'Other', family: 'Nemotron 3.5', model: 'nemotron-3-5' } }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewers = ['antigravity', 'antigravity__2'];
        fixture.revision = 13;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const multiRun = {
          runId: 'run-multi-slot-1',
          revision: 1,
          clientRequestId: 'req-multi-slot-1',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 5000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          reportDir: '/tmp/reports/demo/run-multi-slot-1',
          summaryDocPath: '/tmp/reports/demo/run-multi-slot-1/review-summary.md',
          expected: ['antigravity', 'antigravity__2'],
          actual: ['antigravity', 'antigravity__2'],
          failed: [],
          reportsComplete: true,
          launched: [
            {
              agent: 'antigravity',
              slotId: 'antigravity',
              displayLabel: 'Antigravity · Claude Opus 5.5',
              status: 'accepted',
              stage: 'reportReady',
              effective: { model: 'claude-opus-5-5', effort: 'high' },
              reportPath: '/tmp/reports/demo/run-multi-slot-1/antigravity-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
            },
            {
              agent: 'antigravity',
              slotId: 'antigravity__2',
              displayLabel: 'Antigravity · Gemini 4 Carbon',
              status: 'accepted',
              stage: 'reportReady',
              effective: { model: 'gemini-4-carbon', effort: 'high' },
              reportPath: '/tmp/reports/demo/run-multi-slot-1/antigravity__2-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
            }
          ],
          dedupedFindings: [
            {
              id: 'f-multi-1',
              severity: 'high',
              file: 'src/slot.ts',
              line: 24,
              title: 'Cross-model consensus race condition',
              sources: ['antigravity', 'antigravity__2'],
              status: 'open'
            }
          ],
          fixHandoff: {
            mode: 'multiAgentCrossReview',
            fixer: 'antigravity',
            fixerSlotId: 'antigravity__2',
            reReviewers: ['antigravity'],
            phase: 'completed',
            startedAt: Date.now() - 3000,
            reportPath: '/tmp/reports/demo/run-multi-slot-1/fix-summary-antigravity__2.md',
            queue: [
              {
                agent: 'antigravity',
                slotId: 'antigravity__2',
                phase: 'fixed',
                startedAt: Date.now() - 3000,
                completedAt: Date.now() - 1000,
                reportPath: '/tmp/reports/demo/run-multi-slot-1/fix-summary-antigravity__2.md',
                patchPath: '/tmp/reports/demo/run-multi-slot-1/fix-reviewer-antigravity__2.patch',
                changedFiles: ['src/slot.ts']
              }
            ]
          }
        };
        act('run-review').click();
        await tick();
        const launchMultiReq = latest('cr.runReview').input;
        check(launchMultiReq && launchMultiReq.expectedRevision === 13, '双槽位发起评审调用 cr.runReview');
        multiRun.clientRequestId = launchMultiReq.clientRequestId;
        pending['cr.runReview'].ok(copy(multiRun));
        await tick();

        check(q('[data-progress-slot="antigravity"] .run-agent-name').textContent === 'Antigravity · Claude Opus 5.5', '主槽位进度行显示模型区分名');
        check(q('[data-progress-slot="antigravity__2"] .run-agent-name').textContent === 'Antigravity · Gemini 4 Carbon', '副本槽位进度行显示模型区分名');
        const srcLineText = q('.run-finding-sources-line').textContent;
        check(srcLineText.includes('Claude Opus 5.5') && srcLineText.includes('Gemini 4 Carbon'), '去重缺陷单行展示两枚模型来源: ' + srcLineText);

        // Undo & reapply patch on extra slot antigravity__2
        q('[data-fix-slot="antigravity__2"] [data-action="revert-fix-patch"]').click();
        await tick();
        check(Boolean(q('.run-undo-confirm')) && q('.run-undo-confirm').textContent.includes('src/slot.ts'), '副本修复补丁弹出内联撤销确认栏');
        q('[data-action="confirm-revert-fix-patch"][data-slot-id="antigravity__2"]').click();
        await tick();
        const revPatchReq = latest('cr.revertFixPatch').input;
        check(revPatchReq.agent === 'antigravity__2' && revPatchReq.slotId === 'antigravity__2', '确认撤销携带副本 slotId=antigravity__2');
        const revertedMulti = copy(multiRun);
        revertedMulti.revision = 2;
        revertedMulti.fixHandoff.queue[0].revertedAt = Date.now();
        pending['cr.revertFixPatch'].ok({ reverted: true, run: revertedMulti });
        await tick();
        q('[data-fix-slot="antigravity__2"] [data-action="reapply-fix-patch"]').click();
        await tick();
        const reapplyReq = latest('cr.reapplyFixPatch').input;
        check(reapplyReq.agent === 'antigravity__2' && reapplyReq.slotId === 'antigravity__2', '重新应用补丁携带副本 slotId=antigravity__2');
        const reappliedMulti = copy(multiRun);
        reappliedMulti.revision = 3;
        pending['cr.reapplyFixPatch'].ok({ reapplied: true, run: reappliedMulti });
        await tick();

        // Open extra slot report & switch tab between antigravity__2 and antigravity
        q('[data-action="open-agent-report"][data-slot-id="antigravity__2"]').click();
        await tick();
        const readExtraReq = latest('cr.readReport').input;
        check(readExtraReq.kind === 'agent' && readExtraReq.slotId === 'antigravity__2' && readExtraReq.agent === 'antigravity__2', '点击副本进度行请求读取 antigravity__2 独立报告');
        const multiDocs = [
          { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 100 },
          { id: 'agent:antigravity', kind: 'agent', agent: 'antigravity', slotId: 'antigravity', displayLabel: 'Antigravity · Claude Opus 5.5', fileName: 'antigravity-review.md', mtimeMs: 2, size: 200 },
          { id: 'agent:antigravity__2', kind: 'agent', agent: 'antigravity', slotId: 'antigravity__2', displayLabel: 'Antigravity · Gemini 4 Carbon', fileName: 'antigravity__2-review.md', mtimeMs: 3, size: 210 }
        ];
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'agent:antigravity__2',
          fileName: 'antigravity__2-review.md',
          docs: multiDocs,
          content: '# Gemini 4 Carbon Review\\n\\nCompare with [\`antigravity-review.md\`](./antigravity-review.md).\\n'
        });
        await tick();
        check(!q('#report-viewer').hidden && q('.report-viewer-title').textContent === 'antigravity__2-review.md', '阅读器打开 antigravity__2-review.md');
        const tabLabels = all('#report-viewer .report-tab-btn').map(b => b.textContent);
        check(tabLabels.includes('Antigravity · Claude Opus 5.5') && tabLabels.includes('Antigravity · Gemini 4 Carbon'), '阅读器 Tab 清晰区分两份同工具模型报告');
        check(document.documentElement.scrollWidth === 330, '多槽位报告阅读器 330px 零横向溢出');

        q('#report-viewer .report-tab-btn[data-slot-id="antigravity"]').click();
        await tick();
        const readPrimaryReq = latest('cr.readReport').input;
        check(readPrimaryReq.kind === 'agent' && readPrimaryReq.slotId === 'antigravity', '切换 Tab 打开主槽位 antigravity 报告');
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'agent:antigravity',
          fileName: 'antigravity-review.md',
          docs: multiDocs,
          content: '# Claude Opus 5.5 Review\\n'
        });
        await tick();
        check(q('.report-viewer-title').textContent === 'antigravity-review.md', '阅读器切换至 antigravity-review.md');
        act('close-report-viewer').click();
        await tick();

        // 7. All 11 locales render multi-slot cards & progress with zero horizontal overflow at 330px
        const allLocales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
        for (const loc of allLocales) {
          fixture.uiLocale = loc;
          fixture.revision++;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth === 330, loc + ' 多槽位 330px 不应水平溢出，实际 ' + document.documentElement.scrollWidth);
        }
        fixture.uiLocale = 'en';
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 8. Remove extra slot antigravity__2 and verify focus recovery (must not fall back to document.body)
        const removeBtn = q('[data-agent-card="antigravity__2"] [data-action="remove-extra-slot"]');
        removeBtn.focus();
        removeBtn.click();
        await tick();
        const remReq = latest('cr.removeExtraSlot').input;
        check(remReq.slotId === 'antigravity__2' && remReq.expectedWorkspaceKey === 'ws:multi', '点击 × 调用 cr.removeExtraSlot');
        delete fixture.config.extraSlots.antigravity__2;
        fixture.config.primaryAgents = fixture.config.primaryAgents.filter(id => id !== 'antigravity__2');
        fixture.config.agentOrder = fixture.config.agentOrder.filter(id => id !== 'antigravity__2');
        fixture.config.reviewers = ['antigravity'];
        fixture.revision++;
        pending['cr.removeExtraSlot'].ok(copy(fixture));
        await tick();
        check(!q('[data-agent-card="antigravity__2"]'), '移除后 antigravity__2 卡片消失');
        check(document.activeElement && document.activeElement !== document.body, '移除副本后焦点有效恢复而非跌落 document.body');

        // 9. Switch workspace to one without extra slots -> zero leftover extra-slot DOM
        fixture.workspaceProfile = { workspaceKey: 'ws:clean', displayName: 'CleanWS', source: 'global', hasOverride: false, focus: '' };
        fixture.config.extraSlots = undefined;
        fixture.config.primaryAgents = ['codex', 'devin', 'antigravity', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'antigravity', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewers = ['codex'];
        fixture.config.defaultAgent = 'codex';
        fixture.revision++;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:clean', displayName: 'CleanWS', branch: 'main' } });
        await tick();
        check(all('[data-extra-slot="true"]').length === 0 && all('[data-agent-card]').length === 8, '切换工作区后新工作区无残留副本 DOM');
        check(errors.length === 0, errors.join('|'));
        check(document.documentElement.scrollWidth === 330, '最终宽度严格 330px');
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('v1.4.0 Wave 3 regression (L1, L3, M9): all 11 locales render clean removeSlot tooltips without trailing #, same-family different-effort Devin slots disambiguate across progress/chips/tabs, and MiMo Code omits unverified models', (t?: ChromiumTestContext) => {
  // Static check (L3): every locale's removeSlotTitle & removeSlotAria must omit redundant #{n} and trailing '#'
  const html = readPanelHtml()
  const titleMatches = [...html.matchAll(/removeSlotTitle:\s*'([^']*)'/g)]
  const ariaMatches = [...html.matchAll(/removeSlotAria:\s*'([^']*)'/g)]
  assert.equal(titleMatches.length, 11, 'L3: all 11 locales must define removeSlotTitle')
  assert.equal(ariaMatches.length, 11, 'L3: all 11 locales must define removeSlotAria')
  for (const m of [...titleMatches, ...ariaMatches]) {
    assert.equal(m[1].includes('{n}'), false, `L3: template must not contain redundant {n}: ${m[1]}`)
    assert.equal(/#\s*$/.test(m[1]), false, `L3: template must not end with dangling #: ${m[1]}`)
  }

  // Real Chromium check at 330px covering L3, L1, and frontend M9
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const act = name => q('[data-action="'+name+'"]');
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        fixture.workspaceProfile = { workspaceKey: 'ws:w3', displayName: 'Wave3', source: 'workspace', hasOverride: true, focus: '' };
        fixture.catalog.devinSource = 'orca-cache';
        fixture.catalog.devinVendors = [
          {
            vendor: 'Claude',
            models: [
              {
                family: 'Claude Fable 5.2',
                efforts: [
                  { id: 'claude-fable-5-2-high', label: 'High' },
                  { id: 'claude-fable-5-2-max', label: 'Max' }
                ]
              }
            ]
          }
        ];
        fixture.catalog.agents['mimo-code'] = [
          { id: 'xiaomi/mimo-v2.6-pro', label: 'MiMo v2.6 Pro' },
          { id: 'xiaomi/mimo-v2.6-flash', label: 'MiMo v2.6 Flash' }
        ];
        fixture.config.agents.devin = { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false };
        fixture.config.extraSlots = {
          antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-4-carbon', effort: 'high' } },
          devin__2: {
            id: 'devin__2',
            baseAgent: 'devin',
            choice: { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-max', fast: false }
          }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'devin__2', 'antigravity', 'antigravity__2', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewers = ['devin', 'devin__2'];
        fixture.config.defaultAgent = 'devin';
        fixture.revision = 2;

        // 1. L3: Verify remove button title & aria-label across all 11 locales contain zero dangling '#'
        const allLocales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
        for (const loc of allLocales) {
          fixture.uiLocale = loc;
          fixture.revision++;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const btn = q('[data-agent-card="antigravity__2"] [data-action="remove-extra-slot"]');
          check(Boolean(btn), loc + ' 应渲染副本移除按钮');
          const title = btn.getAttribute('title') || '';
          const aria = btn.getAttribute('aria-label') || '';
          check(!/#\\s*$/.test(title) && !/#\\d+.*#/.test(title), loc + ' title 不应含孤立或重复 #: ' + title);
          check(!/#\\s*$/.test(aria) && !/#\\d+.*#/.test(aria), loc + ' aria-label 不应含孤立或重复 #: ' + aria);
          if (loc === 'en') {
            check(title === 'Remove Antigravity #2' && aria === 'Remove extra reviewer slot Antigravity #2', 'en 移除文案不匹配，实际 ' + JSON.stringify([title, aria]));
          }
          if (loc === 'zh') {
            check(title === '移除 Antigravity #2' && aria === '移除副本评审槽位 Antigravity #2', 'zh 移除文案不匹配，实际 ' + JSON.stringify([title, aria]));
          }
        }
        fixture.uiLocale = 'en';
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 2. L1 (Config header & role flow): same-family different-effort Devin slots must disambiguate with High / Max
        const summaryDevin = q('#active-summary').textContent;
        check(
          summaryDevin.includes('Claude Fable 5.2 · High') && summaryDevin.includes('Claude Fable 5.2 · Max'),
          'L1 顶栏摘要应通过思考档位区分同族 Devin 槽位，实际: ' + summaryDevin
        );
        const footerDevin = q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent;
        check(
          footerDevin.includes('Claude Fable 5.2 · High') && footerDevin.includes('Claude Fable 5.2 · Max'),
          'L1 吸底摘要应通过思考档位区分同族 Devin 槽位，实际: ' + footerDevin
        );

        // 3. L1 (Run progress, dedup source chips, and report viewer tabs — even when upstream displayLabel collides!)
        const collidingDevinRun = {
          runId: 'run-l1-devin',
          revision: 1,
          clientRequestId: 'req-l1-devin',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 4000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          reportDir: '/tmp/reports/demo/run-l1-devin',
          summaryDocPath: '/tmp/reports/demo/run-l1-devin/review-summary.md',
          expected: ['devin', 'devin__2'],
          actual: ['devin', 'devin__2'],
          failed: [],
          reportsComplete: true,
          launched: [
            {
              agent: 'devin',
              slotId: 'devin',
              displayLabel: 'Devin · Claude Fable 5.2',
              status: 'accepted',
              stage: 'reportReady',
              effective: { model: 'claude-fable-5-2-high' },
              reportPath: '/tmp/reports/demo/run-l1-devin/devin-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
            },
            {
              agent: 'devin',
              slotId: 'devin__2',
              displayLabel: 'Devin · Claude Fable 5.2',
              status: 'accepted',
              stage: 'reportReady',
              effective: { model: 'claude-fable-5-2-max' },
              reportPath: '/tmp/reports/demo/run-l1-devin/devin__2-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
            }
          ],
          dedupedFindings: [
            {
              id: 'f-l1-1',
              severity: 'high',
              file: 'src/app.ts',
              line: 10,
              title: 'Same-family effort consensus finding',
              sources: ['devin', 'devin__2'],
              status: 'open'
            }
          ]
        };
        act('run-review').click();
        await tick();
        const reqL1 = calls.filter(c => c.method === 'cr.runReview').at(-1).input;
        collidingDevinRun.clientRequestId = reqL1.clientRequestId;
        pending['cr.runReview'].ok(copy(collidingDevinRun));
        await tick();

        const row1 = q('[data-progress-slot="devin"] .run-agent-name').textContent;
        const row2 = q('[data-progress-slot="devin__2"] .run-agent-name').textContent;
        check(
          row1 === 'Devin · Claude Fable 5.2 · High' && row2 === 'Devin · Claude Fable 5.2 · Max',
          'L1 进度行应对重名旧 displayLabel 自动按思考档位消歧，实际: ' + JSON.stringify([row1, row2])
        );
        const srcLineL1 = q('.run-finding-sources-line').textContent;
        check(
          srcLineL1.includes('Claude Fable 5.2 · High') && srcLineL1.includes('Claude Fable 5.2 · Max'),
          'L1 去重来源行应显示思考档位消歧名，实际: ' + srcLineL1
        );
        check(document.documentElement.scrollWidth === 330, 'L1 双 Devin 进度面板 330px 零横向溢出');

        // Report reader tabs must also disambiguate colliding doc.displayLabel
        q('[data-action="open-agent-report"][data-slot-id="devin__2"]').click();
        await tick();
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'agent:devin__2',
          fileName: 'devin__2-review.md',
          docs: [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 100 },
            { id: 'agent:devin', kind: 'agent', agent: 'devin', slotId: 'devin', displayLabel: 'Devin · Claude Fable 5.2', fileName: 'devin-review.md', mtimeMs: 2, size: 200 },
            { id: 'agent:devin__2', kind: 'agent', agent: 'devin', slotId: 'devin__2', displayLabel: 'Devin · Claude Fable 5.2', fileName: 'devin__2-review.md', mtimeMs: 3, size: 210 }
          ],
          content: '# Max effort review\\n'
        });
        await tick();
        const tabsL1 = all('#report-viewer .report-tab-btn').map(b => b.textContent);
        check(
          tabsL1.includes('Devin · Claude Fable 5.2 · High') && tabsL1.includes('Devin · Claude Fable 5.2 · Max'),
          'L1 报告阅读器 Tab 应按思考档位消歧重名标签，实际: ' + JSON.stringify(tabsL1)
        );
        check(document.documentElement.scrollWidth === 330, 'L1 报告阅读器 330px 零横向溢出');
        act('close-report-viewer').click();
        await tick();

        // 4. L1 fallback: identical family AND identical effort must fall back to #2 suffix
        fixture.config.extraSlots.devin__2.choice.model = 'claude-fable-5-2-high';
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const sameEffFooter = q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent || '';
        check(
          sameEffFooter.includes('Devin · Claude Fable 5.2 · High') &&
            sameEffFooter.includes('Devin · Claude Fable 5.2 · High #2'),
          'L1 同模型同思考档位时应退回 #2 消歧，实际: ' + sameEffFooter
        );

        // 5. Frontend M9: dual MiMo Code slots must omit unverified model names (Pro/Flash) in header, sticky footer, and run rows
        fixture.config.agents['mimo-code'] = { model: 'xiaomi/mimo-v2.6-pro' };
        fixture.config.extraSlots = {
          'mimo-code__2': { id: 'mimo-code__2', baseAgent: 'mimo-code', choice: { model: 'xiaomi/mimo-v2.6-flash' } }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'antigravity', 'cursor', 'mimo-code', 'mimo-code__2'];
        fixture.config.agentOrder = ['codex', 'devin', 'antigravity', 'cursor', 'mimo-code', 'mimo-code__2', 'claude', 'pi', 'opencode'];
        fixture.config.reviewers = ['mimo-code', 'mimo-code__2'];
        fixture.config.defaultAgent = 'mimo-code';
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const mimoHeader = q('#active-summary').textContent;
        const mimoFooter = q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent || '';
        check(
          !/Pro|Flash/.test(mimoHeader) && mimoHeader.includes('MiMo Code') && mimoHeader.includes('#2'),
          'M9 顶栏不应归因未核验 MiMo 模型，实际: ' + mimoHeader
        );
        check(
          !/Pro|Flash/.test(mimoFooter) && mimoFooter.includes('MiMo Code') && mimoFooter.includes('#2'),
          'M9 吸底摘要不应归因未核验 MiMo 模型，实际: ' + mimoFooter
        );

        act('run-review').click();
        await tick();
        const reqM9 = calls.filter(c => c.method === 'cr.runReview').at(-1).input;
        pending['cr.runReview'].ok({
          runId: 'run-m9-mimo',
          revision: 1,
          clientRequestId: reqM9.clientRequestId,
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 2000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          reportDir: '/tmp/reports/demo/run-m9-mimo',
          summaryDocPath: '/tmp/reports/demo/run-m9-mimo/review-summary.md',
          expected: ['mimo-code', 'mimo-code__2'],
          actual: ['mimo-code', 'mimo-code__2'],
          failed: [],
          reportsComplete: true,
          launched: [
            {
              agent: 'mimo-code',
              slotId: 'mimo-code',
              status: 'accepted',
              stage: 'reportReady',
              effectiveVerified: false,
              requested: { model: 'xiaomi/mimo-v2.6-pro' },
              effective: { model: 'xiaomi/mimo-v2.6-pro' },
              reportPath: '/tmp/reports/demo/run-m9-mimo/mimo-code-review.md'
            },
            {
              agent: 'mimo-code',
              slotId: 'mimo-code__2',
              status: 'accepted',
              stage: 'reportReady',
              effectiveVerified: false,
              requested: { model: 'xiaomi/mimo-v2.6-flash' },
              effective: { model: 'xiaomi/mimo-v2.6-flash' },
              reportPath: '/tmp/reports/demo/run-m9-mimo/mimo-code__2-review.md'
            }
          ]
        });
        await tick();
        const mimoRow1 = q('[data-progress-slot="mimo-code"] .run-agent-name').textContent;
        const mimoRow2 = q('[data-progress-slot="mimo-code__2"] .run-agent-name').textContent;
        check(
          mimoRow1 === 'MiMo Code' && mimoRow2 === 'MiMo Code #2',
          'M9 进度行不应把未核验 MiMo 模型归因给 Pro/Flash，实际: ' + JSON.stringify([mimoRow1, mimoRow2])
        );
        check(errors.length === 0, errors.join('|'));
        check(document.documentElement.scrollWidth === 330, '最终宽度严格 330px');
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders devin-cli source label across all 11 locales with full Claude Opus 5.5 efforts and zero overflow at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        fixture.catalog.devinSource = 'devin-cli';
        fixture.catalog.devinVendors = [
          {
            vendor: 'Claude',
            models: [
              {
                family: 'Claude Opus 5.5',
                efforts: [
                  { id: 'claude-opus-5-5-low', label: 'Low', fastId: 'claude-opus-5-5-low-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-opus-5-5-low-fast' }] },
                  { id: 'claude-opus-5-5-medium', label: 'Medium', fastId: 'claude-opus-5-5-medium-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-opus-5-5-medium-fast' }] },
                  { id: 'claude-opus-5-5-high', label: 'High', fastId: 'claude-opus-5-5-high-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-opus-5-5-high-fast' }] },
                  { id: 'claude-opus-5-5-xhigh', label: 'XHigh', fastId: 'claude-opus-5-5-xhigh-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-opus-5-5-xhigh-fast' }] },
                  { id: 'claude-opus-5-5-max', label: 'Max', fastId: 'claude-opus-5-5-max-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-opus-5-5-max-fast' }] }
                ]
              }
            ]
          }
        ];
        fixture.config.agents.devin = {
          vendor: 'Claude',
          family: 'Claude Opus 5.5',
          model: 'claude-opus-5-5-xhigh',
          fast: false
        };
        fixture.config.reviewers = ['devin'];
        const expectedCliLabels = {
          en: 'Devin CLI',
          zh: 'Devin CLI',
          'zh-Hant': 'Devin CLI',
          ja: 'Devin CLI',
          ko: 'Devin CLI',
          es: 'CLI de Devin',
          fr: 'CLI Devin',
          pt: 'CLI do Devin',
          ru: 'CLI Devin',
          tr: 'Devin CLI',
          de: 'Devin-CLI'
        };
        let drawerOpened = false;
        for (const [loc, expectedLabel] of Object.entries(expectedCliLabels)) {
          fixture.uiLocale = loc;
          fixture.revision++;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          if (!drawerOpened) {
            q('[data-action="toggle-options-drawer"]').click();
            q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();
            await tick();
            drawerOpened = true;
          }
          check(!q('.footer') && !q('.footer-meta'), loc + ' 侧边栏不应渲染开发者页脚');
          const refreshTip = q('#refresh-btn').title || '';
          check(
            refreshTip.includes(expectedLabel),
            loc + ' 刷新按钮 tooltip 应包含 ' + expectedLabel + '，实际: ' + refreshTip
          );
          const effortBtns = all('[data-agent-card="devin"] [data-action="set-effort"]');
          check(effortBtns.length === 5, loc + ' Devin 卡片应展示 5 个思考档位，实际: ' + effortBtns.length);
          check(
            Boolean(q('[data-agent-card="devin"] [data-action="set-speed"][data-speed="fast"]')),
            loc + ' Devin 卡片应展示 Fast 速度选项'
          );
          check(
            document.documentElement.scrollWidth === 330,
            loc + ' devin-cli 状态下 330px 应零横向溢出，实际: ' + document.documentElement.scrollWidth
          );
          const cleanupLine2 = q('[data-cleanup-disclosure="true"]');
          check(Boolean(cleanupLine2) && cleanupLine2.textContent.trim().length > 0, loc + ' 折叠摘要第 2 行清理披露必须可见');
          const autoCloseBtn = q('[data-action="auto-close-sessions"]');
          check(Boolean(autoCloseBtn) && autoCloseBtn.getAttribute('aria-checked') === 'true', loc + ' autoClose 开关应默认开启');
          const autoCloseDescEl = autoCloseBtn.closest('.policy-toggle-row').querySelector('.policy-desc');
          const autoCloseDesc = (autoCloseDescEl && autoCloseDescEl.textContent) || '';
          check(
            /Devin[- ]CLI/i.test(autoCloseDesc) &&
              autoCloseDesc.includes('Codex') &&
              autoCloseDesc.includes('sessions.db') &&
              autoCloseDesc.includes('~/.codex/sessions'),
            loc + ' autoCloseOn 披露文案不完整: ' + autoCloseDesc
          );
          check(
            autoCloseDescEl.getBoundingClientRect().right <= 330,
            loc + ' autoCloseOn 文本右边界超出 330px: ' + autoCloseDescEl.getBoundingClientRect().right
          );
        }
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium supports 2-mode Code/Architecture toggle, keyboard nav, preserved Code policy, badges, real parsed line:0/module/extensionless findings, reader tabs, and zero overflow across all 11 locales at 330px', (t?: ChromiumTestContext) => {
  // Build real workspace and run real extractStructuredFindings + deduplicateFindings (M-05 + M-06 contract alignment)
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-panel-arch-findings-'))
  let realDedupedFindingsJson = '[]'
  try {
    fs.mkdirSync(path.join(tmpWs, 'docs'), { recursive: true })
    fs.mkdirSync(path.join(tmpWs, 'backend'), { recursive: true })
    fs.mkdirSync(path.join(tmpWs, 'frontend'), { recursive: true })
    fs.mkdirSync(path.join(tmpWs, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(tmpWs, 'docs', 'rfc.md'), '# RFC\n')
    fs.writeFileSync(path.join(tmpWs, 'CODEOWNERS'), '* @team\n')
    fs.writeFileSync(path.join(tmpWs, 'scripts', 'deploy'), '#!/bin/sh\necho deploy\n')
    const md1 = '```reviewdock-findings\n' + JSON.stringify([
      { severity: 'high', file: 'docs/rfc.md', line: 0, title: 'Split-brain leader election' },
      { severity: 'medium', file: 'backend/', line: 0, title: 'Missing idempotency contract' },
      { severity: 'medium', file: 'scripts/deploy', line: 0, title: 'Missing rollback guard in deploy' },
      { severity: 'medium', file: 'CODEOWNERS', line: 0, title: 'Missing security reviewers' }
    ]) + '\n```'
    const md2 = '```reviewdock-findings\n' + JSON.stringify([
      { severity: 'high', file: 'docs/rfc.md', line: 0, title: 'Split-brain leader election' },
      { severity: 'medium', file: 'frontend/', line: 0, title: 'Missing idempotency contract' },
      { severity: 'low', title: 'Add migration rollback runbook' }
    ]) + '\n```'
    const realDeduped = deduplicateFindings([
      ...extractStructuredFindings(md1, 'codex', tmpWs),
      ...extractStructuredFindings(md2, 'antigravity', tmpWs)
    ])
    realDedupedFindingsJson = JSON.stringify(realDeduped)
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true })
  }

  const scenario = `<script>
      const REAL_DEDUPED_FINDINGS = ${realDedupedFindingsJson};
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      const latest = method => [...calls].reverse().find(c => c.method === method);
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        // Configure non-default Code policy so we can prove Architecture preserves stored values untouched
        fixture.config.reviewMode = 'code';
        fixture.config.reviewPolicy.maxRounds = 5;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        check(!q('.v3-mode-seg'), '统一审阅流移除顶部代码/架构二态切换');
        const scopeSel = () => q('#cr-scope-select');
        check(Boolean(scopeSel()), '渲染统一范围选择器');
        const scopeVals = [...scopeSel().options].map(o => o.value);
        check(scopeVals.join(',') === 'auto,uncommitted,last-commit,branch,full-repo,conversation', '统一 6 档范围选项完整: ' + scopeVals.join(','));
        const codePlaceholder = q('#cr-focus-input').placeholder;

        // 1. Switch scope to conversation -> triggers cr.setReviewPolicy(reviewScope: conversation) and cr.getScopePreview
        scopeSel().value = 'conversation';
        scopeSel().dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        check(latest('cr.setReviewPolicy')?.input?.reviewScope === 'conversation', '选择对话/方案触发 cr.setReviewPolicy(reviewScope: conversation)');
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        fixture.config.reviewMode = 'architecture';
        fixture.revision++;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        await tick();

        check(scopeSel().value === 'conversation', '切换后 conversation 范围激活');
        const archPlaceholder = q('#cr-focus-input').placeholder;
        check(archPlaceholder === codePlaceholder, 'Item #122: 统一审阅流下 legacy reviewMode=architecture 不再劫持 focus placeholder: ' + archPlaceholder);

        // Verify scope preview refreshed cleanly and clean tree is launchable
        check(latest('cr.getScopePreview')?.input?.scope === 'conversation', '切换范围触发 cr.getScopePreview(scope: conversation)');
        check(!q('.v3-scope-meta').classList.contains('is-warn'), '干净仓库 conversation 预览不标告警');
        check(!q('[data-action="run-review"]').disabled, '干净仓库 conversation 范围可直接启动评审');

        // Verify maxRounds stepper (in options drawer) and 3-way Auto-fix segmented control remain enabled & interactive
        q('[data-action="toggle-options-drawer"]').click();
        await tick();
        const stepBtns = all('[data-action="step-max-rounds"]');
        const reviewerFixBtn = q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]');
        check(stepBtns.length === 2 && !stepBtns[0].disabled, '统一流下 maxRounds 步进减号按钮保持可用');
        check(Boolean(reviewerFixBtn) && !reviewerFixBtn.disabled && reviewerFixBtn.getAttribute('aria-checked') === 'true', 'Architecture 模式下自动修复保持 Reviewers 激活');
        check(q('#cr-fix-plan-preview-slot [data-fix-plan-executor]').dataset.fixPlanExecutor === 'reviewer', 'fixPlanPreview 在 Architecture 模式下按策略展示 reviewer 执行器');
        stepBtns[0].click();
        await tick();
        check(latest('cr.setReviewPolicy')?.input?.maxRounds === 4, 'Architecture 模式下点击 maxRounds 步进按钮可调整轮数 (5 -> 4)');
        fixture.config.reviewPolicy.maxRounds = 4;
        fixture.revision++;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        // Restore maxRounds = 5 before continuing rest of scenario
        fixture.config.reviewPolicy.maxRounds = 5;
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 2. Launch an Architecture run with REAL parsed+deduped findings (expand all to test all 6 findings)
        q('[data-action="run-review"]').click();
        await tick();
        const runCall = latest('cr.runReview');
        check(runCall?.input?.mode === 'architecture' && runCall?.input?.expectedScopeToken === 'scope-arch-clean-conversation', '启动 Architecture 评审时 cr.runReview 携带 mode=architecture 与对齐 scopeToken: ' + JSON.stringify(runCall?.input));
        const archRun = {
          runId: '20261212T100000Z-arch1',
          revision: 2,
          clientRequestId: runCall.input.clientRequestId,
          round: 1,
          maxRounds: 1,
          reviewMode: 'architecture',
          reviewScope: 'auto',
          scopeToken: 'scope-arch-clean-auto',
          project: 'demo-arch',
          workspacePath: '/repo/demo-arch',
          workspaceId: 'ws:demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/reports/demo-arch/20261212T100000Z-arch1',
          focus: 'CRDT sync',
          dispatchSettled: true,
          ownerPid: 123,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: false,
          fixWithReviewer: false,
          allowDirectFixAndReReview: false,
          fixPlan: { executor: 'none', reason: 'architecture-mode', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          reportsComplete: true,
          summaryDocPath: '/reports/demo-arch/20261212T100000Z-arch1/review-summary.md',
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 4, low: 1, info: 0, blocking: 5, advisory: 1, total: 6, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
          dedupedFindings: copy(REAL_DEDUPED_FINDINGS),
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: { model: 'gpt-6.2-astra', effort: 'high' }, effective: { model: 'gpt-6.2-astra', effort: 'high' }, reportPath: '/reports/demo-arch/20261212T100000Z-arch1/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 3, low: 0, info: 0, blocking: 4, total: 4, round: 1 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: { model: 'gemini-4-neon', effort: 'high' }, effective: { model: 'gemini-4-neon', effort: 'high' }, reportPath: '/reports/demo-arch/20261212T100000Z-arch1/antigravity-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 1, info: 0, blocking: 2, total: 3, round: 1 } }
          ]
        };
        pending['cr.runReview'].ok(copy(archRun));
        await tick();
        await tick();

        // Expand findings list so all 6 real deduped findings are visible
        const toggleBtn = q('[data-action="toggle-findings-list"]');
        if (toggleBtn) { toggleBtn.click(); await tick(); }

        const rowByFile = f => all('.run-finding-row').find(r => {
          const chip = r.querySelector('.run-finding-file-btn, .run-finding-file-tag');
          return chip && chip.textContent === f;
        });

        check(!q('[data-run-mode="architecture"]'), 'Item #122: 统一审阅流进度卡不再渲染过时的 Architecture 模式徽章');
        const rfcRow = rowByFile('docs/rfc.md');
        const rfcBtn = rfcRow && rfcRow.querySelector('.run-finding-file-btn');
        check(Boolean(rfcBtn) && rfcBtn.textContent === 'docs/rfc.md', 'M-05: 真实解析的 line:0 文件渲染为 docs/rfc.md（不显示 :0）');
        rfcBtn.click();
        await tick();
        check(latest('cr.openFindingFile')?.input?.file === 'docs/rfc.md' && latest('cr.openFindingFile')?.input?.line === 1, 'M-05: 点击真实 line:0 文件应跳转到第 1 行');
        pending['cr.openFindingFile'].ok({ opened: true, path: 'docs/rfc.md' });
        await tick();

        // Extensionless files (scripts/deploy & CODEOWNERS) stay clickable and jump to line 1
        const deployRow = rowByFile('scripts/deploy');
        const deployBtn = deployRow && deployRow.querySelector('.run-finding-file-btn');
        check(Boolean(deployBtn), 'M-06: 无扩展名文件 scripts/deploy 保持可点击');
        deployBtn.click();
        await tick();
        check(latest('cr.openFindingFile')?.input?.file === 'scripts/deploy' && latest('cr.openFindingFile')?.input?.line === 1, 'M-06: 点击 scripts/deploy 应发送 line: 1');
        pending['cr.openFindingFile'].ok({ opened: true, path: 'scripts/deploy' });
        await tick();
        check(Boolean(rowByFile('CODEOWNERS')?.querySelector('.run-finding-file-btn')), 'M-06: 顶层无扩展名文件 CODEOWNERS 保持可点击');

        // Top-level directories backend & frontend stay separate non-clickable tags with NO 2x consensus
        const backendRow = rowByFile('backend');
        const frontendRow = rowByFile('frontend');
        check(Boolean(backendRow?.querySelector('.run-finding-file-tag')) && !backendRow?.querySelector('.run-finding-file-btn'), 'M-06: 顶层目录 backend 渲染为不可点击标签');
        check(Boolean(frontendRow?.querySelector('.run-finding-file-tag')) && !frontendRow?.querySelector('.run-finding-file-btn'), 'M-06: 顶层目录 frontend 渲染为不可点击标签');
        check(!backendRow?.querySelector('.run-finding-consensus') && !frontendRow?.querySelector('.run-finding-consensus'), 'M-06: backend 与 frontend 不会误合为 2x 共识');

        const sysRow = all('.run-finding-row').find(r => (r.textContent || '').includes('Add migration rollback runbook'));
        check(Boolean(sysRow) && !sysRow.querySelector('.run-finding-file-btn') && !sysRow.querySelector('.run-finding-file-tag'), '无文件名的系统级发现优雅渲染无文件芯片');

        // Open Markdown reader: verify brief/proposal tabs, Architecture badge on summary, and NO Architecture badge on HISTORY.md
        q('[data-action="open-summary-doc"]').click();
        await tick();
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'summary',
          fileName: 'review-summary.md',
          content: '# Architecture Review Summary · demo-arch (Round 1 / 1)\\n\\n### 1. Multi-Reviewer Consensus Risks\\n- Split-brain risk in \`docs/rfc.md\`',
          docs: [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 100 },
            { id: 'brief', kind: 'brief', fileName: 'architecture-brief.md', mtimeMs: 2, size: 80 },
            { id: 'proposal', kind: 'proposal', fileName: 'proposal-brief.md', mtimeMs: 3, size: 60 },
            { id: 'history', kind: 'history', fileName: 'HISTORY.md', mtimeMs: 4, size: 200 }
          ]
        });
        await tick();
        check(!q('[data-reader-mode="architecture"]'), 'Item #122: Markdown 阅读器顶栏不再渲染过时的 Architecture 模式徽章');
        check(Boolean(q('[data-action="switch-report-tab"][data-kind="brief"]')), 'M-01: 阅读器展示 architecture-brief.md 页签');
        check(Boolean(q('[data-action="switch-report-tab"][data-kind="proposal"]')), 'M-01: 阅读器展示 proposal-brief.md 页签');
        check(document.documentElement.scrollWidth === 330, 'Architecture 阅读器在 330px 零横向溢出');

        // Switch to HISTORY.md tab -> Architecture badge must hide (Fable I6)
        q('[data-action="switch-report-tab"][data-kind="history"]').click();
        await tick();
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'history',
          fileName: 'HISTORY.md',
          content: '# ReviewDock History · demo-arch',
          docs: [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 100 },
            { id: 'brief', kind: 'brief', fileName: 'architecture-brief.md', mtimeMs: 2, size: 80 },
            { id: 'proposal', kind: 'proposal', fileName: 'proposal-brief.md', mtimeMs: 3, size: 60 },
            { id: 'history', kind: 'history', fileName: 'HISTORY.md', mtimeMs: 4, size: 200 }
          ]
        });
        await tick();
        check(!q('[data-reader-mode="architecture"]'), 'Fable I6: 查看 HISTORY.md 时不显示 Architecture 模式徽章');
        q('[data-action="close-report-viewer"]').click();
        await tick();

        // 3. Verify active IN-PROGRESS Architecture run header (timer + stop button + .run-mode-badge) across ALL 11 locales at 330px
        const activeArchRun = {
          ...copy(archRun),
          revision: 3,
          startedAt: Date.now() - 42_000,
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          dedupedFindings: [],
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', startedAt: Date.now() - 42_000, requested: { model: 'gpt-6.2-astra', effort: 'high' }, effective: { model: 'gpt-6.2-astra', effort: 'high' }, reportPath: '/reports/demo-arch/20261212T100000Z-arch1/codex-review.md' },
            { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', startedAt: Date.now() - 40_000, requested: { model: 'gemini-4-neon', effort: 'high' }, effective: { model: 'gemini-4-neon', effort: 'high' }, reportPath: '/reports/demo-arch/20261212T100000Z-arch1/antigravity-review.md' }
          ]
        };
        events['cr.runChanged'](copy(activeArchRun));
        await tick();
        check(!q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && Boolean(q('#cr-running-context-strip')), '进行中 Architecture 渲染精简只读上下文条与活跃区，无置灰表单墙');

        const expectedModeLabels = {
          en: ['Code', 'Architecture'],
          zh: ['代码', '架构方案'],
          'zh-Hant': ['程式碼', '架構方案'],
          ja: ['コード', '設計・構成'],
          ko: ['코드', '아키텍처'],
          de: ['Code', 'Architektur'],
          es: ['Código', 'Arquitectura'],
          fr: ['Code', 'Architecture'],
          pt: ['Código', 'Arquitetura'],
          ru: ['Код', 'Архитектура'],
          tr: ['Kod', 'Mimari']
        };
        for (const [loc, [expCode, expArch]] of Object.entries(expectedModeLabels)) {
          fixture.uiLocale = loc;
          fixture.revision++;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const ctxStrip = q('#cr-running-context-strip');
          const ctxLineText = (ctxStrip && ctxStrip.querySelector('.running-context-line') && ctxStrip.querySelector('.running-context-line').textContent || '').trim();
          check(Boolean(ctxStrip) && !ctxLineText.startsWith(expArch + ' ·') && !ctxLineText.startsWith(expCode + ' ·'), loc + ' 统一审阅流进行中上下文条省略旧模式前缀: ' + ctxLineText);
          const modeBadge = q('[data-run-mode="architecture"]');
          const stopBtn = q('[data-action="stop-review"]');
          const elapsed = q('.run-elapsed');
          check(!modeBadge && Boolean(stopBtn) && Boolean(elapsed), loc + ' 进行中统一审阅头部不渲染过时 Architecture 徽章，同时展示计时与停止按钮');
          check(stopBtn.getBoundingClientRect().right <= 330, loc + ' 停止按钮超出 330px 视口');
          check(document.documentElement.scrollWidth === 330, loc + ' Architecture 进行中 330px 零横向溢出，实际: ' + document.documentElement.scrollWidth);
        }

        // 4. Settle active run cleanly, clear back to idle -> verify unified 6-option scope select across all 11 locales, then switch conversation -> auto and confirm preserved stored values
        events['cr.runChanged']({
          ...copy(activeArchRun),
          revision: 4,
          reportsComplete: true,
          gate: { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: activeArchRun.launched.map(item => ({ ...item, stage: 'reportReady', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }))
        });
        await tick();
        q('[data-action="clear-run"]').click();
        await tick();
        for (const loc of Object.keys(expectedModeLabels)) {
          fixture.uiLocale = loc;
          fixture.revision++;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(!q('.v3-mode-seg'), loc + ' 统一审阅流不显示冗余模式切换');
          check(scopeSel() && scopeSel().options.length === 6, loc + ' 统一审阅流渲染 6 档范围');
          check(document.documentElement.scrollWidth === 330, loc + ' 空闲态 330px 零横向溢出: ' + document.documentElement.scrollWidth);
        }
        fixture.uiLocale = 'en';
        fixture.revision++;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        scopeSel().value = 'auto';
        scopeSel().dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        check(latest('cr.setReviewPolicy')?.input?.reviewScope === 'auto', '切回 auto 范围调用 cr.setReviewPolicy(reviewScope: auto)');
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.config.reviewMode = 'code';
        fixture.revision++;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        await tick();

        check(scopeSel().value === 'auto', '切回后 auto 激活');
        check(q('#cr-focus-input').placeholder === codePlaceholder, '切回默认模式后恢复原 placeholder');
        check(q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').getAttribute('aria-checked') === 'true', '切回后保留自动修复原值 Reviewers');
        check(q('.stepper-val').textContent.includes('5'), '切回后完整保留原 maxRounds=5');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium hardens M-02/M-03/M-04 scope switch races: focus blur CAS, rapid round-trip, and delayed receipt across workspace switch', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        const scopeSel = () => q('#cr-scope-select');
        const setScope = (val) => {
          const el = scopeSel();
          el.value = val;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };

        // Prepare Workspace A in auto scope with rev 10
        fixture.workspaceProfile = { workspaceKey: '/repo/ws-a', repoKey: '/repo/ws-a', displayName: 'ws-a', source: 'workspace', hasOverride: true, focus: '' };
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.revision = 10;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Intercept cr.setReviewPolicy, cr.setWorkspaceFocus, cr.getState, cr.getScopePreview with manual deferred queues
        const deferred = { setPolicy: [], setFocus: [], getState: [], getScope: [] };
        const origRequest = window.orca.plugin.request;
        const reqLog = [];
        const safeCopy = v => v === undefined ? undefined : copy(v);
        window.orca.plugin.request = function (method, input) {
          reqLog.push({ method, input: safeCopy(input) });
          if (method === 'cr.setReviewPolicy') {
            return new Promise((ok, fail) => deferred.setPolicy.push({ input: safeCopy(input), ok, fail }));
          }
          if (method === 'cr.setWorkspaceFocus') {
            return new Promise((ok, fail) => deferred.setFocus.push({ input: safeCopy(input), ok, fail }));
          }
          if (method === 'cr.getState') {
            return new Promise((ok, fail) => deferred.getState.push({ input: safeCopy(input), ok, fail }));
          }
          if (method === 'cr.getScopePreview') {
            return new Promise((ok, fail) => deferred.getScope.push({ input: safeCopy(input), ok, fail }));
          }
          return origRequest.call(this, method, input);
        };

        // 1. M-04: Focus edit + blur + immediate scope change waits for focus save (zero CAS conflict)
        const focusEl = q('#cr-focus-input');
        focusEl.focus();
        focusEl.value = 'Check multi-region failover';
        focusEl.dispatchEvent(new Event('input', { bubbles: true }));
        focusEl.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        setScope('conversation');
        await tick();
        check(deferred.setFocus.length === 1, 'M-04: focusout 触发 cr.setWorkspaceFocus');
        check(deferred.setPolicy.length === 0, 'M-04: cr.setReviewPolicy 必须等待 focusSavePromise 完成，不得并发提交旧 revision');

        // Resolve focus save (rev 10 -> 11)
        fixture.revision = 11;
        fixture.workspaceProfile.focus = 'Check multi-region failover';
        deferred.setFocus.shift().ok(copy(fixture));
        await tick();
        await tick();

        check(deferred.setPolicy.length === 1, 'M-04: focus 保存完成后发出 cr.setReviewPolicy');
        check(deferred.setPolicy[0].input.expectedRevision === 11, 'M-04: cr.setReviewPolicy 携带最新 revision=11，实际: ' + deferred.setPolicy[0].input.expectedRevision);
        fixture.revision = 12;
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        deferred.setPolicy.shift().ok(copy(fixture));
        await tick();
        await tick();
        check(scopeSel().value === 'conversation', 'M-04: 切换 conversation 成功且无 CAS 冲突');
        while (deferred.getScope.length > 0) {
          deferred.getScope.shift().ok({ reviewMode: 'code', requestedMode: 'conversation', effectiveMode: 'conversation', isGit: true, uncommittedCount: 0, summary: 'conversation', scopeToken: 'tok-a-conv' });
        }
        await tick();

        // 2. M-03: Rapid scope round-trip conversation -> auto -> conversation while write 1 is in flight
        setScope('auto');
        await tick();
        check(deferred.setPolicy.length === 1 && deferred.setPolicy[0].input.reviewScope === 'auto', 'M-03: 第一次切换发出 auto 写入');
        setScope('conversation');
        await tick();
        check(deferred.setPolicy.length === 1, 'M-03: 第二次切换不得并发发出第二个 RPC（严格串行）');

        fixture.revision = 13;
        fixture.config.reviewPolicy.reviewScope = 'auto';
        deferred.setPolicy.shift().ok(copy(fixture));
        await tick();
        await tick();

        check(deferred.setPolicy.length === 1 && deferred.setPolicy[0].input.reviewScope === 'conversation' && deferred.setPolicy[0].input.expectedRevision === 13, 'M-03: 串行队列紧接着提交最后意图 conversation 且使用最新 rev=13');
        fixture.revision = 14;
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        deferred.setPolicy.shift().ok(copy(fixture));
        await tick();
        await tick();
        check(scopeSel().value === 'conversation', 'M-03: 快速往返切换后最终状态精确停留在 conversation');
        while (deferred.getScope.length > 0) {
          deferred.getScope.shift().ok({ reviewMode: 'code', requestedMode: 'conversation', effectiveMode: 'conversation', isGit: true, uncommittedCount: 0, summary: 'conversation', scopeToken: 'tok-a-conv-2' });
        }
        await tick();

        // 3. M-02: Delayed cr.setReviewPolicy receipt from Workspace A must NOT cancel Workspace B's valid scope preview
        setScope('auto');
        await tick();
        check(deferred.setPolicy.length === 1, 'M-02: Workspace A 发起延迟的 cr.setReviewPolicy');
        const delayedWsAWrite = deferred.setPolicy.shift();

        // Switch to Workspace B (rev 20) BEFORE Workspace A's write resolves
        const wsBFixture = copy(fixture);
        wsBFixture.revision = 20;
        wsBFixture.config.reviewMode = 'code';
        wsBFixture.config.reviewPolicy.reviewScope = 'auto';
        wsBFixture.workspaceProfile = { workspaceKey: '/repo/ws-b', repoKey: '/repo/ws-b', displayName: 'ws-b', source: 'workspace', hasOverride: true, focus: '' };
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws:b', displayName: 'ws-b', branch: 'main' } });
        await tick();
        check(deferred.getState.length >= 1, 'M-02: 切到 Workspace B 触发 cr.getState');
        deferred.getState.shift().ok(copy(wsBFixture));
        await tick();
        const wsBScopeReq = deferred.getScope.pop();
        check(Boolean(wsBScopeReq), 'M-02: Workspace B 发出范围预览');
        const scopeCountBeforeStaleReceipt = deferred.getScope.length;

        const staleWsAReceipt = copy(fixture);
        staleWsAReceipt.revision = 15;
        staleWsAReceipt.config.reviewMode = 'code';
        staleWsAReceipt.config.reviewPolicy.reviewScope = 'auto';
        delayedWsAWrite.ok(staleWsAReceipt);
        await tick();
        await tick();

        check(deferred.getScope.length === scopeCountBeforeStaleReceipt, 'M-02: 过期回执不得发出额外 cr.getScopePreview 冲掉 B 的票号');

        wsBScopeReq.ok({ reviewMode: 'code', requestedMode: 'auto', effectiveMode: 'uncommitted', isGit: true, uncommittedCount: 2, summary: 'uncommitted (2 paths)', scopeToken: 'tok-b-code' });
        await tick();
        await tick();
        check(!q('[data-action="run-review"]').disabled, 'M-02: Workspace B 范围预览完整生效且启动按钮保持可用');

        // N-L2: A temporarily missing workspace key must not delay recovery until the idle poll.
        const latestCount = () => reqLog.filter(c => c.method === 'cr.getLatestRun').length;
        const beforeRecovery = latestCount();
        const degraded = copy(wsBFixture);
        degraded.revision = 21;
        degraded.workspaceProfile.workspaceKey = null;
        events['cr.stateChanged'](degraded);
        check(latestCount() === beforeRecovery, 'No restore without a workspace');
        events['cr.stateChanged']({ ...wsBFixture, revision: 22 });
        await tick();
        check(latestCount() === beforeRecovery + 1, 'Restore the recovered workspace exactly once');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders simplified Bot current-conversation panel (no target picker, no repo scope pills), preserves saved Code policy, and has zero overflow across all 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();

        // 1. Normal project workspace: no Bot target bar, native repo scope selector IS visible
        check(!q('.bot-target-bar'), '普通项目工作区不得渲染 Bot Target Bar');
        check(!q('#cr-bot-target-select'), '普通项目工作区不得渲染 Bot 目标下拉框');
        check(Boolean(q('#cr-scope-select')), '普通项目工作区必须渲染仓库范围选择器');

        const deferred = { getScope: [], getLatest: [] };
        const origRequest = window.orca.plugin.request;
        const safeCopy = v => v === undefined ? undefined : copy(v);
        window.orca.plugin.request = function (method, input) {
          if (method === 'cr.getScopePreview') {
            return new Promise((ok, fail) => deferred.getScope.push({ input: safeCopy(input), ok, fail }));
          }
          if (method === 'cr.getLatestRun') {
            return new Promise((ok, fail) => deferred.getLatest.push({ input: safeCopy(input), ok, fail }));
          }
          return origRequest.call(this, method, input);
        };

        // 2. Focus a Bot workspace with saved Code policy (autoFix=true, fixWithReviewer=true, maxRounds=5)
        const botSnap = copy(fixture);
        botSnap.revision = 30;
        botSnap.config.reviewMode = 'code';
        botSnap.config.reviewPolicy.autoFixAndReReview = true;
        botSnap.config.reviewPolicy.allowDirectFixAndReReview = true;
        botSnap.config.reviewPolicy.fixWithReviewer = true;
        botSnap.config.reviewPolicy.maxRounds = 5;
        botSnap.workspaceProfile = { workspaceKey: '/home/.orca/bots/trade', repoKey: null, displayName: 'trade', source: 'global', hasOverride: false, focus: '' };
        botSnap.focusedWorkspace = { isBotWorkspace: true, workspaceId: 'folder:bot-trade', name: 'trade' };
        botSnap.isBotWorkspace = true;
        botSnap.botWorkspace = {
          workspaceId: 'folder:bot-trade',
          name: 'trade',
          path: '/home/.orca/bots/trade'
        };
        events['cr.stateChanged'](copy(botSnap));
        await tick();

        while (deferred.getScope.length > 0) {
          deferred.getScope.shift().ok({
            reviewMode: 'code',
            requestedMode: 'auto',
            effectiveMode: 'non-git',
            isGit: false,
            uncommittedCount: 0,
            summary: 'bot-chat (read-only)',
            scopeToken: 'tok-bot-chat-1',
            workspaceKey: '/home/.orca/bots/trade',
            targetWorkspaceId: 'folder:bot-trade',
            botWorkspaceId: 'folder:bot-trade',
            fixPlanPreview: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
          });
        }
        while (deferred.getLatest.length > 0) deferred.getLatest.shift().ok(null);
        await tick();
        await tick();

        // Simplified Bot UI: NO target picker bar, NO repo scope selector, mode selector visible, Auto-fix & maxRounds hidden without mutating stored policy!
        check(!q('.bot-target-bar'), 'Bot 工作区不得再渲染复杂 Bot Target Bar');
        check(!q('#cr-bot-target-select'), 'Bot 工作区不得再渲染目标项目下拉框');
        check(!q('#cr-scope-select'), 'Bot 当前对话模式必须隐藏不适用的仓库范围选择器');
        check(!q('.v3-mode-seg'), 'Bot 当前对话模式使用统一审阅流，不显示冗余双模式切换');
        check(q('#cr-fix-plan-preview-slot [data-fix-plan-reason]').getAttribute('data-fix-plan-reason') === 'bot-home-readonly', 'Bot 工作区默认展示 bot-home-readonly 提示');
        check(!q('[data-action="set-fix-mode"]'), 'Bot 模式隐藏自动修复选择器而不修改底层策略');
        check(!q('[data-policy-control="max-rounds"]'), 'Bot 模式隐藏 maxRounds 编辑器而不修改底层策略');
        check(!q('[data-action="run-review"]').disabled, 'Bot 当前对话模式下 Start Review 立即可点击');

        // 3. Verify ZERO horizontal overflow at 330px across ALL 11 Orca UI locales in BOTH code & architecture Bot modes
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
        for (const loc of locales) {
          for (const reviewMode of ['code', 'architecture']) {
            botSnap.uiLocale = loc;
            botSnap.config.reviewMode = reviewMode;
            botSnap.revision++;
            events['cr.stateChanged'](copy(botSnap));
            await tick();
            while (deferred.getScope.length > 0) {
              deferred.getScope.shift().ok({
                reviewMode, requestedMode: 'auto', effectiveMode: 'non-git', isGit: false, uncommittedCount: 0,
                summary: reviewMode === 'architecture' ? 'architecture · bot-chat (read-only)' : 'bot-chat (read-only)',
                scopeToken: 'tok-bot-' + loc + '-' + reviewMode,
                workspaceKey: '/home/.orca/bots/trade', targetWorkspaceId: 'folder:bot-trade', botWorkspaceId: 'folder:bot-trade',
                fixPlanPreview: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
              });
            }
            while (deferred.getLatest.length > 0) deferred.getLatest.shift().ok(null);
            await tick();
            check(!q('.bot-target-bar') && !q('#cr-bot-target-select'), loc + ' Bot 工作区不得出现目标选择器');
            check(!q('#cr-scope-select'), loc + ' Bot 工作区不得出现仓库范围选择器');
            check(document.documentElement.scrollWidth === 330, loc + ' (' + reviewMode + ') Bot 模式 330px 零横向溢出，实际: ' + document.documentElement.scrollWidth);
          }
        }

        // 4. Switching back to a normal project workspace restores repo scope selector & Code policy controls intact
        const projSnap = copy(fixture);
        projSnap.revision = botSnap.revision + 1;
        projSnap.uiLocale = 'en';
        projSnap.config.reviewMode = 'code';
        projSnap.config.reviewPolicy.autoFixAndReReview = true;
        projSnap.config.reviewPolicy.allowDirectFixAndReReview = true;
        projSnap.config.reviewPolicy.fixWithReviewer = true;
        projSnap.config.reviewPolicy.maxRounds = 5;
        projSnap.workspaceProfile = { workspaceKey: '/work/trade-contract', repoKey: 'git:/work/trade-contract/.git', displayName: 'main', source: 'workspace', hasOverride: true, focus: '' };
        projSnap.focusedWorkspace = { isBotWorkspace: false, workspaceId: 'wt-trade-contract', name: 'main' };
        projSnap.isBotWorkspace = false;
        events['cr.stateChanged'](copy(projSnap));
        await tick();
        const freshTargetScopeReq = deferred.getScope.pop();
        check(Boolean(freshTargetScopeReq), '切回普通项目工作区后应刷新 cr.getScopePreview');
        freshTargetScopeReq.ok({
          reviewMode: 'code', requestedMode: 'auto', effectiveMode: 'branch', isGit: true, branch: 'feat/escrow-v2', baseline: 'main', commitCount: 3, uncommittedCount: 0,
          summary: 'main..feat/escrow-v2 (3 commits)', scopeToken: 'tok-trade-contract',
          workspaceKey: '/work/trade-contract', targetWorkspaceId: 'wt-trade-contract',
          fixPlanPreview: { executor: 'reviewer', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true }
        });
        while (deferred.getLatest.length > 0) deferred.getLatest.shift().ok(null);
        await tick();
        await tick();

        check(Boolean(q('#cr-scope-select')), '切回普通项目后恢复仓库范围选择器');
        check(q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').getAttribute('aria-checked') === 'true', '切回普通项目后恢复 Reviewers 自动修复模式');
        q('[data-action="toggle-options-drawer"]').click();
        await tick();
        check(Boolean(q('[data-policy-control="max-rounds"]')) && q('.stepper-val').textContent.includes('5'), '切回普通项目后恢复 maxRounds=5');
        check(q('.v3-scope-meta-text').textContent.includes('feat/escrow-v2'), '切回普通项目后展示 trade-contract 审阅范围');
        check(!q('[data-action="run-review"]').disabled, '切回普通项目后 Start Review 可用');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium guards Bot workspace switching, F1+F2 focus drain on mode change, failed restore UI clearing, preview mismatch rejection, and launch Bot identity', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();

        const deferred = { setFocus: [], getScope: [], getLatest: [], getRunStatus: [], runReview: [], getState: [] };
        const origRequest = window.orca.plugin.request;
        const safeCopy = v => v === undefined ? undefined : copy(v);
        window.orca.plugin.request = function (method, input) {
          if (method === 'cr.setWorkspaceFocus') return new Promise((ok, fail) => deferred.setFocus.push({ input: safeCopy(input), ok, fail }));
          if (method === 'cr.getScopePreview') return new Promise((ok, fail) => deferred.getScope.push({ input: safeCopy(input), ok, fail }));
          if (method === 'cr.getLatestRun') return new Promise((ok, fail) => deferred.getLatest.push({ input: safeCopy(input), ok, fail }));
          if (method === 'cr.getRunStatus') return new Promise((ok, fail) => deferred.getRunStatus.push({ input: safeCopy(input), ok, fail }));
          if (method === 'cr.runReview') return new Promise((ok, fail) => deferred.runReview.push({ input: safeCopy(input), ok, fail }));
          if (method === 'cr.getState') return new Promise((ok, fail) => deferred.getState.push({ input: safeCopy(input), ok, fail }));
          return origRequest.call(this, method, input);
        };

        const makeBotSnap = (rev, botName, focusText, reviewMode) => {
          const s = copy(fixture);
          s.revision = rev;
          s.uiLocale = 'en';
          s.config.reviewMode = reviewMode || 'code';
          s.isBotWorkspace = true;
          s.focusedWorkspace = { isBotWorkspace: true, workspaceId: 'folder:bot-' + botName, name: botName };
          s.workspaceProfile = {
            workspaceKey: '/home/.orca/bots/' + botName,
            repoKey: null,
            displayName: botName,
            source: 'workspace',
            hasOverride: true,
            focus: focusText || ''
          };
          s.botWorkspace = {
            workspaceId: 'folder:bot-' + botName,
            name: botName,
            path: '/home/.orca/bots/' + botName
          };
          return s;
        };

        // 1. Start in Bot Alpha with an active running Bot-chat review
        events['cr.stateChanged'](makeBotSnap(98, 'alpha', 'initial'));
        await tick();
        while (deferred.getScope.length > 0) {
          deferred.getScope.shift().ok({
            reviewMode: 'code', requestedMode: 'auto', effectiveMode: 'non-git', isGit: false, uncommittedCount: 0,
            summary: 'bot-chat (read-only)', scopeToken: 'tok-alpha-98',
            workspaceKey: '/home/.orca/bots/alpha', targetWorkspaceId: 'folder:bot-alpha', botWorkspaceId: 'folder:bot-alpha',
            fixPlanPreview: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
          });
        }
        const activeRunForAlpha = {
          runId: 'run-bot-alpha-active',
          revision: 1,
          clientRequestId: 'req-bot-alpha-active',
          round: 1,
          maxRounds: 1,
          startedAt: Date.now() - 5000,
          project: 'alpha',
          workspacePath: '/home/.orca/bots/alpha',
          workspaceId: 'folder:bot-alpha',
          isBotHomeOnly: true,
          dispatchSettled: true,
          ownerPid: 1,
          hostId: 'local',
          kind: 'folder',
          branch: '',
          reportDir: '/tmp/reports/alpha/run-bot-alpha-active',
          focus: 'initial',
          reviewMode: 'code',
          reviewScope: 'auto',
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex'],
          actual: [],
          failed: [],
          reportsComplete: false,
          launched: [{
            agent: 'codex', status: 'accepted', stage: 'promptDelivered',
            requested: { model: 'gpt-6.2-astra', effort: 'high' }, effective: { model: 'gpt-6.2-astra', effort: 'high' },
            reportPath: '/tmp/reports/alpha/run-bot-alpha-active/codex-review.md', liveState: 'working'
          }]
        };
        while (deferred.getLatest.length > 0) deferred.getLatest.shift().ok(copy(activeRunForAlpha));
        await tick();
        await tick();
        check(Boolean(q('.run-progress')), 'Bot Alpha 活跃运行卡片应渲染');
        check(!q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && !q('#cr-options-drawer') && q('#cr-idle-launch-card')?.dataset.viewCard === 'running' && Boolean(q('#cr-running-context-strip')), 'Bot Home 活跃运行仅展示精简只读上下文条与活跃审阅区');

        q('[data-action="poll-run"]').click();
        deferred.getLatest.shift().ok(null);
        await tick();
        const lateStatusAlpha = deferred.getRunStatus.shift();
        check(lateStatusAlpha?.input.clientRequestId === activeRunForAlpha.clientRequestId, 'Capture an outstanding Alpha status poll');

        // 2. Switch to Bot Beta -> immediately clears Alpha run UI even if Beta getLatestRun fails, and ignores late Alpha poll!
        events['cr.stateChanged'](makeBotSnap(103, 'beta', 'beta focus'));
        await tick();
        await tick();

        check(!q('.run-progress'), '切换到 Bot Beta 后必须立即清除 Bot Alpha 的旧运行卡片');
        lateStatusAlpha.ok(copy(activeRunForAlpha));
        check(deferred.getLatest.length >= 1, '切换到 Bot Beta 发起 cr.getLatestRun');
        while (deferred.getLatest.length > 0) deferred.getLatest.shift().fail(new Error('Beta getLatestRun timeout'));
        await tick();
        await tick();

        check(!q('.run-progress'), 'Beta getLatestRun 失败后依然不得残留 Alpha 运行状态');
        check(deferred.getRunStatus.length === 0, '不得用旧 requestId 轮询 Alpha 状态');

        // 3. R3-M03 (unlocked Bot Beta idle): focus blur saves F2 and preserves F2 on revision conflict
        const draft = q('#cr-focus-input');
        const edit = value => {
          draft.focus();
          draft.value = value;
          draft.dispatchEvent(new Event('input', { bubbles: true }));
        };
        edit('Saved F1');
        draft.blur();
        edit('  Unsaved F2  ');
        check(deferred.setFocus[0]?.input.focus === 'Saved F1', 'F1 must be in flight');
        deferred.setFocus.shift().ok(makeBotSnap(104, 'beta', 'Saved F1'));
        await tick();

        draft.blur();
        await tick();
        check(deferred.setFocus[0]?.input.focus === '  Unsaved F2  ', 'Blur must flush F2');
        deferred.setFocus.shift().fail(new Error('Config revision changed'));
        await tick();
        deferred.getState.shift().ok(makeBotSnap(105, 'beta', 'Saved F1'));
        await tick();
        check(!calls.some(c => c.method === 'cr.runReview'), 'A conflicting snapshot must not trigger launch');
        check(q('#cr-focus-input').value === '  Unsaved F2  ', 'Preserve F2 on conflict');
        // Clear pending unsaved F2 back to Saved F1 before launch check
        edit('Saved F1');
        draft.blur();
        if (deferred.setFocus.length > 0) deferred.setFocus.shift().ok(makeBotSnap(106, 'beta', 'Saved F1'));
        await tick();
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();

        // 4. Mismatched botWorkspaceId / workspaceKey in cr.getScopePreview response MUST be rejected by panel!
        const scopeReqForBeta = deferred.getScope.pop();
        check(Boolean(scopeReqForBeta), '切到 Beta 后存在待处理 cr.getScopePreview');
        scopeReqForBeta.ok({
          reviewMode: 'code', requestedMode: 'auto', effectiveMode: 'non-git', isGit: false, uncommittedCount: 0,
          summary: 'MISMATCHED-ALPHA-PREVIEW', scopeToken: 'tok-wrong-alpha',
          workspaceKey: '/home/.orca/bots/alpha', targetWorkspaceId: 'folder:bot-alpha', botWorkspaceId: 'folder:bot-alpha',
          fixPlanPreview: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
        });
        await tick();
        check(q('[data-action="run-review"]').disabled, '不匹配的 scope preview 不得启用 Start Review');

        // Trigger fresh scope preview for Beta and click Start Review -> verify expectedTargetWorkspaceKey & expectedBotWorkspaceId!
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();
        const validScopeBeta = deferred.getScope.pop();
        check(Boolean(validScopeBeta), 'Beta 应有可解析的 scope preview');
        validScopeBeta.ok({
          reviewMode: 'code', requestedMode: 'auto', effectiveMode: 'non-git', isGit: false, uncommittedCount: 0,
          summary: 'bot-chat (read-only)', scopeToken: 'tok-beta-valid',
          workspaceKey: '/home/.orca/bots/beta', targetWorkspaceId: 'folder:bot-beta', botWorkspaceId: 'folder:bot-beta',
          fixPlanPreview: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
        });
        while (deferred.getLatest.length > 0) deferred.getLatest.shift().ok(null);
        await tick();
        await tick();

        const runBtn = q('[data-action="run-review"]');
        check(!runBtn.disabled, '有效预览到达后 Start Review 可点击');
        runBtn.click();
        await tick();
        await tick();
        check(deferred.runReview.length === 1, '点击 Start Review 触发 cr.runReview');
        check(deferred.runReview[0].input.expectedTargetWorkspaceKey === '/home/.orca/bots/beta', 'cr.runReview 必须携带 expectedTargetWorkspaceKey');
        check(deferred.runReview[0].input.expectedBotWorkspaceId === 'folder:bot-beta', 'cr.runReview 必须携带 expectedBotWorkspaceId');
        check(deferred.runReview[0].input.expectedScopeToken === 'tok-beta-valid', 'cr.runReview 必须携带最新 scopeToken');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders Phase 1 O1/O2/O4/O5/O7/O12-R9 states, sign-off RPC, and zero overflow across all 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        await tick();
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
        let rev = 10;

        // 1. O1: unparsed non-blocked report -> warning row (never green is-done/is-pass), non-green banner, unparsed notice
        const unparsedRun = {
          runId: 'run-p1-o1',
          revision: 1,
          clientRequestId: 'p1-o1-req-0001',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 4000,
          completedAt: Date.now() - 1000,
          project: 'demo',
          workspaceId: 'wt-p1',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          reportDir: '/tmp/reports/demo/run-p1-o1',
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          gate: {
            verdict: 'INCOMPLETE',
            reason: 'unparsedReport',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 0, unparsedCount: 2, unparsedSlots: ['codex', 'claude'],
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-p1-o1/codex-review.md',
              findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 }
            },
            {
              agent: 'claude', status: 'accepted', stage: 'reportReady',
              requested: { model: 'claude-sonnet' }, effective: { model: 'claude-sonnet' },
              reportPath: '/tmp/reports/demo/run-p1-o1/claude-review.md',
              findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 }
            }
          ]
        };
        window.nextLatestRun = copy(unparsedRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'wt-p1', displayName: 'demo', branch: 'main' } });
        await tick();
        await tick();
        await tick();
        check(Boolean(q('[data-unparsed-notice="true"]')), 'O1: unparsed notice must render');
        check(
          !q('.run-verdict-badge').classList.contains('is-pass') &&
            !q('.run-bar-fill').classList.contains('is-pass') &&
            !q('.run-total-metric.is-pass'),
          'O1: 0-parsed banner must NEVER have green is-pass styling'
        );
        const unparsedRows = all('.run-agent-row');
        check(unparsedRows.length === 2, 'O1: both reviewer rows rendered');
        for (const row of unparsedRows) {
          check(!row.classList.contains('is-done') && !row.classList.contains('is-pass'), 'O1: unparsed row must NOT show green is-done/is-pass');
        }
        check(document.documentElement.scrollWidth === 330, 'O1: zero overflow at 330px');

        // 2. O2: full-repo coverage tags + incomplete coverage notice
        const coverageRun = {
          ...copy(unparsedRun),
          runId: 'run-p1-o2',
          revision: 2,
          reviewScope: 'full-repo',
          gate: {
            verdict: 'PASS_WITH_NOTES',
            reason: 'incompleteCoverage',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 2, coverageStatus: 'partial',
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-p1-o2/codex-review.md',
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 },
              coverage: { status: 'complete', complete: true, skipped: [] }
            },
            {
              agent: 'claude', status: 'accepted', stage: 'reportReady',
              requested: { model: 'claude-sonnet' }, effective: { model: 'claude-sonnet' },
              reportPath: '/tmp/reports/demo/run-p1-o2/claude-review.md',
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 },
              coverage: { status: 'partial', complete: false, skipped: [{ path: 'panel/index.html', reason: 'too large' }] }
            }
          ]
        };
        events['cr.runChanged'](copy(coverageRun));
        await tick();
        check(all('.run-cov-tag').length === 2, 'O2: per-reviewer coverage tags rendered');
        check(Boolean(q('[data-coverage-notice="true"]')) && q('[data-coverage-notice="true"]').textContent.includes('panel/index.html'), 'O2: incomplete coverage notice lists skipped path');
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const tipEl = q('[data-coverage-tip="true"]');
          check(Boolean(tipEl) && tipEl.textContent.trim().length > 0, 'O2: incomplete coverage tip renders in locale ' + loc);
          if (loc === 'en') {
            check(
              tipEl.textContent.trim() === 'Tip: For large or skipped files, use diff or module-scoped reviews; splitting oversized core files by responsibility can also improve review depth.',
              'O2: en tip copy matches exact text'
            );
          } else if (loc === 'zh') {
            check(
              tipEl.textContent.trim() === '提示：对跳过或抽查的大文件，可改用变更范围或按模块定向深审；长期也可按职责拆分超大核心文件以提升审阅深度。',
              'O2: zh tip copy matches exact text'
            );
          }
          check(document.documentElement.scrollWidth === 330, 'O2: zero overflow at 330px with coverage tip in locale ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }
        // O2 undeclared coverage also renders tip
        const undeclaredCoverageRun = {
          ...copy(coverageRun),
          runId: 'run-p1-o2-undeclared',
          revision: 201,
          gate: { ...coverageRun.gate, coverageStatus: 'undeclared' },
          launched: [
            {
              ...copy(coverageRun.launched[0]),
              coverage: { status: 'undeclared' }
            }
          ]
        };
        events['cr.runChanged'](copy(undeclaredCoverageRun));
        await tick();
        check(Boolean(q('[data-coverage-tip="true"]')), 'O2: undeclared coverage renders tip');
        check(document.documentElement.scrollWidth === 330, 'O2: zero overflow at 330px on undeclared coverage');
        // O2 complete coverage hides notice & tip
        const completeCoverageRun = {
          ...copy(coverageRun),
          runId: 'run-p1-o2-complete',
          revision: 202,
          gate: { ...coverageRun.gate, verdict: 'PASS', reason: 'clean', coverageStatus: 'complete' },
          launched: [
            { ...copy(coverageRun.launched[0]), coverage: { status: 'complete', complete: true, skipped: [] } },
            { ...copy(coverageRun.launched[1]), coverage: { status: 'complete', complete: true, skipped: [] } }
          ]
        };
        events['cr.runChanged'](copy(completeCoverageRun));
        await tick();
        check(!q('[data-coverage-notice="true"]') && !q('[data-coverage-tip="true"]'), 'O2: complete coverage hides notice and tip');
        // O2 notApplicable (branch scope) hides notice & tip
        const diffCoverageRun = {
          ...copy(coverageRun),
          runId: 'run-p1-o2-diff',
          revision: 203,
          reviewScope: 'branch',
          gate: { ...coverageRun.gate, verdict: 'PASS', reason: 'clean', coverageStatus: 'notApplicable' }
        };
        events['cr.runChanged'](copy(diffCoverageRun));
        await tick();
        check(!q('[data-coverage-notice="true"]') && !q('[data-coverage-tip="true"]'), 'O2: notApplicable coverage hides notice and tip');

        // 3. O4 + O5: authorRejectedFindings NEEDS_SIGN_OFF -> sign-off bar across 11 locales -> click invokes cr.signOffRun -> userSignedOff
        const signOffRun = {
          ...copy(unparsedRun),
          runId: 'run-p1-o5',
          revision: 3,
          fixHandoff: {
            mode: 'multiAgentCrossReview',
            fixerRole: 'origin',
            fixer: 'claude',
            queue: [{ agent: 'claude', role: 'origin', phase: 'skipped', reportPath: '/tmp/reports/demo/run-p1-o5/fix-summary-claude.md', reason: 'Verified unreachable branch in unit tests' }],
            reReviewers: ['codex'],
            phase: 'skipped',
            startedAt: Date.now() - 2000,
            completedAt: Date.now() - 1000,
            reportPath: '/tmp/reports/demo/run-p1-o5/fix-summary-claude.md',
            reason: 'Verified unreachable branch in unit tests'
          },
          gate: {
            verdict: 'NEEDS_SIGN_OFF',
            reason: 'authorRejectedFindings',
            high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1,
            parsedCount: 1, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-p1-o5/codex-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1 }
            }
          ]
        };
        events['cr.runChanged'](copy(signOffRun));
        await tick();
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(Boolean(q('#cr-hero-card[data-view-card="signoff"]')) && Boolean(q('[data-action="sign-off-run"]')), 'O5: sign-off hero card rendered in locale ' + loc);
          check(document.documentElement.scrollWidth === 330, 'O5: zero overflow at 330px in locale ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }
        // Click Approve button -> verify cr.signOffRun RPC call & transition to signed-off badge
        q('[data-action="sign-off-run"]').click();
        await tick();
        const signCall = calls.filter(c => c.method === 'cr.signOffRun').at(-1);
        check(Boolean(signCall) && signCall.input.runId === 'run-p1-o5' && signCall.input.round === 1, 'O5: clicking sign-off button calls cr.signOffRun with runId & round');
        pending['cr.signOffRun'].ok({
          ...copy(signOffRun),
          revision: 4,
          userSignOff: {
            runId: 'run-p1-o5',
            round: 1,
            signedOffAt: Date.now(),
            previousReason: 'authorRejectedFindings',
            signedOffBlockingCount: 1,
            signedOffLowCount: 0
          },
          gate: { ...signOffRun.gate, verdict: 'PASS_WITH_NOTES', reason: 'userSignedOff' }
        });
        await tick();
        check(!q('#cr-hero-card[data-view-card="signoff"]'), 'O5: sign-off hero card exits after sign-off');
        check(Boolean(q('[data-signoff-done="true"]')), 'O5: signed-off confirmation renders');

        // 4. O7 + O12 Req 9: convergence-locked regression notice + single-reviewer unverified fix notice across all 11 locales
        const regAndSingleRun = {
          ...copy(signOffRun),
          runId: 'run-p1-o7-o12',
          revision: 5,
          round: 2,
          previousRunId: 'run-p1-prev',
          convergenceLocked: true,
          previousBlockingCount: 2,
          fixPlan: {
            executor: 'reviewer',
            agent: 'codex',
            slotId: 'codex',
            reason: 'ok',
            autoFixRequested: true,
            fixWithReviewerRequested: true,
            hasIndependentReReview: false
          },
          fixHandoff: {
            mode: 'singleDirectFix',
            fixerRole: 'reviewer',
            fixer: 'codex',
            queue: [{ agent: 'codex', role: 'reviewer', phase: 'fixed', filesChanged: 1, reportPath: '/tmp/reports/demo/run-p1-o7-o12/fix-summary-codex.md' }],
            reReviewers: [],
            phase: 'completed',
            startedAt: Date.now() - 2000,
            completedAt: Date.now() - 1000,
            reportPath: '/tmp/reports/demo/run-p1-o7-o12/fix-summary-codex.md',
            filesChanged: 1
          },
          gate: {
            verdict: 'PASS',
            reason: 'clean',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 1, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-p1-o7-o12/codex-review.md',
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 }
            }
          ]
        };
        events['cr.runChanged'](copy(regAndSingleRun));
        await tick();
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const regEl = q('[data-regression-notice="true"]');
          const unvEl = q('[data-unverified-fix-notice="true"]');
          check(Boolean(regEl) && regEl.textContent.includes('2'), 'O7: regression notice with count 2 renders in locale ' + loc);
          check(Boolean(unvEl), 'O12-R9: single-reviewer unverified fix notice renders in locale ' + loc);
          check(document.documentElement.scrollWidth === 330, 'O7+O12-R9: zero overflow at 330px in locale ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders Batch 2 per-finding ledger triage, missingVerification, O7 n/N progress, inline reason, legacy compatibility, and zero overflow across 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        await tick();
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
        let rev = 50;

        // 1. Ledger run with 2 blocking findings (RD-001 with evidence, RD-002 missing evidence) + missingVerification notice + O7 1/2 progress
        const baseLedgerRun = {
          runId: 'run-b2-ledger',
          revision: 1,
          clientRequestId: 'b2-ledger-req-0001',
          round: 2,
          maxRounds: 3,
          previousRunId: 'run-b2-r1',
          convergenceLocked: true,
          previousBlockingCount: 2,
          startedAt: Date.now() - 4000,
          completedAt: Date.now() - 1000,
          project: 'demo',
          workspaceId: 'wt-b2',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          reportDir: '/tmp/reports/demo/run-b2-ledger',
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          findingsLedger: {
            schemaVersion: 1,
            runId: 'run-b2-ledger',
            round: 2,
            previousRunId: 'run-b2-r1',
            updatedAt: '2026-01-02T00:00:00.000Z',
            missingVerificationSlots: ['claude'],
            missingVerificationIssueIds: ['RD-002'],
            entries: [
              {
                issueId: 'RD-001',
                severity: 'high',
                file: 'src/auth.ts',
                line: 42,
                title: 'Missing signature check on refresh token',
                evidence: 'Unsigned JWT bypasses line 42',
                sources: ['codex', 'claude'],
                firstSeenRound: 1,
                lastSeenRound: 2,
                observations: [],
                validity: 'confirmed',
                disposition: 'fixed',
                verification: 'passed',
                requiresVerification: true,
                history: []
              },
              {
                issueId: 'RD-002',
                severity: 'medium',
                file: 'src/client.ts',
                line: 18,
                title: 'Missing HTTP timeout guard',
                missingEvidence: true,
                sources: ['codex'],
                firstSeenRound: 1,
                lastSeenRound: 2,
                observations: [],
                validity: 'disputed',
                validityActor: 'codex',
                validityReason: 'Direct caller still bypasses timeout',
                disposition: 'none',
                verification: 'unverified',
                requiresVerification: true,
                history: []
              }
            ]
          },
          gate: {
            verdict: 'INCOMPLETE',
            reason: 'missingVerification',
            high: 0, medium: 1, low: 0, info: 0, blocking: 1, advisory: 0, total: 1,
            parsedCount: 2,
            missingVerificationSlots: ['claude'],
            missingVerificationIssueIds: ['RD-002'],
            verifiedBlockingCount: 1,
            trackedBlockingCount: 2,
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-b2-ledger/codex-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, advisory: 0, total: 1 }
            },
            {
              agent: 'claude', status: 'accepted', stage: 'reportReady',
              requested: { model: 'claude-sonnet' }, effective: { model: 'claude-sonnet' },
              reportPath: '/tmp/reports/demo/run-b2-ledger/claude-review.md',
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0 }
            }
          ]
        };

        window.nextLatestRun = copy(baseLedgerRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'wt-b2', displayName: 'demo', branch: 'main' } });
        await tick();
        await tick();
        await tick();

        check(Boolean(q('[data-ledger-findings="true"]')), 'Ledger findings container must render');
        check(all('.run-finding-row.is-ledger').length === 2, 'Both RD-001 and RD-002 ledger rows must render');
        check(q('[data-issue-id="RD-001"]').textContent.includes('RD-001'), 'RD-001 issueId rendered');
        check(Boolean(q('[data-issue-id="RD-002"] [data-no-evidence="true"]')), 'RD-002 missingEvidence pill rendered');
        check(Boolean(q('[data-missing-verification-notice="true"]')), 'missingVerification notice rendered');
        check(q('[data-missing-verification-notice="true"]').textContent.includes('RD-002'), 'missingVerification names RD-002');
        check(Boolean(q('[data-regression-notice="true"]')) && q('[data-regression-notice="true"]').textContent.includes('1 / 2'), 'O7 n/N progress rendered');

        // 2. Click Fix on RD-002 -> calls cr.setFindingDecision(to_fix), then toggle active Fix -> reset
        const fixBtn = q('[data-issue-id="RD-002"] [data-action="triage-finding"][data-triage-action="to_fix"]');
        check(Boolean(fixBtn), 'Fix button present on RD-002');
        fixBtn.click();
        await tick();
        const fixCall = calls.filter(c => c.method === 'cr.setFindingDecision').at(-1);
        check(Boolean(fixCall) && fixCall.input.issueId === 'RD-002' && fixCall.input.action === 'to_fix', 'Fix click invokes cr.setFindingDecision(to_fix)');
        const afterFixRun = copy(baseLedgerRun);
        afterFixRun.revision = 2;
        afterFixRun.findingsLedger.entries[1].validity = 'confirmed';
        afterFixRun.findingsLedger.entries[1].validityActor = 'user';
        afterFixRun.findingsLedger.entries[1].disposition = 'to_fix';
        afterFixRun.findingsLedger.entries[1].dispositionActor = 'user';
        pending['cr.setFindingDecision'].ok(afterFixRun);
        await tick();
        const activeFixBtn = q('[data-issue-id="RD-002"] [data-action="triage-finding"][data-triage-action="reset"]');
        check(Boolean(activeFixBtn) && activeFixBtn.classList.contains('is-active'), 'Active Fix button switches to toggle-reset');

        // 3. Click Reject on RD-002 -> opens compact inline reason form -> verify 330px zero overflow across ALL 11 locales with open form!
        const rejectBtn = q('[data-issue-id="RD-002"] [data-action="triage-finding"][data-triage-action="rejected"]');
        rejectBtn.click();
        await tick();
        check(Boolean(q('[data-triage-reason-form="RD-002"]')), 'Clicking Reject opens inline reason form');
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth === 330, 'Batch 2 ledger + open reason form zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }
        // Switch back to en, type reason, click Apply -> calls cr.setFindingDecision(rejected, reason)
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const reasonInput = q('[data-triage-reason-input="RD-002"]');
        reasonInput.value = 'Internal only';
        reasonInput.dispatchEvent(new Event('input', { bubbles: true }));
        q('[data-action="triage-finding-confirm"][data-issue-id="RD-002"]').click();
        await tick();
        const rejectCall = calls.filter(c => c.method === 'cr.setFindingDecision').at(-1);
        check(Boolean(rejectCall) && rejectCall.input.action === 'rejected' && rejectCall.input.reason === 'Internal only', 'Apply submits rejected decision with inline reason');
        const passedRun = copy(baseLedgerRun);
        passedRun.revision = 3;
        delete passedRun.findingsLedger.missingVerificationSlots;
        delete passedRun.findingsLedger.missingVerificationIssueIds;
        passedRun.findingsLedger.entries[1].validity = 'rejected';
        passedRun.findingsLedger.entries[1].validityActor = 'user';
        passedRun.findingsLedger.entries[1].validityReason = 'Internal only';
        passedRun.gate = {
          verdict: 'PASS_WITH_NOTES',
          reason: 'userTriaged',
          high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
          parsedCount: 2, verifiedBlockingCount: 1, trackedBlockingCount: 2,
          reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true
        };
        pending['cr.setFindingDecision'].ok(passedRun);
        await tick();
        check(!q('[data-triage-reason-form="RD-002"]'), 'Inline reason form closes after submit');
        check(q('.run-verdict-badge').textContent.includes('Pass w/ notes'), 'Verdict updates immediately to Pass w/ notes');

        // 4. Accept risk + Enter key submission
        q('[data-issue-id="RD-002"] [data-action="triage-finding"][data-triage-action="accepted_risk"]').click();
        await tick();
        const riskInput = q('[data-triage-reason-input="RD-002"]');
        riskInput.value = 'Acceptable risk';
        riskInput.dispatchEvent(new Event('input', { bubbles: true }));
        riskInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await tick();
        const riskCall = calls.filter(c => c.method === 'cr.setFindingDecision').at(-1);
        check(Boolean(riskCall) && riskCall.input.action === 'accepted_risk' && riskCall.input.reason === 'Acceptable risk', 'Enter submits accepted_risk with reason');
        pending['cr.setFindingDecision'].ok(copy(passedRun));
        await tick();

        // 5. Legacy no-ledger run compatibility: renders dedupedFindings cleanly without ledger controls
        const legacyRun = copy(passedRun);
        legacyRun.runId = 'run-b2-legacy';
        legacyRun.revision = 4;
        delete legacyRun.findingsLedger;
        legacyRun.dedupedFindings = [
          { id: 'f1', severity: 'medium', file: 'src/old.ts', line: 10, title: 'Legacy finding without ledger', sources: ['codex'], status: 'open' }
        ];
        events['cr.runChanged'](legacyRun);
        await tick();
        check(!q('[data-ledger-findings="true"]'), 'Legacy run does not render ledger container');
        check(all('.run-finding-row').length === 1 && q('.run-finding-title').textContent.includes('Legacy finding without ledger'), 'Legacy dedupedFindings still render cleanly');
        check(document.documentElement.scrollWidth === 330, 'Legacy run zero overflow at 330px');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders Batch 3 retry-missing, settle-valid, retry-all buttons, carried badges, baseline drift fallback, and zero overflow across 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.workspaceProfile = { workspaceKey: 'ws-b3', source: 'workspace', hasOverride: true, displayName: 'demo', focus: '' };

        // 1. INCOMPLETE (unparsedReport) with 1 carried-forward eligible slot + 1 missing slot
        const unparsedRun = {
          runId: 'run-b3-unparsed',
          revision: 1,
          clientRequestId: 'req-b3-1',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 40000,
          completedAt: Date.now() - 2000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          workspaceId: 'wt-b3',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/demo/run-b3-unparsed',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          scopeToken: 'scope-auto',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          gate: {
            verdict: 'INCOMPLETE',
            reason: 'unparsedReport',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 1, unparsedCount: 1, unparsedSlots: ['claude'],
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/demo/run-b3-unparsed/codex-review.md',
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
            },
            {
              agent: 'claude', status: 'accepted', stage: 'reportReady',
              requested: { model: 'claude-sonnet' }, effective: { model: 'claude-sonnet' },
              reportPath: '/tmp/reports/demo/run-b3-unparsed/claude-review.md',
              findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
            }
          ]
        };
        window.nextRetryPreview = {
          eligible: true,
          sourceRunId: 'run-b3-unparsed',
          sourceRound: 1,
          carriedForwardSlots: ['codex'],
          rerunSlots: ['claude']
        };
        fixture.retryPreview = copy(window.nextRetryPreview);
        window.nextLatestRun = copy(unparsedRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'wt-b3', displayName: 'demo', branch: 'main' } });
        await tick();
        await tick();
        await tick();

        const primaryBtn = q('[data-action="run-review"]');
        const retryAllBtn = q('[data-action="retry-all-review"]');
        check(Boolean(q('#cr-hero-card[data-view-card="retry"]')) && Boolean(q('[data-retry-current-settings="true"]')), 'Retry hero card explicitly labels current settings');
        check(Boolean(primaryBtn) && primaryBtn.textContent.includes('Retry 1 missing'), 'Primary button shows Retry 1 missing: ' + (primaryBtn && primaryBtn.textContent));
        check(Boolean(retryAllBtn) && retryAllBtn.textContent.includes('Rerun all'), 'Secondary button shows Rerun all');

        // Verify ALL 11 locales render retry buttons cleanly with zero horizontal overflow at 330px!
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const pBtn = q('[data-action="run-review"]');
          const aBtn = q('[data-action="retry-all-review"]');
          check(Boolean(pBtn) && Boolean(aBtn), 'Both retry buttons rendered in ' + loc);
          const aRect = aBtn.getBoundingClientRect();
          check(aRect.right <= 330, 'Rerun all button must stay within 330px viewport in ' + loc + ' (right=' + aRect.right + ')');
          check(document.documentElement.scrollWidth === 330, 'Batch 3 retry buttons zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // Verify zh exact copy
        fixture.uiLocale = 'zh';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="run-review"]').textContent.includes('补跑 1 个代理'), 'zh primary button shows 补跑 1 个代理');
        check(q('[data-action="retry-all-review"]').textContent.includes('全部重跑'), 'zh secondary button shows 全部重跑');

        // 2. Click Retry all -> sends retryScope: 'all'
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        q('[data-action="retry-all-review"]').click();
        await tick();
        const retryAllCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(retryAllCall) && retryAllCall.input.retryScope === 'all', 'Retry all click sends retryScope: all');
        const retriedRun = copy(unparsedRun);
        retriedRun.runId = 'run-b3-retried';
        retriedRun.clientRequestId = retryAllCall.input.clientRequestId;
        retriedRun.retryOfRunId = 'run-b3-unparsed';
        retriedRun.retryScope = 'missing';
        retriedRun.carriedForwardSlots = [{ slotId: 'codex', sourceRunId: 'run-b3-unparsed', elapsedMs: 180000 }];
        retriedRun.rerunSlots = ['claude'];
        retriedRun.launched[0].carriedForward = true;
        retriedRun.launched[0].carriedForwardFromRunId = 'run-b3-unparsed';
        retriedRun.launched[1].findings = { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 };
        retriedRun.gate = {
          verdict: 'INCOMPLETE',
          reason: 'missingVerification',
          high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
          parsedCount: 2, missingVerificationSlots: ['claude'], missingVerificationIssueIds: ['RD-001'],
          reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true
        };
        pending['cr.runReview'].ok(retriedRun);
        await tick();

        // Verify Carried badge rendered on codex row + zero overflow across all 11 locales
        check(Boolean(q('[data-progress-agent="codex"] [data-carried-forward="true"]')), 'Carried badge rendered on codex row');
        check(!q('[data-progress-agent="claude"] [data-carried-forward="true"]'), 'Non-carried claude row has no Carried badge');

        // 3. Zero-rerun preview (user unchecked missing reviewer) -> shows Settle valid (1) / 沿用有效报告结算
        fixture.config.reviewers = ['codex'];
        fixture.retryPreview = {
          eligible: true,
          sourceRunId: 'run-b3-retried',
          sourceRound: 2,
          carriedForwardSlots: ['codex'],
          rerunSlots: [],
          zeroRerunSettle: true
        };
        window.nextRetryPreview = copy(fixture.retryPreview);
        fixture.uiLocale = 'zh';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="run-review"]').textContent.includes('使用已有报告汇总'), 'zh zero-rerun button shows 使用已有报告汇总');
        check(q('[data-progress-agent="codex"] [data-carried-forward="true"]').textContent.trim() === '沿用', 'zh Carried tag shows 沿用');
        check(document.documentElement.scrollWidth === 330, 'zh zero-rerun + Carried badge zero overflow at 330px');

        // Click primary Retry missing / Settle valid -> sends retryScope: 'missing'
        q('[data-action="run-review"]').click();
        await tick();
        const settleCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(settleCall) && settleCall.input.retryScope === 'missing', 'Primary retry click sends retryScope: missing');
        pending['cr.runReview'].ok(copy(retriedRun));
        await tick();

        // 4. Baseline drift fallback -> hides Retry all and promotes Start new review (R1) with explanation
        fixture.uiLocale = 'en';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.retryPreview = {
          eligible: false,
          sourceRunId: 'run-b3-retried',
          sourceRound: 2,
          carriedForwardSlots: [],
          rerunSlots: ['codex', 'claude'],
          fallbackReason: 'baseline-changed'
        };
        window.nextRetryPreview = copy(fixture.retryPreview);
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('[data-action="retry-all-review"]'), 'Baseline-changed fallback hides Retry all button');
        check(Boolean(q('[data-action="new-review"]')) && q('[data-action="run-review"]').textContent.includes('Rerun all'), 'Baseline-changed fallback promotes Start new review + Rerun all');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium removes active architecture lens badges, enables interactive maxRounds, renders multi-round peer cross-review phases/outcomes, handles legacy runs safely, and has zero overflow across all 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        fixture.config.reviewMode = 'architecture';
        fixture.config.reviewers = ['codex', 'antigravity', 'claude', 'devin'];
        fixture.config.reviewPolicy.maxRounds = 3;
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.workspaceProfile = { workspaceKey: 'ws-b4', source: 'workspace', hasOverride: true, displayName: 'demo-arch', focus: '' };

        // Round 2 active peer cross-review run (also carries legacy architectureLenses to prove active UI ignores them safely)
        const crossReviewActiveRun = {
          runId: 'run-arch-r2-active',
          revision: 1,
          clientRequestId: 'req-arch-r2-1',
          round: 2,
          maxRounds: 3,
          startedAt: Date.now() - 45000,
          project: 'demo-arch',
          workspacePath: '/tmp/demo-arch',
          workspaceId: 'wt-b4',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/demo-arch/run-arch-r2-active',
          focus: '',
          reviewMode: 'architecture',
          reviewScope: 'full-repo',
          resolvedScopeSummary: 'Full repository architecture & proposal',
          scopeToken: 'scope-arch',
          dispatchSettled: true,
          dispatchMode: 'orchestrated',
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          architectureLenses: {
            codex: 'failure-consistency',
            antigravity: 'security-trust'
          },
          architectureCrossReview: {
            enabled: true,
            phase: 'crossReviewing',
            round: 2,
            maxRounds: 3,
            activeReviewers: 4,
            convergedCount: 1,
            unconvergedCount: 3,
            openDisagreements: ['Event bus vs direct RPC'],
            updatedAt: Date.now() - 2000
          },
          expected: ['codex', 'antigravity', 'claude', 'devin'],
          actual: ['codex'],
          failed: [],
          reportsComplete: false,
          gate: {
            verdict: 'IN_PROGRESS',
            reason: 'crossReviewing',
            high: 0, medium: 1, low: 1, info: 0, blocking: 1, advisory: 1, total: 2,
            parsedCount: 1,
            reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: false
          },
          launched: [
            {
              agent: 'codex', status: 'accepted', stage: 'reportReady',
              carriedForward: true, carriedForwardFromRunId: 'run-arch-prev', carriedForwardElapsedMs: 90000,
              architectureLens: 'failure-consistency',
              requested: { model: 'gpt-5.4', effort: 'high' }, effective: { model: 'gpt-5.4', effort: 'high' },
              reportPath: '/tmp/reports/demo-arch/run-arch-r2-active/codex-review.md',
              coverage: { status: 'complete' },
              findings: { parsed: true, verdict: 'pass_with_notes', high: 0, medium: 1, low: 1, info: 0, blocking: 1, total: 2 }
            },
            {
              agent: 'antigravity', status: 'accepted', stage: 'promptDelivered',
              architectureLens: 'security-trust',
              liveState: 'working', startedAt: Date.now() - 30000,
              requested: { model: 'gemini-3-pro', effort: 'high' }, effective: { model: 'gemini-3-pro', effort: 'high' },
              reportPath: '/tmp/reports/demo-arch/run-arch-r2-active/antigravity-review.md'
            },
            {
              agent: 'claude', status: 'accepted', stage: 'reportReady',
              requested: { model: 'claude-sonnet' }, effective: { model: 'claude-sonnet' },
              reportPath: '/tmp/reports/demo-arch/run-arch-r2-active/claude-review.md',
              coverage: { status: 'partial', skipped: [{ path: 'vendor', reason: 'large' }] },
              findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
            },
            {
              agent: 'devin', status: 'accepted', stage: 'promptDelivered',
              liveState: 'working', startedAt: Date.now() - 20000,
              requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' },
              reportPath: '/tmp/reports/demo-arch/run-arch-r2-active/devin-review.md'
            }
          ]
        };

        window.nextLatestRun = copy(crossReviewActiveRun);
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        hostEvents['workspace.changed']({ context: { workspaceId: 'wt-b4', displayName: 'demo-arch', branch: 'main' } });
        await tick();
        await tick();
        await tick();

        // 1. Verify ZERO active lens preview/badges, clean running view without greyed-out walls, cross-review badge, and zero 330px overflow across ALL 11 locales
        check(!q('#cr-next-setup-drawer') && !q('#cr-options-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && Boolean(q('#cr-running-context-strip')), 'Active architecture run renders clean context strip + active zone without greyed-out walls');
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(!q('[data-arch-lens-preview="true"]'), 'No active architecture lens preview in ' + loc);
          check(all('[data-arch-lens]').length === 0, 'Zero active architecture lens badges in ' + loc);
          check(Boolean(q('[data-arch-cross-badge="true"]')), 'Peer cross-review badge rendered on Round 2 in ' + loc);
          check(Boolean(q('[data-progress-agent="codex"] [data-carried-forward="true"]')), 'Carried tag renders cleanly in ' + loc);
          check(Boolean(q('[data-progress-agent="antigravity"] .run-elapsed')), 'Live elapsed renders cleanly in ' + loc);
          const ctxStrip = q('#cr-running-context-strip');
          check(Boolean(ctxStrip) && ctxStrip.textContent.trim().length > 0, 'Architecture running context strip rendered in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Architecture cross-review active zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // 2. Verify converged, maxRoundsReached, and deadlockHalted outcome notices AND interactive maxRounds stepper in architecture mode across ALL 11 locales with zero 330px overflow
        let openedArchOptions = false;
        for (const outcomePhase of ['converged', 'maxRoundsReached', 'deadlockHalted']) {
          const settledRun = copy(crossReviewActiveRun);
          settledRun.runId = 'run-arch-' + outcomePhase;
          settledRun.revision = ++rev;
          settledRun.round = outcomePhase === 'converged' ? 2 : 3;
          settledRun.reportsComplete = true;
          settledRun.launched = settledRun.launched.map(item => ({
            ...item,
            stage: 'reportReady',
            findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
          }));
          settledRun.architectureCrossReview = {
            enabled: true,
            phase: outcomePhase,
            round: settledRun.round,
            maxRounds: 3,
            activeReviewers: 4,
            convergedCount: outcomePhase === 'converged' ? 4 : 1,
            unconvergedCount: outcomePhase === 'converged' ? 0 : 3,
            openDisagreements: outcomePhase === 'converged' ? [] : ['Quorum storage choice'],
            updatedAt: Date.now()
          };
          settledRun.gate = {
            verdict: outcomePhase === 'converged' ? 'PASS' : 'PASS_WITH_NOTES',
            reason: outcomePhase === 'converged' ? 'clean' : 'advisoryOnly',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 4,
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true
          };
          events['cr.runChanged'](settledRun);
          await tick();
          if (!openedArchOptions) {
            q('[data-action="toggle-options-drawer"]').click();
            await tick();
            openedArchOptions = true;
          }
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            if (outcomePhase === 'converged') {
              const stepBtns = all('[data-action="step-max-rounds"]');
              check(stepBtns.length === 2 && !stepBtns[0].disabled && !stepBtns[1].disabled, 'maxRounds stepper interactive in architecture mode for ' + loc);
            }
            const notice = q('[data-arch-cross-review-outcome="' + outcomePhase + '"]');
            check(Boolean(notice) && notice.textContent.trim().length > 0, 'Outcome notice ' + outcomePhase + ' missing in ' + loc);
            check(document.documentElement.scrollWidth === 330, 'Outcome ' + outcomePhase + ' zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
          }
        }

        // 3. Single-reviewer & read-only architecture mode auto-fix controls update cleanly
        fixture.uiLocale = 'en';
        fixture.config.reviewers = ['codex'];
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(Boolean(q('#cr-fix-plan-preview-slot [data-fix-plan-executor]')), 'Single reviewer arch renders standalone Auto-fix control');
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.reviewPolicy.autoFixAndReReview = false;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = false;
        fixture.config.reviewPolicy.maxRounds = 1;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="off"]').getAttribute('aria-checked') === 'true', 'Multi-reviewer read-only arch activates Off fix mode');
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders proposer-sequential fix preview, single-reviewer self-fix & unverified notice, multi-patch LIFO undo hint, and legacy compatibility across all 11 locales at 330px', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        fixture.config.reviewMode = 'code';
        fixture.config.reviewers = ['antigravity', 'antigravity__2'];
        fixture.config.extraSlots = { antigravity__2: { baseAgent: 'antigravity', settings: { model: 'gemini-3-1-pro' } } };
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.workspaceProfile = { workspaceKey: 'ws-self-fix', source: 'workspace', hasOverride: true, displayName: 'demo-self-fix', focus: '' };

        // 1. Multi-reviewer proposer-sequential preview + multi-patch LIFO undo hint across ALL 11 locales at 330px
        window.nextFixPlanPreview = {
          executor: 'reviewer',
          reviewerFixMode: 'proposer-sequential',
          reason: 'ok',
          autoFixRequested: true,
          fixWithReviewerRequested: true,
          hasIndependentReReview: true
        };
        const multiFixRun = {
          runId: 'run-seq-fix-1',
          revision: 1,
          clientRequestId: 'req-seq-fix-1',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 80000,
          project: 'demo-self-fix',
          workspacePath: '/tmp/demo-self-fix',
          workspaceId: 'wt-self-fix',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/demo-self-fix/run-seq-fix-1',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          resolvedScopeSummary: 'Working tree diff (2 files)',
          scopeToken: 'scope-seq',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['antigravity', 'antigravity__2'],
          actual: ['antigravity', 'antigravity__2'],
          failed: [],
          reportsComplete: true,
          fixPlan: copy(window.nextFixPlanPreview),
          gate: {
            verdict: 'BLOCKED',
            reason: 'blocking',
            high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2,
            parsedCount: 2,
            reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: false
          },
          launched: [
            {
              agent: 'antigravity', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gemini-3-pro' }, effective: { model: 'gemini-3-pro' },
              reportPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/antigravity-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
            },
            {
              agent: 'antigravity', slotId: 'antigravity__2', status: 'accepted', stage: 'reportReady',
              requested: { model: 'gemini-3-1-pro' }, effective: { model: 'gemini-3-1-pro' },
              reportPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/antigravity__2-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 }
            }
          ],
          fixHandoff: {
            fixerRole: 'reviewer',
            fixer: 'antigravity',
            fixerSlotId: 'antigravity__2',
            phase: 'fixApplied',
            startedAt: Date.now() - 40000,
            completedAt: Date.now() - 5000,
            filesChanged: 2,
            testsPassed: true,
            reReviewers: ['antigravity', 'antigravity__2'],
            reportPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/fix-summary-antigravity__2.md',
            queue: [
              {
                agent: 'antigravity', role: 'reviewer', phase: 'fixed',
                ownedIssueIds: ['RD-001'],
                reportPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/fix-summary-antigravity.md',
                patchPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/fix-reviewer-antigravity.patch',
                changedFiles: ['src/overlap.ts'],
                filesChanged: 1, testsPassed: true
              },
              {
                agent: 'antigravity', slotId: 'antigravity__2', role: 'reviewer', phase: 'fixed',
                ownedIssueIds: ['RD-002'],
                reportPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/fix-summary-antigravity__2.md',
                patchPath: '/tmp/reports/demo-self-fix/run-seq-fix-1/fix-reviewer-antigravity__2.patch',
                changedFiles: ['src/overlap.ts'],
                filesChanged: 1, testsPassed: true
              }
            ]
          }
        };

        window.nextLatestRun = copy(multiFixRun);
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        hostEvents['workspace.changed']({ context: { workspaceId: 'wt-self-fix', displayName: 'demo-self-fix', branch: 'main' } });
        await tick(); await tick(); await tick();

        // Click Undo on Fixer #1 -> opens confirm bar WITH LIFO hint inside clean running view (no greyed-out setup/agent walls)
        const undoFirstBtn = q('[data-action="revert-fix-patch"][data-slot-id="antigravity"]');
        check(Boolean(undoFirstBtn), 'Undo button rendered for Fixer #1');
        undoFirstBtn.click();
        await tick();
        check(!q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && Boolean(q('#cr-running-context-strip')), 'Clean running view renders context strip without greyed-out setup wall while fixing');

        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const ctx = q('#cr-running-context-strip');
          check(Boolean(ctx) && ctx.textContent.trim().length > 0, 'Running context strip rendered in ' + loc);
          const lifo = q('[data-undo-lifo-hint="true"]');
          check(Boolean(lifo) && lifo.textContent.trim().length > 0, 'LIFO undo hint visible for Fixer #1 in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Proposer-sequential + LIFO undo zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // Click Undo on Fixer #2 (the latest patch) -> confirm bar must NOT show LIFO hint
        const undoSecondBtn = q('[data-action="revert-fix-patch"][data-slot-id="antigravity__2"]');
        check(Boolean(undoSecondBtn), 'Undo button rendered for Fixer #2');
        undoSecondBtn.click();
        await tick();
        check(!q('[data-undo-lifo-hint="true"]'), 'Latest patch undo confirm bar must NOT show LIFO hint');

        // 2. Single-reviewer self-fix preview + unverifiedFixNotice on run card across ALL 11 locales at 330px
        fixture.config.reviewers = ['codex'];
        window.nextFixPlanPreview = {
          executor: 'reviewer',
          agent: 'codex',
          reviewerFixMode: 'single-self-fix',
          reason: 'single-reviewer-direct',
          autoFixRequested: true,
          fixWithReviewerRequested: true,
          hasIndependentReReview: false
        };
        const singleFixRun = {
          ...copy(multiFixRun),
          runId: 'run-single-fix-1',
          revision: 2,
          expected: ['codex'],
          actual: ['codex'],
          fixPlan: copy(window.nextFixPlanPreview),
          gate: {
            verdict: 'PASS',
            reason: 'clean',
            high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0,
            parsedCount: 1,
            reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true
          },
          launched: [{
            agent: 'codex', status: 'accepted', stage: 'reportReady',
            requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' },
            reportPath: '/tmp/reports/demo-self-fix/run-single-fix-1/codex-review.md',
            findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }
          }],
          fixHandoff: {
            fixerRole: 'reviewer',
            fixer: 'codex',
            phase: 'fixApplied',
            filesChanged: 1,
            testsPassed: true,
            reReviewers: [],
            reportPath: '/tmp/reports/demo-self-fix/run-single-fix-1/codex-review.md',
            queue: [{
              agent: 'codex', role: 'reviewer', phase: 'fixed',
              reportPath: '/tmp/reports/demo-self-fix/run-single-fix-1/codex-review.md',
              patchPath: '/tmp/reports/demo-self-fix/run-single-fix-1/fix-reviewer-codex.patch',
              changedFiles: ['src/app.ts'],
              filesChanged: 1, testsPassed: true
            }]
          }
        };
        window.nextLatestRun = copy(singleFixRun);
        events['cr.runChanged'](copy(singleFixRun));
        await tick();

        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const preview = q('#cr-fix-plan-preview-slot [data-fix-plan-reason]');
          check(Boolean(preview) && preview.dataset.fixPlanReason === 'single-reviewer-direct' && Boolean(preview.querySelector('.role-flow-warn')), 'Single-reviewer preview warning tone in ' + loc);
          const unverified = q('[data-unverified-fix-notice="true"]');
          check(Boolean(unverified) && unverified.textContent.trim().length > 0, 'Unverified single-reviewer fix notice rendered in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Single-reviewer self-fix zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // 3. Historical legacy reviewer-fix-needs-peer preview renders cleanly across ALL 11 locales at 330px
        window.nextFixPlanPreview = {
          executor: 'none',
          reason: 'reviewer-fix-needs-peer',
          autoFixRequested: true,
          fixWithReviewerRequested: true,
          hasIndependentReReview: false
        };
        document.dispatchEvent(new Event('visibilitychange'));
        await tick(); await tick();
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const preview = q('#cr-fix-plan-preview-slot [data-fix-plan-reason]');
          check(Boolean(preview) && preview.dataset.fixPlanReason === 'reviewer-fix-needs-peer' && Boolean(preview.querySelector('.role-flow-warn')), 'Legacy reviewer-fix-needs-peer renders in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Legacy reviewer-fix-needs-peer zero overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders Codex Fast (serviceTier) toggle, persists selection, keeps Claude fastMode gated, and causes zero 330px overflow across all 11 locales', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;

        // Add a Codex model WITHOUT serviceTier alongside default serviceTier-capable models
        fixture.catalog.agents.codex = [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            speeds: [{ value: 'fast', label: 'Fast', description: '2x speed, increased usage', kind: 'serviceTier', serviceTier: 'priority' }]
          },
          {
            id: 'gpt-plain-no-tier',
            label: 'GPT Plain',
            efforts: ['medium', 'high']
          }
        ];
        fixture.config.reviewers = ['codex'];
        fixture.config.primaryAgents = ['codex', 'claude', 'devin', 'antigravity'];
        fixture.config.agentOrder = ['codex', 'claude', 'devin', 'antigravity', 'cursor', 'pi', 'mimo-code', 'opencode'];
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high' };
        fixture.config.agents.claude = { model: 'claude-opus-5-5', effort: 'high' };
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 1. Expand Codex & Claude cards to verify Standard (active by default) + Fast button + Terminal-CLI hint, and NO Claude speed buttons
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        q('[data-agent-card="claude"] [data-action="toggle-card-expand"]').click();
        await tick();
        const codexCard = q('[data-agent-card="codex"]');
        const claudeCard = q('[data-agent-card="claude"]');
        check(Boolean(codexCard), 'Codex card rendered');
        check(Boolean(claudeCard), 'Claude card rendered');
        const codexStdBtn = codexCard.querySelector('[data-action="set-speed"][data-speed="standard"]');
        const codexFastBtn = codexCard.querySelector('[data-action="set-speed"][data-speed="fast"]');
        check(Boolean(codexStdBtn) && codexStdBtn.getAttribute('aria-pressed') === 'true', 'Codex Standard active by default');
        check(Boolean(codexFastBtn) && codexFastBtn.getAttribute('aria-pressed') === 'false', 'Codex Fast unselected by default');
        check(!q('.summary-speed-tag'), 'No summary speed tag when Codex is Standard');
        const termHint = codexCard.querySelector('[data-speed-scope-hint="terminal"]');
        check(Boolean(termHint) && termHint.textContent.trim().length > 0 && (termHint.getAttribute('title') || '').includes('-c service_tier'), 'Codex terminal scope hint and tooltip rendered');
        check(claudeCard.querySelectorAll('[data-action="set-speed"]').length === 0, 'Claude fastMode must remain hidden');
        check((claudeCard.textContent || '').includes('Speed follows client settings') || (claudeCard.textContent || '').includes('速度跟随客户端自身设置'), 'Claude still renders speedClient hint');

        // 2. Toggle Codex Fast ON -> sends serviceTier='priority', fast=true, persists & renders active Fast pill + summary tag
        codexFastBtn.click();
        await tick();
        const fastCall = [...calls].reverse().find(c => c.method === 'cr.setAgentModel' && c.input && c.input.agent === 'codex');
        check(Boolean(fastCall), 'cr.setAgentModel invoked for Codex Fast');
        check(fastCall.input.speed === 'fast' && fastCall.input.fast === true && fastCall.input.serviceTier === 'priority', 'Codex Fast payload carries speed/fast/serviceTier');
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();
        check(q('[data-agent-card="codex"] [data-action="set-speed"][data-speed="fast"]').getAttribute('aria-pressed') === 'true', 'Codex Fast button active after toggle');
        check(Boolean(q('.summary-speed-tag')), 'Top summary renders Fast badge when Codex Fast is active');

        // 3. Check ALL 11 locales at 330px viewport width for ZERO overflow and ZERO clipping
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const card = q('[data-agent-card="codex"]');
          const hint = card.querySelector('[data-speed-scope-hint="terminal"]');
          check(Boolean(hint) && hint.textContent.trim().length > 0, 'Terminal scope hint present in ' + loc);
          const hintRect = hint.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          check(hintRect.right <= cardRect.right + 1, 'Terminal scope hint must not overflow card right edge in ' + loc);
          const claude = q('[data-agent-card="claude"]');
          check(claude.querySelectorAll('[data-action="set-speed"]').length === 0, 'Claude fastMode stays hidden in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Codex Fast zero horizontal overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // 4. Toggle Codex back to Standard -> clears speed/serviceTier (fast=false)
        q('[data-agent-card="codex"] [data-action="set-speed"][data-speed="standard"]').click();
        await tick();
        const stdCall = [...calls].reverse().find(c => c.method === 'cr.setAgentModel' && c.input && c.input.agent === 'codex');
        check(Boolean(stdCall) && stdCall.input.fast === false && !stdCall.input.serviceTier && !stdCall.input.speed, 'Toggling back to Standard clears serviceTier/speed');
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', fast: false };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();
        check(!q('.summary-speed-tag'), 'Top summary clears Fast badge when Standard');

        // 5. Switch to a Codex model without serviceTier -> hides speed row and terminal scope hint
        q('[data-agent-card="codex"] [data-action="set-speed"][data-speed="fast"]').click();
        await tick();
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();
        const modelSel = q('[data-agent-card="codex"] [data-action="select-model"]');
        modelSel.value = 'gpt-plain-no-tier';
        modelSel.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        const switchCall = [...calls].reverse().find(c => c.method === 'cr.setAgentModel' && c.input && c.input.model === 'gpt-plain-no-tier');
        check(Boolean(switchCall) && switchCall.input.fast === false && !switchCall.input.serviceTier, 'Switching to non-serviceTier Codex model clears serviceTier');
        fixture.config.agents.codex = { model: 'gpt-plain-no-tier', effort: 'high', fast: false };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();
        check(q('[data-agent-card="codex"]').querySelectorAll('[data-action="set-speed"]').length === 0, 'Speed row hidden for non-serviceTier Codex model');
        check(!q('[data-agent-card="codex"] [data-speed-scope-hint="terminal"]'), 'Terminal scope hint hidden when model has no serviceTier');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium renders Lead Reviewer toggle, ultra-compact live pipeline diagram, Lead confirming progress, unparsed fail-closed notice, report tab, and ledger badges with zero 330px overflow across all 11 locales', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        const nowTs = Date.now();

        // 1. Two selected reviewers, NO Lead yet -> no ★ Lead badge on rows or sticky footer
        fixture.config.reviewers = ['codex', 'claude'];
        delete fixture.config.leadReviewer;
        fixture.config.primaryAgents = ['codex', 'claude', 'devin', 'antigravity'];
        fixture.config.agentOrder = ['codex', 'claude', 'devin', 'antigravity', 'cursor', 'pi', 'mimo-code', 'opencode'];
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.config.reviewPolicy.maxRounds = 3;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        check(!q('[data-lead-badge="true"]'), 'No Lead badge rendered when no Lead set');
        check(!q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent.includes('★'), 'Sticky footer omits ★ when no Lead set');

        // 2. Expand Codex & Devin -> Lead toggle rendered on selected card, hidden on unselected card; click Lead toggle -> calls cr.setLeadReviewer
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();
        await tick();
        const codexLeadBtn = q('[data-agent-card="codex"] [data-action="toggle-lead-reviewer"]');
        check(Boolean(codexLeadBtn) && codexLeadBtn.getAttribute('aria-pressed') === 'false', 'Lead toggle rendered on selected card');
        check(!q('[data-agent-card="devin"] [data-action="toggle-lead-reviewer"]'), 'Lead toggle hidden on unselected card');
        codexLeadBtn.click();
        await tick();
        const setLeadCall = [...calls].reverse().find(c => c.method === 'cr.setLeadReviewer');
        check(Boolean(setLeadCall) && setLeadCall.input.agent === 'codex', 'cr.setLeadReviewer invoked with codex');
        fixture.config.leadReviewer = 'codex';
        fixture.revision = ++rev;
        pending['cr.setLeadReviewer'].ok(copy(fixture));
        await tick();

        check(Boolean(q('[data-agent-card="codex"] [data-lead-badge="true"]')), 'Codex row displays ★ Lead badge');
        check(q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent.includes('★ Codex'), 'Sticky footer displays ★ Codex when Lead active with 2+ reviewers');
        check(q('[data-agent-card="codex"] [data-action="toggle-lead-reviewer"]').getAttribute('aria-pressed') === 'true', 'Codex Lead pill active and card stays expanded');

        // 3. Reactive updates: fixWithReviewer=true -> Reviewers; Architecture mode -> preserves Reviewers; single reviewer -> omits ★ from sticky footer
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').getAttribute('aria-checked') === 'true', 'Auto-fix segmented control activates Reviewers');

        fixture.config.reviewMode = 'architecture';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').getAttribute('aria-checked') === 'true', 'Auto-fix keeps Reviewers in writable Architecture mode');
        check(q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent.includes('★ Codex'), 'Architecture mode with 2+ reviewers + Lead keeps ★ Codex in footer');

        // Turn off autoFix in Architecture mode -> segmented control switches cleanly to Off
        fixture.config.reviewPolicy.autoFixAndReReview = false;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = false;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-action="set-fix-mode"][data-fix-mode="off"]').getAttribute('aria-checked') === 'true', 'Auto-fix updates to Off when autoFix=false in Architecture mode');
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;

        fixture.config.reviewMode = 'code';
        fixture.config.reviewers = ['codex'];
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('#cr-sticky-footer [data-footer-idle-summary="true"]').textContent.includes('★'), 'Single reviewer omits ★ Lead from footer summary');
        check(Boolean(q('.role-flow-warn')), 'Single reviewer self-fix shows concise no-independent-reverify warning');

        // Restore 3-node with 3 selected reviewers (Codex ★, Claude, Devin) + Lead confirming live run + ledger badges
        fixture.config.reviewers = ['codex', 'claude', 'devin'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 4. Live Lead confirming phase + Report viewer tab + Lead ledger badges + fail-closed unparsed notice across ALL 11 locales at 330px
        const confirmingRun = {
          runId: 'run-lead-confirming',
          revision: 2,
          clientRequestId: 'req-lead-ui',
          round: 1,
          maxRounds: 3,
          startedAt: nowTs - 15000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          ownerPid: 1,
          workspaceId: 'ws-demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr-reports/demo/run-lead-confirming',
          focus: '',
          reviewMode: 'code',
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          leadReviewer: 'codex',
          leadConfirmation: {
            slotId: 'codex',
            agent: 'codex',
            phase: 'confirming',
            reportPath: '/tmp/cr-reports/demo/run-lead-confirming/lead-confirmation.md',
            startedAt: nowTs - 4000
          },
          gate: { verdict: 'IN_PROGRESS', reason: 'leadConfirming', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude', 'devin'],
          actual: ['codex', 'claude', 'devin'],
          failed: [],
          reportsComplete: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/claude-review.md', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 } },
            { agent: 'devin', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/devin-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };
        window.nextLatestRun = copy(confirmingRun);
        window.nextRunStatus = copy(confirmingRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-demo', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(Boolean(q('[data-lead-confirmation="confirming"]')), 'Lead confirming row rendered in progress card');
        check((q('.run-verdict-badge').textContent || '').includes('Lead'), 'Verdict badge displays Lead confirming phase');

        // Confirmed run with full Lead Curation badges (Ranked #1/#2, Upgraded Low->High, Merged, Downgraded High->Low, Pruned Unreasonable vs False Positive) + open Lead report
        const confirmedRun = copy(confirmingRun);
        confirmedRun.revision = 3;
        confirmedRun.leadConfirmation = {
          slotId: 'codex',
          agent: 'codex',
          phase: 'confirmed',
          reportPath: '/tmp/cr-reports/demo/run-lead-confirming/lead-confirmation.md',
          startedAt: nowTs - 4000,
          completedAt: nowTs - 1000,
          confirmedCount: 1,
          upgradedCount: 1,
          mergedCount: 1,
          rejectedCount: 2,
          prunedUnreasonableCount: 1,
          downgradedCount: 1,
          addedCount: 0,
          summary: 'Curated: #1 RD-004 (Low->High), #2 RD-001 (merged RD-005), pruned unreasonable RD-006 & fp RD-002.'
        };
        confirmedRun.gate = { verdict: 'BLOCKED', reason: 'blockingFindings', high: 2, medium: 0, low: 1, info: 0, blocking: 2, advisory: 1, total: 3, parsedCount: 3, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: true };
        // Intentionally supply entries unsorted by rank (RD-001 before RD-004) to verify panel sorts by leadRank (#1 RD-004 before #2 RD-001)!
        confirmedRun.findingsLedger = {
          schemaVersion: 1,
          runId: confirmedRun.runId,
          round: 1,
          updatedAt: new Date(nowTs).toISOString(),
          leadReviewer: 'codex',
          leadConfirmationStatus: 'confirmed',
          leadPriorityOrder: ['RD-004', 'RD-001'],
          entries: [
            { issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 12, title: 'Auth bypass', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex', 'claude'], observations: [], validity: 'confirmed', disposition: 'none', verification: 'unverified', leadDecision: 'confirmed', leadSeverity: 'high', leadRank: 2, mergedFrom: ['RD-005'], leadReason: 'Verified in auth.ts', leadSlotId: 'codex', history: [] },
            { issueId: 'RD-002', severity: 'high', file: 'src/api.ts', line: 20, title: 'False positive null check', firstSeenRound: 1, lastSeenRound: 1, sources: ['claude'], observations: [], validity: 'rejected', validityActor: 'codex', disposition: 'none', verification: 'unverified', leadDecision: 'rejected', leadRejectionCategory: 'false-positive', leadReason: 'Guarded by schema', leadSlotId: 'codex', history: [] },
            { issueId: 'RD-003', severity: 'low', originalSeverity: 'high', file: 'src/ui.ts', line: 5, title: 'Minor copy nit', firstSeenRound: 1, lastSeenRound: 1, sources: ['claude'], observations: [], validity: 'confirmed', disposition: 'none', verification: 'unverified', leadDecision: 'downgraded', leadSeverity: 'low', leadReason: 'Non-blocking nit', leadSlotId: 'codex', history: [] },
            { issueId: 'RD-004', severity: 'high', originalSeverity: 'low', file: 'src/token.ts', line: 8, title: 'Token verify skipped', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'none', verification: 'unverified', leadDecision: 'upgraded', leadSeverity: 'high', leadRank: 1, leadReason: 'Critical fallback bypass', leadSlotId: 'codex', history: [] },
            { issueId: 'RD-005', severity: 'medium', file: 'src/session.ts', line: 33, title: 'Symptom of auth bypass', firstSeenRound: 1, lastSeenRound: 1, sources: ['claude'], observations: [], validity: 'pending', disposition: 'none', verification: 'unverified', leadDecision: 'merged', mergedInto: 'RD-001', leadReason: 'Consolidated into RD-001', leadSlotId: 'codex', history: [] },
            { issueId: 'RD-006', severity: 'high', file: 'src/parser.ts', line: 99, title: 'Rewrite whole parser', firstSeenRound: 1, lastSeenRound: 1, sources: ['devin'], observations: [], validity: 'rejected', validityActor: 'codex', disposition: 'none', verification: 'unverified', leadDecision: 'rejected', leadRejectionCategory: 'unreasonable-change', leadReason: 'High-risk unnecessary rewrite', leadSlotId: 'codex', history: [] }
          ]
        };
        events['cr.runChanged'](copy(confirmedRun));
        await tick();
        // Expand findings so all 6 curated entries (active ranked + merged + pruned) are rendered and checked at 330px
        const toggleExpandBtn = q('[data-action="toggle-findings-list"]');
        if (toggleExpandBtn) {
          toggleExpandBtn.click();
          await tick();
        }
        check(Boolean(q('[data-action="open-lead-report"]')), 'Lead confirmation row opens report viewer');
        const renderedIds = Array.from(document.querySelectorAll('.run-finding-row.is-ledger')).map(el => el.getAttribute('data-issue-id'));
        check(renderedIds[0] === 'RD-004' && renderedIds[1] === 'RD-001', 'Panel sorts ledger DOM by leadRank (#1 RD-004 before #2 RD-001), got: ' + renderedIds.join(','));
        check(Boolean(q('[data-issue-id="RD-004"] [data-lead-rank="1"]')), 'Rank #1 chip rendered on RD-004');
        check(Boolean(q('[data-issue-id="RD-001"] [data-lead-rank="2"]')), 'Rank #2 chip rendered on RD-001');
        check(Boolean(q('[data-issue-id="RD-004"] [data-sev-shift="low->high"]')), 'Severity upgrade badge (Low -> High) rendered');
        check(Boolean(q('[data-issue-id="RD-003"] [data-sev-shift="high->low"]')), 'Severity downgrade badge (High -> Low) rendered');
        check(Boolean(q('[data-issue-id="RD-001"] [data-lead-merged-from="RD-005"]')), 'Merged provenance badge rendered on canonical RD-001');
        check(Boolean(q('[data-issue-id="RD-005"] [data-lead-merged-into="RD-001"]')), 'Merged -> RD-001 badge rendered on collapsed RD-005');
        check(Boolean(q('[data-issue-id="RD-002"] [data-lead-rejection-category="false-positive"].is-lead-rejected')), 'False positive badge rendered');
        check(Boolean(q('[data-issue-id="RD-006"] [data-lead-rejection-category="unreasonable-change"].is-lead-pruned')), 'Pruned unreasonable-change badge rendered distinctly');
        const leadRowBadge = q('[data-agent-card="codex"] [data-lead-badge="true"]');
        check(Boolean(leadRowBadge) && leadRowBadge.textContent.includes('★'), 'Lead row displays ★ Lead badge');

        // Open Lead report in Report Viewer and verify ★ Lead tab renders
        q('[data-action="open-lead-report"]').click();
        await tick();
        const readCall = [...calls].reverse().find(c => c.method === 'cr.readReport');
        check(Boolean(readCall) && readCall.input.kind === 'lead', 'cr.readReport invoked with kind=lead');
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'lead',
          fileName: 'lead-confirmation.md',
          content: '# Lead Final Confirmation\\nVerified RD-001.',
          docs: [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: nowTs, size: 100 },
            { id: 'lead', kind: 'lead', agent: 'codex', slotId: 'codex', fileName: 'lead-confirmation.md', mtimeMs: nowTs, size: 120 }
          ]
        });
        await tick();
        check(Boolean(q('.report-tab-btn.is-active[data-kind="lead"]')), 'Report viewer renders active Lead tab');
        q('[data-action="close-report-viewer"]').click();
        await tick();

        // Check ALL 11 locales at 330px for ZERO horizontal overflow, sticky footer, and Lead curation UI presence
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const footerBox = q('#cr-sticky-footer');
          check(Boolean(footerBox), 'Sticky footer rendered in ' + loc);
          check(footerBox.scrollWidth <= footerBox.clientWidth + 1, 'Sticky footer zero inner overflow in ' + loc);
          check(Boolean(q('[data-issue-id="RD-006"] [data-lead-rejection-category="unreasonable-change"]')), 'Pruned badge rendered in ' + loc);
          check(Boolean(q('[data-issue-id="RD-005"] [data-lead-merged-into="RD-001"]')), 'Merged badge rendered in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Lead Reviewer UI zero horizontal overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // Fail-closed leadConfirmationUnparsed warning renders cleanly
        const unparsedRun = copy(confirmedRun);
        unparsedRun.revision = 4;
        unparsedRun.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'unparsed', reportPath: '/tmp/lead-confirmation.md', error: 'Invalid JSON' };
        unparsedRun.gate = { verdict: 'INCOMPLETE', reason: 'leadConfirmationUnparsed', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 3, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true };
        events['cr.runChanged'](copy(unparsedRun));
        await tick();
        check(Boolean(q('[data-lead-unparsed-notice="true"]')), 'Fail-closed leadConfirmationUnparsed notice rendered');
        check(document.documentElement.scrollWidth === 330, 'Zero overflow with fail-closed notice at 330px');

        // Expand next-setup drawer during retry state to click active Lead toggle and clear Lead
        q('[data-action="toggle-next-setup"]').click();
        await tick();
        if (q('[data-agent-card="codex"]').getAttribute('data-card-expanded') === 'false') {
          q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
          await tick();
        }
        q('[data-agent-card="codex"] [data-action="toggle-lead-reviewer"]').click();
        await tick();
        const clearCall = [...calls].reverse().find(c => c.method === 'cr.setLeadReviewer');
        check(Boolean(clearCall) && clearCall.input.agent === null, 'Clicking active Lead pill sends agent: null');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies manual Continue Fix & Re-Review (+1 Round) button visibility, double-click guard, dispatch, and 330px zero-overflow across ALL 11 locales', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'de', 'es', 'fr', 'pt', 'ru', 'tr'];
        let rev = fixture.revision + 1;
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.defaultAgent = 'codex';
        fixture.config.reviewMode = 'code';
        fixture.config.reviewPolicy.maxRounds = 2;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.revision = rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const nowTs = Date.now();
        const baseBlockedRun = {
          runId: 'run-continue-ui-r2',
          revision: 7,
          clientRequestId: 'req-continue-ui-r2',
          round: 2,
          maxRounds: 2,
          startedAt: nowTs - 60000,
          completedAt: nowTs - 2000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          dispatchSettled: true,
          ownerPid: 1,
          workspaceId: 'ws-demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr-reports/demo/run-continue-ui-r2',
          summaryDocPath: '/tmp/cr-reports/demo/run-continue-ui-r2/review-summary.md',
          focus: '',
          reviewMode: 'code',
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          allowDirectFixAndReReview: true,
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 1, remainingMedium: 2, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 2, low: 0, info: 0, blocking: 3, advisory: 0, total: 3, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr-reports/demo/run-continue-ui-r2/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 2 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr-reports/demo/run-continue-ui-r2/claude-review.md', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1, round: 2 } }
          ],
          fixHandoff: {
            mode: 'multiAgentCrossReview',
            owner: 'originalSession',
            fixerRole: 'origin',
            fixer: 'codex',
            reReviewers: ['codex', 'claude'],
            phase: 'completed',
            startedAt: nowTs - 30000,
            completedAt: nowTs - 15000,
            reportPath: '/tmp/cr-reports/demo/run-continue-ui-r2/fix-summary-codex.md',
            queue: [
              { agent: 'codex', role: 'origin', phase: 'fixed', reportPath: '/tmp/cr-reports/demo/run-continue-ui-r2/fix-summary-codex.md', patchPath: '/tmp/cr-reports/demo/run-continue-ui-r2/fix-origin.patch', patchLines: 8, filesChanged: 1, testsPassed: true }
            ]
          }
        };

        // 1. Sub-case A: Promoted Primary CTA (Fix & re-review R3) + Secondary Row (Re-review only R3 + New review)
        // in ALL 11 locales at 330px with ZERO horizontal overflow, ZERO button clipping, ZERO duplicate bottom buttons, and <= 88px pipeline height!
        fixture.workspaceProfile = { workspaceKey: 'ws-demo', source: 'workspace', hasOverride: true, displayName: 'demo', focus: 'Saved auth focus' };
        window.nextLatestRun = copy(baseBlockedRun);
        window.nextRunStatus = copy(baseBlockedRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-demo', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          const slot = q('#cr-launch-actions-slot');
          const primaryBtn = q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-fix-rereview"]');
          const reReviewBtn = q('#cr-launch-actions-slot .launch-secondary-btn[data-action="continue-next-round"]');
          const newBtn = q('#cr-launch-actions-slot .launch-secondary-btn[data-action="new-review"]');
          check(Boolean(slot && slot.classList.contains('is-continue-mode')), 'Launch actions slot must enter is-continue-mode in ' + loc);
          check(Boolean(primaryBtn && reReviewBtn && newBtn), 'Primary Fix & re-review + Re-review only + New review must render in ' + loc);
          check(!q('[data-continue-fix-bar="true"]') && !q('[data-continue-next-round-box="true"]'), 'No duplicated tiny continue controls in lower card in ' + loc);
          const pText = (primaryBtn.textContent || '').trim();
          const rText = (reReviewBtn.textContent || '').trim();
          const nText = (newBtn.textContent || '').trim();
          if (loc === 'en') {
            check(pText === 'Fix & re-review', 'en primary label mismatch: ' + pText);
            check(rText === 'Re-review', 'en re-review label mismatch: ' + rText);
            check(nText === 'New review', 'en new review label mismatch: ' + nText);
          }
          if (loc === 'zh') {
            check(pText === '修复并复审', 'zh primary label mismatch: ' + pText);
            check(rText === '仅复审', 'zh re-review label mismatch: ' + rText);
            check(nText === '新建审阅', 'zh new review label mismatch: ' + nText);
          }
          const slotRect = slot.getBoundingClientRect();
          for (const b of [primaryBtn, reReviewBtn, newBtn]) {
            const br = b.getBoundingClientRect();
            check(br.left >= slotRect.left - 1 && br.right <= slotRect.right + 1, 'CTA button must fit inside slot without clipping in ' + loc + ': ' + b.textContent);
            const sp = b.querySelector('span');
            if (sp) check(sp.scrollWidth <= sp.clientWidth + 1, 'CTA label must not truncate/clip at 330px in ' + loc + ': ' + sp.textContent);
          }
          check(Boolean(q('[data-frozen-run="true"]')), 'Locked frozen run snapshot strip rendered in ' + loc);
          check(document.documentElement.scrollWidth === 330, 'Zero horizontal overflow at 330px in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // 2. Sub-case C: Writable PASS (0 H/M, even with canContinueNextRound: true!) MUST keep primary CTA as Start Review (never hijacked!)
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        const passRun = copy(baseBlockedRun);
        passRun.revision = 8;
        passRun.canContinueFixAndReReview = false;
        passRun.canContinueNextRound = true;
        passRun.gate = { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true };
        events['cr.runChanged'](passRun);
        await tick();
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="run-review"]')), 'Writable PASS run must keep primary button as Start Review');
        check(!q('[data-action="continue-fix-rereview"]') && !q('[data-action="continue-next-round"]'), 'Writable PASS run must not hijack primary CTA');
        check(q('#cr-focus-input').value === 'Saved auth focus', 'Focus input restores saved workspace focus on PASS');

        // Writable Architecture mode promotes Fix & re-review; read-only Architecture mode promotes Continue Round N (never Fix & re-review)!
        const archWritableRun = copy(baseBlockedRun);
        archWritableRun.revision = 9;
        archWritableRun.reviewMode = 'architecture';
        archWritableRun.canContinueFixAndReReview = true;
        events['cr.runChanged'](archWritableRun);
        await tick();
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-fix-rereview"]')), 'Writable Architecture mode promotes Fix & re-review onto primary CTA');

        // Legacy read-only Architecture mode (architecture-mode) MUST NEVER show Fix & re-review even if live config enables auto-fix;
        // Policy-off read-only Architecture run shows Continue Round N when live auto-fix is OFF, and unlocks Fix & re-review when live auto-fix is ON!
        const archLegacyReadOnlyRun = copy(baseBlockedRun);
        archLegacyReadOnlyRun.revision = 10;
        archLegacyReadOnlyRun.reviewMode = 'architecture';
        archLegacyReadOnlyRun.autoFixAndReReview = false;
        archLegacyReadOnlyRun.allowDirectFixAndReReview = false;
        archLegacyReadOnlyRun.fixPlan = { executor: 'none', reason: 'architecture-mode', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false };
        archLegacyReadOnlyRun.canContinueFixAndReReview = true; // even if spoofed, panel double-guards!
        archLegacyReadOnlyRun.canContinueNextRound = true;
        events['cr.runChanged'](archLegacyReadOnlyRun);
        await tick();
        check(!q('[data-action="continue-fix-rereview"]'), 'Legacy read-only Architecture mode MUST NEVER show Fix & re-review');
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]')), 'Legacy read-only Architecture mode promotes Continue Round N onto primary CTA');

        fixture.config.reviewPolicy.autoFixAndReReview = false;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = false;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        const archReadOnlyRun = copy(baseBlockedRun);
        archReadOnlyRun.revision = 11;
        archReadOnlyRun.reviewMode = 'architecture';
        archReadOnlyRun.autoFixAndReReview = false;
        archReadOnlyRun.allowDirectFixAndReReview = false;
        archReadOnlyRun.fixPlan = { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false };
        archReadOnlyRun.canContinueFixAndReReview = false;
        archReadOnlyRun.canContinueNextRound = true;
        events['cr.runChanged'](archReadOnlyRun);
        await tick();
        check(!q('[data-action="continue-fix-rereview"]'), 'Read-only Architecture mode with live autoFix=false MUST show Continue Round N only');
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]')), 'Read-only Architecture mode promotes Continue Round N onto primary CTA');
        // Restore fixture autoFix = true for subsequent checks
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-fix-rereview"]')), 'Enabling live autoFix unlocks Fix & re-review on policy-off Architecture run with H/M findings');

        const botRun = copy(baseBlockedRun);
        botRun.revision = 12;
        botRun.isBotHomeOnly = true;
        botRun.canContinueFixAndReReview = true;
        botRun.canContinueNextRound = true;
        events['cr.runChanged'](botRun);
        await tick();
        check(!q('[data-action="continue-fix-rereview"]') && !q('[data-action="continue-next-round"]'), 'Bot Home read-only mode MUST NEVER show continue CTAs');
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="run-review"]')), 'Bot Home stays Start Review');

        // 3. Typing continuation note in independent #cr-continue-note-input does NOT call cr.setWorkspaceFocus;
        // clicking Fix & re-review sends cr.continueFixAndReReview with double-click protection & ownerNote!
        const clickableRun = copy(baseBlockedRun);
        clickableRun.revision = 13;
        events['cr.runChanged'](clickableRun);
        await tick();

        const focusCallsBefore = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        const noteInput = q('#cr-continue-note-input');
        check(Boolean(noteInput), 'Independent #cr-continue-note-input renders inside locked continuation card');
        check(noteInput.value === '', 'Continue note input starts clean without showing workspace focus');
        noteInput.value = 'Focus fix on auth edge case only';
        noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        noteInput.dispatchEvent(new Event('focusout', { bubbles: true }));
        await tick();
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusCallsBefore, 'Typing continuation note MUST NOT call cr.setWorkspaceFocus or corrupt saved focus');

        // 3a. Clicking Re-review only sends cr.continueNextRound with ownerNote!
        const reRevBtn = q('#cr-launch-actions-slot [data-action="continue-next-round"]');
        reRevBtn.click();
        await tick();
        check(q('#cr-launch-actions-slot [data-action="continue-fix-rereview"]').disabled && q('#cr-launch-actions-slot [data-action="continue-next-round"]').disabled, 'Both continue buttons cross-disable while RPC is in flight');
        const nrCalls = calls.filter(c => c.method === 'cr.continueNextRound');
        check(nrCalls.length === 1, 'Clicking Re-review only sends 1 cr.continueNextRound RPC');
        check(nrCalls[0].input.runId === 'run-continue-ui-r2' && nrCalls[0].input.ownerNote === 'Focus fix on auth edge case only', 'Re-review only passes runId & ownerNote');
        check(nrCalls[0].input.expectedRevision === 13, 'Re-review only sends current expectedRevision 13');
        // Reject with RUN_REVISION_CONFLICT -> panel must automatically refresh via cr.getLatestRun and sync revision to 14!
        const refreshedRev14 = copy(baseBlockedRun);
        refreshedRev14.revision = 14;
        window.nextLatestRun = refreshedRev14;
        const latestCallsBeforeNrConflict = calls.filter(c => c.method === 'cr.getLatestRun').length;
        pending['cr.continueNextRound'].no(new Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.'));
        await tick(); await tick();
        check(
          calls.filter(c => c.method === 'cr.getLatestRun').length > latestCallsBeforeNrConflict,
          'RUN_REVISION_CONFLICT on continueNextRound must auto-request cr.getLatestRun to sync revision'
        );

        // 3b. Clicking Fix & re-review after auto-refresh sends updated expectedRevision=14;
        // rejecting with RUN_REVISION_CONFLICT must auto-refresh again to revision=15!
        const btnConflict = q('#cr-launch-actions-slot [data-action="continue-fix-rereview"]');
        btnConflict.click();
        await tick();
        const contCallsAfterNr = calls.filter(c => c.method === 'cr.continueFixAndReReview');
        check(contCallsAfterNr.length === 1 && contCallsAfterNr[0].input.expectedRevision === 14, 'After continueNextRound conflict refresh, Fix & re-review sends updated expectedRevision 14');
        const refreshedRev15 = copy(baseBlockedRun);
        refreshedRev15.revision = 15;
        window.nextLatestRun = refreshedRev15;
        const latestCallsBeforeFixConflict = calls.filter(c => c.method === 'cr.getLatestRun').length;
        pending['cr.continueFixAndReReview'].no(new Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.'));
        await tick(); await tick();
        check(
          calls.filter(c => c.method === 'cr.getLatestRun').length > latestCallsBeforeFixConflict,
          'RUN_REVISION_CONFLICT on continueFixAndReReview must auto-request cr.getLatestRun to sync revision'
        );

        // 3c. Clicking Fix & re-review sends cr.continueFixAndReReview with double-click protection, updated revision=15 & ownerNote!
        const btn1 = q('#cr-launch-actions-slot [data-action="continue-fix-rereview"]');
        btn1.click();
        await tick();
        const btnBusy = q('#cr-launch-actions-slot [data-action="continue-fix-rereview"]');
        check(Boolean(btnBusy && btnBusy.disabled), 'Primary button must disable while dispatching to prevent double clicks');
        btnBusy.click();
        await tick();
        const contCalls = calls.filter(c => c.method === 'cr.continueFixAndReReview');
        check(contCalls.length === 2, 'Double click must only send 1 new cr.continueFixAndReReview RPC, got ' + contCalls.length);
        check(contCalls[1].input.runId === 'run-continue-ui-r2' && contCalls[1].input.expectedRevision === 15, 'RPC payload matches runId & auto-refreshed expectedRevision 15');
        check(contCalls[1].input.ownerNote === 'Focus fix on auth edge case only', 'Fix & re-review forwards optional ownerNote');

        const activeR3 = copy(baseBlockedRun);
        activeR3.revision = 16;
        activeR3.round = 3;
        activeR3.maxRounds = 3;
        activeR3.manualContinueRound = 3;
        activeR3.manualExtensions = [{ at: nowTs, fromRound: 2, fromMaxRounds: 2, toMaxRounds: 3, remainingHigh: 1, remainingMedium: 2 }];
        activeR3.canContinueFixAndReReview = false;
        activeR3.canContinueNextRound = false;
        activeR3.fixHandoff.phase = 'fixing';
        activeR3.launched[0].stage = 'promptDelivered';
        activeR3.launched[1].stage = 'promptDelivered';
        activeR3.reportsComplete = false;
        activeR3.gate = { verdict: 'IN_PROGRESS', reason: 'fixing', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 3, canAutoPass: true };
        pending['cr.continueFixAndReReview'].ok(activeR3);
        await tick();

        check(!q('[data-action="continue-fix-rereview"]'), 'Continue CTA hides while extended Round 3 / 3 is active');
        check(q('.run-round-pill').textContent.includes('3 / 3'), 'Round pill updates to Round 3 / 3, got ' + q('.run-round-pill').textContent);
        check(Boolean(q('[data-manual-ext-badge="true"]')), 'Manual +1 extension badge renders on extended run');
        check(document.documentElement.scrollWidth === 330, 'Zero overflow during active extended Round 3 / 3 at 330px');

        // 3c. Clicking + New review from Continue mode NEVER blindly calls cr.runReview — it clears latestRun, clears ownerNote & focus, resets scope to auto, preserves reviewers, and opens clean Round 1 idle form!
        const backToContinue = copy(baseBlockedRun);
        backToContinue.revision = 16;
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        events['cr.runChanged'](backToContinue);
        await tick();
        q('#cr-continue-note-input').value = 'Transient note not for new review';
        q('#cr-continue-note-input').dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        const clearsBeforeNew = calls.filter(c => c.method === 'cr.clearLatestRun').length;
        const revBeforeNew = fixture.revision;
        q('#cr-launch-actions-slot [data-action="new-review"]').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === 0, 'Clicking + New review MUST NEVER blindly call cr.runReview');
        check(calls.filter(c => c.method === 'cr.clearLatestRun').length === clearsBeforeNew + 1, 'Clicking + New review calls cr.clearLatestRun');
        const clearFocusCall = calls.filter(c => c.method === 'cr.setWorkspaceFocus').at(-1);
        check(Boolean(clearFocusCall) && clearFocusCall.input.focus === '' && clearFocusCall.input.expectedRevision === revBeforeNew, '+ New review clears persisted focus with current revision');
        fixture.workspaceProfile.focus = '';
        fixture.revision = ++rev;
        pending['cr.setWorkspaceFocus'].ok(copy(fixture));
        await tick();
        const resetScopeCall = calls.filter(c => c.method === 'cr.setReviewPolicy').at(-1);
        check(Boolean(resetScopeCall) && resetScopeCall.input.reviewScope === 'auto' && resetScopeCall.input.expectedRevision === rev, '+ New review resets scope to auto with updated sequential revision');
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.revision = ++rev;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();
        check(calls.filter(c => c.method === 'cr.runReview').length === 0, '+ New review still NEVER calls cr.runReview after config reset settles');
        check(q('#app').getAttribute('data-panel-view') === 'idle' && !q('#cr-compact-result-card'), '+ New review lands cleanly on Round 1 idle setup screen');
        check(q('#cr-focus-input').value === '' && q('#cr-scope-select').value === 'auto', '+ New review cleared focus input and reset scope to auto');
        check(q('[data-action="run-review"]').textContent.includes('Start Review (2)'), '+ New review preserved selected reviewers for Round 1 launch');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies Architecture autoFix toggles, <=88px pipeline (ON/OFF), promoted read-only Continue Round N CTA + New review (Code & Arch), bot-home lock, and zero 330px overflow across ALL 11 locales', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        const nowTs = Date.now() - 25000;
        fixture.config.reviewMode = 'architecture';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.reviewPolicy.maxRounds = 3;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.workspaceProfile = { workspaceKey: 'ws-arch-loop', source: 'workspace', hasOverride: true, displayName: 'demo-arch-loop', focus: 'Saved arch focus' };

        const roRunBase = {
          runId: 'run-ro-next-r1',
          revision: 1,
          clientRequestId: 'req-ro-next-r1',
          round: 1,
          maxRounds: 2,
          startedAt: nowTs,
          completedAt: nowTs + 12000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          workspaceId: 'ws-demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr-reports/demo/run-ro-next-r1',
          focus: '',
          reviewMode: 'architecture',
          reviewScope: 'auto',
          resolvedScopeSummary: 'Architecture baseline',
          autoFixAndReReview: false,
          allowDirectFixAndReReview: false,
          fixWithReviewer: false,
          fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false },
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoCloseCompletedSessions: true,
          dispatchMode: 'orchestrated',
          dispatchSettled: true,
          ownerPid: 1,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          leadReviewer: 'codex',
          leadConfirmation: { slotId: 'codex', agent: 'codex', phase: 'confirmed', reportPath: '/tmp/reports/demo-arch-loop/run-ro-next-r1/lead-confirmation.md' },
          architectureCrossReview: { enabled: true, intraRound: true, phase: 'converged', round: 1, maxRounds: 2, activeReviewers: 2, convergedCount: 2, unconvergedCount: 0 },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, reason: 'ok', nextRound: 2, nextMaxRounds: 2 },
          gate: { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-5.4' }, reportPath: '/tmp/reports/demo-arch-loop/run-ro-next-r1/codex-review.md', crossReviewReady: true, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/reports/demo-arch-loop/run-ro-next-r1/claude-review.md', crossReviewReady: true, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };

        // 1. Check ALL 11 locales at 330px: Arch autoFix 3-way control enabled, vertical pipeline zero clipping, promoted Continue Round 2 CTA + New review in BOTH Arch & Code read-only runs, ZERO horizontal overflow!
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        window.nextLatestRun = copy(roRunBase);
        window.nextRunStatus = copy(roRunBase);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-demo', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(!q('#cr-next-setup-drawer'), 'Continuable state renders single inline config without duplicate outer drawer');
        q('[data-action="toggle-continue-roster"]').click();
        await tick();
        let runRev = 1;
        for (const loc of locales) {
          // A. Architecture mode, autoFix = ON -> 3-way segmented control enabled, zero inner overflow
          fixture.uiLocale = loc;
          fixture.config.reviewMode = 'architecture';
          fixture.config.reviewPolicy.autoFixAndReReview = true;
          fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(!q('[data-action="set-fix-mode"][data-fix-mode="origin"]').disabled, 'Arch autoFix origin button enabled in ' + loc);
          check(!q('[data-action="set-fix-mode"][data-fix-mode="reviewer"]').disabled, 'Arch autoFix reviewer button enabled in ' + loc);
          const fixSegArch = q('.exec-seg');
          check(Boolean(fixSegArch) && fixSegArch.scrollWidth <= fixSegArch.clientWidth + 1, 'Arch ON auto-fix segmented control zero inner overflow in ' + loc);
          check(document.documentElement.scrollWidth <= 330, 'Arch ON 330px zero overflow in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');

          // B. Architecture mode, autoFix = OFF -> promoted Primary Continue Round 2 CTA + Start new review (R1)
          fixture.config.reviewPolicy.autoFixAndReReview = false;
          fixture.config.reviewPolicy.allowDirectFixAndReReview = false;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          const archRoRun = copy(roRunBase);
          archRoRun.revision = ++runRev;
          events['cr.runChanged'](archRoRun);
          await tick();
          const roPrimary = q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]');
          const roNew = q('#cr-launch-actions-slot .launch-secondary-btn[data-action="new-review"]');
          check(Boolean(roPrimary && roNew), 'Promoted Continue Round 2 + New review render in Arch read-only for ' + loc);
          check(!q('[data-continue-next-round-box="true"]') && !q('[data-owner-note-input="true"]'), 'No duplicate bottom textarea/button in ' + loc);
          check(Boolean(q('#cr-continue-note-input')), 'Independent #cr-continue-note-input renders in ' + loc);
          if (loc === 'en') check(roPrimary.textContent.trim() === 'Continue Round 2', 'en primary label mismatch: ' + roPrimary.textContent);
          if (loc === 'zh') check(roPrimary.textContent.trim() === '继续第 2 轮', 'zh primary label mismatch: ' + roPrimary.textContent);
          check(document.documentElement.scrollWidth <= 330, 'Arch OFF promoted CTA 330px zero overflow in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');

          // C. Code mode, autoFix = OFF -> promoted Primary Continue Round 2 CTA + New review
          fixture.config.reviewMode = 'code';
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          const codeRoRun = copy(roRunBase);
          codeRoRun.revision = ++runRev;
          codeRoRun.reviewMode = 'code';
          codeRoRun.architectureCrossReview = undefined;
          events['cr.runChanged'](codeRoRun);
          await tick();
          check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]')), 'Promoted Continue Round 2 renders in Code read-only for ' + loc);
          check(document.documentElement.scrollWidth <= 330, 'Code OFF promoted CTA 330px zero overflow in ' + loc + ' (got ' + document.documentElement.scrollWidth + ')');
        }

        // 2. Hidden in bot-home-readonly and writable PASS runs (not hijacked!)
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        const botRoRun = copy(roRunBase);
        botRoRun.revision = ++runRev;
        botRoRun.isBotHomeOnly = true;
        botRoRun.canContinueNextRound = true; // even if spoofed, panel double-guards!
        events['cr.runChanged'](botRoRun);
        await tick();
        check(!q('[data-action="continue-next-round"]'), 'Continue Round CTA MUST hide in bot-home-readonly');
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="run-review"]')), 'Bot home stays Start Review');

        const writablePassRun = copy(roRunBase);
        writablePassRun.revision = ++runRev;
        writablePassRun.autoFixAndReReview = true;
        writablePassRun.fixPlan = { executor: 'origin', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true };
        writablePassRun.canContinueFixAndReReview = false;
        writablePassRun.canContinueNextRound = true;
        events['cr.runChanged'](writablePassRun);
        await tick();
        check(!q('[data-action="continue-next-round"]'), 'Writable PASS run MUST NOT hijack primary CTA with Continue Round');
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="run-review"]')), 'Writable PASS run stays Start Review');

        // 3. Typing owner note in independent #cr-continue-note-input does NOT pollute saved focus + clicking Continue Round 2 sends cr.continueNextRound with double-click protection
        const readyRun = copy(roRunBase);
        readyRun.revision = ++runRev;
        events['cr.runChanged'](readyRun);
        await tick();
        const focusSavesBefore = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        const noteEl = q('#cr-continue-note-input');
        check(Boolean(noteEl), 'Independent continue note input is rendered');
        noteEl.value = 'Manual edit applied to src/service.ts; please re-check concurrency.';
        noteEl.dispatchEvent(new Event('input', { bubbles: true }));
        noteEl.dispatchEvent(new Event('focusout', { bubbles: true }));
        await tick();
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusSavesBefore, 'Owner continue note MUST NOT save to cr.setWorkspaceFocus');
        const nextBtn = q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]');
        nextBtn.click();
        await tick();
        check(q('#cr-launch-actions-slot [data-action="continue-next-round"]').disabled && q('#cr-continue-note-input').disabled, 'Button & input disable while cr.continueNextRound is in flight');
        q('#cr-launch-actions-slot [data-action="continue-next-round"]').click();
        await tick();
        const nextCalls = calls.filter(c => c.method === 'cr.continueNextRound');
        check(nextCalls.length === 1, 'Double click sends strictly 1 cr.continueNextRound RPC, got ' + nextCalls.length);
        check(nextCalls[0].input.runId === 'run-ro-next-r1' && nextCalls[0].input.expectedRevision === readyRun.revision, 'RPC payload matches runId & expectedRevision');
        check(nextCalls[0].input.ownerNote === 'Manual edit applied to src/service.ts; please re-check concurrency.', 'RPC payload carries exact ownerNote');

        const activeNextR2 = copy(readyRun);
        activeNextR2.revision = ++runRev;
        activeNextR2.round = 2;
        activeNextR2.maxRounds = 2;
        activeNextR2.reportsComplete = false;
        activeNextR2.canContinueNextRound = false;
        activeNextR2.launched[0].stage = 'promptDelivered';
        activeNextR2.launched[1].stage = 'promptDelivered';
        activeNextR2.gate = { verdict: 'IN_PROGRESS', reason: 'waitingReports', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true };
        pending['cr.continueNextRound'].ok(activeNextR2);
        await tick();
        check(!q('[data-action="continue-next-round"]'), 'Continue CTA hides cleanly while Round 2 is active');
        check(!q('#cr-focus-input') && Boolean(q('#cr-running-context-strip')), 'Clean running view hides setup form while Round 2 is active');
        check(q('.run-round-pill').textContent.includes('2 / 2'), 'Round pill updates to 2 / 2');
        const settledR2 = copy(activeNextR2);
        settledR2.revision = ++runRev;
        settledR2.reportsComplete = true;
        settledR2.launched[0].stage = 'reportReady';
        settledR2.launched[1].stage = 'reportReady';
        settledR2.gate = { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true };
        events['cr.runChanged'](settledR2);
        await tick();
        check(q('#cr-focus-input')?.value === 'Saved arch focus', 'Saved workspace focus restored untouched once Round 2 settles');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies v3 engineering guards (5 guards) AND zero overflow / zero inner clipping across ALL 11 locales at 330px in BOTH 100% and 125% font zoom', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision + 1;
        fixture.workspaceProfile = { workspaceKey: 'ws-v3-guards', repoId: 'repo-v3', displayName: 'demo-v3', source: 'workspace', hasOverride: true, focus: 'Saved ws focus' };
        fixture.config.reviewMode = 'code';
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.primaryAgents = ['codex', 'devin', 'antigravity', 'cursor'];
        fixture.config.agentOrder = ['codex', 'devin', 'antigravity', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode'];
        fixture.config.extraSlots = {
          antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-3-flash', effort: 'high' } }
        };
        fixture.config.primaryAgents = ['codex', 'devin', 'antigravity', 'antigravity__2', 'cursor'];
        fixture.config.reviewers = ['codex', 'antigravity', 'antigravity__2'];
        fixture.config.reviewPolicy.maxRounds = 3;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.config.reviewPolicy.autoCloseCompletedSessions = true;
        fixture.revision = rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Guard 5 (Scheme A): Agent 3-dimension independence (no jump-to-top, ALL cards default compact collapsed, front-loaded cleanup disclosure ON 2-line / OFF 1-line)
        const cardIdsBefore = all('#primary-list > [data-agent-card]').map(el => el.dataset.agentCard);
        check(cardIdsBefore.join(',') === 'codex,devin,antigravity,antigravity__2,cursor', 'Exact user agentOrder preserved (no auto-reorder to top): ' + cardIdsBefore.join(','));
        check(q('[data-agent-card="codex"]').classList.contains('is-collapsed'), 'Selected card defaults compact collapsed in Scheme A');
        check(q('[data-agent-card="devin"]').classList.contains('is-collapsed'), 'Unselected card defaults compact collapsed in Scheme A');
        check(Boolean(q('#cr-options-drawer [data-cleanup-disclosure="true"]')), 'Front-loaded 2-line cleanup disclosure visible when autoCloseSessions=ON');

        // Guard 4a: Auto-fix Off preserves dormant fixWithReviewer (never sends fixWithReviewer: false)
        q('[data-action="set-fix-mode"][data-fix-mode="off"]').click();
        await tick();
        const offCall = [...calls].reverse().find(c => c.method === 'cr.setReviewPolicy');
        check(Boolean(offCall) && offCall.input.autoFixAndReReview === false && !('fixWithReviewer' in offCall.input), 'Switching Auto-fix Off preserves dormant fixWithReviewer');
        fixture.config.reviewPolicy.autoFixAndReReview = false;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = false;
        fixture.revision = ++rev;
        pending['cr.setReviewPolicy'].ok(copy(fixture));
        await tick();

        // Guard 4b: Extra-slot unselect (✓) vs delete (×) strict separation
        q('[data-agent-card="antigravity__2"] [data-action="toggle-reviewer"]').click();
        await tick();
        const unselectExtraCall = [...calls].reverse().find(c => c.method === 'cr.toggleReviewer');
        check(Boolean(unselectExtraCall) && unselectExtraCall.input.agent === 'antigravity__2', 'Unselecting extra slot calls cr.toggleReviewer');
        check(!calls.some(c => c.method === 'cr.removeExtraSlot'), 'Unselecting extra slot MUST NOT delete it');
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.revision = ++rev;
        pending['cr.toggleReviewer'].ok(copy(fixture));
        await tick();
        check(Boolean(q('[data-agent-card="antigravity__2"]')) && q('[data-agent-card="antigravity__2"]').classList.contains('is-collapsed'), 'Unselected extra slot stays present & collapsed');

        // Guard 4c: autoCloseSessions OFF collapses disclosure to 1 line
        fixture.config.reviewPolicy.autoCloseCompletedSessions = false;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('#cr-options-drawer [data-cleanup-disclosure="true"]'), 'Cleanup disclosure collapses to 1 line when autoCloseSessions=OFF');
        fixture.config.reviewPolicy.autoCloseCompletedSessions = true;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Guard 1 & 2: Single authoritative state resolver priority + Dual independent inputs + UTF-8 16 KiB validation + reset never clobbers continuation ownerNote
        const nowTs = Date.now();
        const contRun = {
          runId: 'run-v3-cont',
          revision: 1,
          clientRequestId: 'req-v3-cont',
          round: 2,
          maxRounds: 2,
          startedAt: nowTs - 30000,
          completedAt: nowTs - 1000,
          project: 'demo-v3',
          workspacePath: '/tmp/demo-v3',
          workspaceId: 'ws-v3-guards',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/demo-v3/run-v3-cont',
          focus: 'Saved ws focus',
          reviewMode: 'code',
          reviewScope: 'auto',
          autoFixAndReReview: true,
          allowDirectFixAndReReview: true,
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 0, remainingMedium: 2, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          reportsComplete: true,
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 0, medium: 2, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-5.4' }, reportPath: '/tmp/codex.md', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 2, low: 0, info: 0, blocking: 2, total: 2 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', effective: { model: 'gemini-4-carbon' }, reportPath: '/tmp/ag.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };
        window.nextLatestRun = copy(contRun);
        window.nextRunStatus = copy(contRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-v3-guards', displayName: 'demo-v3', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'continuable', 'Resolver enters continuable state');

        // Expand inline continuation roster so BOTH #cr-continue-note-input and #cr-focus-input coexist on distinct DOM ancestors without a duplicate outer drawer
        check(!q('#cr-next-setup-drawer'), 'Continuable state must not render duplicate outer #cr-next-setup-drawer');
        q('[data-action="toggle-continue-roster"]').click();
        await tick();
        const contInput = q('#cr-continue-note-input');
        const focusInput = q('#cr-focus-input');
        check(Boolean(contInput && focusInput) && contInput !== focusInput, 'Dual independent inputs exist with distinct DOM nodes');
        check(contInput.closest('#cr-sticky-footer') && focusInput.closest('[data-continue-roster-body="true"]'), 'Dual inputs live under separate stable DOM ancestors (sticky footer vs inline roster body)');

        // UTF-8 16 KiB validation with 3-byte CJK chars (6000 CJK chars = 18000 UTF-8 bytes > 16384 bytes even though length < 16384!)
        contInput.value = '中'.repeat(6000);
        contInput.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        check(!q('#cr-continue-note-error').hidden && q('[data-action="continue-fix-rereview"]').disabled && q('[data-action="continue-next-round"]').disabled, 'UTF-8 >16 KiB CJK note shows error and disables continue CTAs');

        // Valid continuation note survives workspace profile reset (inherit)!
        contInput.value = 'Keep this manual fix note intact';
        contInput.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        check(q('#cr-continue-note-error').hidden && !q('[data-action="continue-fix-rereview"]').disabled, 'Valid note clears error and re-enables CTAs');
        q('[data-action="toggle-options-drawer"]').click();
        await tick();
        const inheritBtn = q('[data-action="reset-workspace-profile"][data-reset-scope="inherit"]');
        check(Boolean(inheritBtn), 'Workspace drawer shows distinct Reset to inherited button when repoId present');
        inheritBtn.click();
        await tick();
        const resetProfCall = [...calls].reverse().find(c => c.method === 'cr.resetWorkspaceProfile');
        check(Boolean(resetProfCall) && resetProfCall.input.scope === 'inherit', 'Reset to inherited sends scope: inherit');
        fixture.workspaceProfile = { workspaceKey: 'ws-v3-guards', repoId: 'repo-v3', displayName: 'demo-v3', source: 'repo-inherited', hasOverride: false, focus: '' };
        fixture.revision = ++rev;
        pending['cr.resetWorkspaceProfile'].ok(copy(fixture));
        await tick();
        check(q('#cr-continue-note-input').value === 'Keep this manual fix note intact', 'Workspace reset MUST NEVER clobber continuation ownerNote');

        // Guard 3: Incomplete Lead zero-rerun wording uses Finish Lead review with existing reports
        const incompleteLeadRun = {
          ...copy(contRun),
          runId: 'run-v3-lead-retry',
          revision: 2,
          leadReviewer: 'codex',
          leadConfirmation: { slotId: 'codex', agent: 'codex', phase: 'unparsed', reportPath: '/tmp/lead.md' },
          gate: { verdict: 'INCOMPLETE', reason: 'leadConfirmationUnparsed', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true }
        };
        fixture.retryPreview = { eligible: true, sourceRunId: 'run-v3-lead-retry', sourceRound: 2, carriedForwardSlots: ['codex', 'antigravity'], rerunSlots: [], zeroRerunSettle: true };
        window.nextRetryPreview = copy(fixture.retryPreview);
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        events['cr.runChanged'](copy(incompleteLeadRun));
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'retry', 'Resolver prioritizes retry over continuable');
        check(q('[data-action="run-review"]').textContent.includes('Finish Lead review'), 'Incomplete Lead zero-rerun says Finish Lead review (never promises zero dispatches): ' + q('[data-action="run-review"]').textContent);

        // Guard 1: NEEDS_SIGN_OFF with read-only continuation secondary toggle + Persistent top-right Reset (cr.clearLatestRun)
        const signOffContRun = {
          ...copy(contRun),
          runId: 'run-v3-signoff',
          revision: 3,
          autoFixAndReReview: false,
          fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false },
          canContinueNextRound: true,
          gate: { verdict: 'NEEDS_SIGN_OFF', reason: 'manualSignOffRequired', high: 0, medium: 0, low: 2, info: 0, blocking: 0, advisory: 2, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: false }
        };
        events['cr.runChanged'](copy(signOffContRun));
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'signoff', 'Resolver enters signoff state');
        check(Boolean(q('.run-hero-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'NEEDS_SIGN_OFF renders top-right Reset and removes Collapse results');
        q('[data-action="toggle-signoff-continue"]').click();
        await tick();
        check(Boolean(q('#cr-continue-note-input')), 'Sign-off secondary continue reveals ownerNote input without forcing sign-off');
        const clearCountBeforeReset = calls.filter(c => c.method === 'cr.clearLatestRun').length;
        q('.run-reset-btn[data-action="clear-run"]').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.clearLatestRun').length === clearCountBeforeReset + 1, 'Top-right Reset calls cr.clearLatestRun');
        check(q('#app').getAttribute('data-panel-view') === 'idle' && !q('#cr-compact-result-card') && !q('#cr-collapsed-result-strip'), 'Reset returns cleanly to Round 1 idle screen with no lingering card');

        // 11-Locale × 330px × BOTH 100% AND 125% font zoom check: zero root overflow AND zero inner child clipping!
        const scopePrefixes11 = { en: 'Scope', zh: '范围', 'zh-Hant': '範圍', ja: '範囲', ko: '범위', es: 'Alcance', fr: 'Portée', pt: 'Escopo', ru: 'Область', tr: 'Kapsam', de: 'Umfang' };
        for (const zoomPct of ['100%', '125%']) {
          document.documentElement.style.fontSize = zoomPct;
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            if (zoomPct === '100%' && loc === 'zh') {
              check(q('[data-action="run-review"]').textContent.trim() === '开始审阅 (2)', 'zh idle CTA must say 开始审阅 (2), got: ' + q('[data-action="run-review"]').textContent);
            }
            if (zoomPct === '100%' && loc === 'zh-Hant') {
              check(q('[data-action="run-review"]').textContent.trim() === '開始審閱 (2)', 'zh-Hant idle CTA must say 開始審閱 (2), got: ' + q('[data-action="run-review"]').textContent);
            }
            const scopePrefixEl = q('.v3-scope-prefix');
            const scopeSelectEl = q('#cr-scope-select');
            const expPrefix = scopePrefixes11[loc];
            check(Boolean(scopePrefixEl) && scopePrefixEl.textContent.trim() === expPrefix, loc + ' @ ' + zoomPct + ' external scope prefix mismatch');
            check(Boolean(scopeSelectEl) && [...scopeSelectEl.options].every(o => !o.textContent.toLowerCase().includes(expPrefix.toLowerCase()) && !/[:：]/.test(o.textContent)), loc + ' @ ' + zoomPct + ' scope <option> must not repeat prefix');
            check(document.documentElement.scrollWidth <= 330, loc + ' @ ' + zoomPct + ' root horizontal overflow: ' + document.documentElement.scrollWidth);
            const innerNodes = all('.role-flow, .exec-seg-btn, .v3-top-row, .v3-scope-wrap, .v3-scope-prefix, .launch-primary-btn, .launch-secondary-btn, .opt-drawer-btn');
            for (const el of innerNodes) {
              check(el.scrollWidth <= el.clientWidth + 1, loc + ' @ ' + zoomPct + ' inner clipping on ' + el.className + ': ' + el.scrollWidth + '>' + el.clientWidth + ' (' + (el.textContent || '').trim().slice(0, 40) + ')');
            }
          }
        }

        // Running state stays inside the ONE main panel (NO separate hero card, NO next-setup drawer) and renders localized in-place lock hint across all 11 locales at 100% and 125% zoom!
        const runningForSub = {
          ...copy(contRun),
          runId: 'run-v3-running-sub',
          revision: 4,
          round: 1,
          maxRounds: 3,
          reportsComplete: false,
          canContinueFixAndReReview: false,
          canContinueNextRound: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'waitingReports', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowTs - 5000, effective: { model: 'gpt-5.4' } }
          ]
        };
        window.nextLatestRun = copy(runningForSub);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-v3-guards-run', displayName: 'demo-v3', branch: 'main' } });
        await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'running', 'Resolver enters running state for clean active view check');
        check(!q('#cr-hero-card') && !q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && !q('#cr-options-drawer') && q('#cr-idle-launch-card')?.dataset.viewCard === 'running', 'Running renders clean context strip + active zone with no greyed-out form/agent walls');
        for (const zoomPct of ['100%', '125%']) {
          document.documentElement.style.fontSize = zoomPct;
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            const ctxStrip = q('#cr-running-context-strip');
            check(Boolean(ctxStrip) && ctxStrip.textContent.trim().length > 0, loc + ' running context strip rendered');
            check(ctxStrip.getBoundingClientRect().right <= 330.5, loc + ' @ ' + zoomPct + ' running context strip clips right edge');
            check(ctxStrip.scrollWidth <= ctxStrip.clientWidth + 1, loc + ' @ ' + zoomPct + ' running context strip clipped: ' + ctxStrip.scrollWidth + '>' + ctxStrip.clientWidth);
            check(document.documentElement.scrollWidth <= 330, loc + ' @ ' + zoomPct + ' running state overflow: ' + document.documentElement.scrollWidth);
          }
        }
        document.documentElement.style.fontSize = '';
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies persistent top-right Reset across ALL 7 finished states, Option-1 non-blind-launching New review (normal + Bot Home + fail-closed), and 11-locale 330px 100%/125% layout', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision;
        let runRev = 10;
        const nowTs = Date.now() - 25000;
        fixture.uiLocale = 'en';
        fixture.config.reviewMode = 'code';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.reviewPolicy.maxRounds = 3;
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.workspaceProfile = { workspaceKey: 'ws-reset-7', source: 'workspace', hasOverride: true, displayName: 'demo-reset', focus: 'Old task focus' };
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const baseRun = {
          runId: 'run-r7-base',
          revision: 1,
          clientRequestId: 'req-r7-base',
          round: 1,
          maxRounds: 3,
          startedAt: nowTs - 12000,
          completedAt: nowTs - 1000,
          project: 'demo-reset',
          workspacePath: '/tmp/demo-reset',
          dispatchSettled: true,
          ownerPid: 1,
          workspaceId: 'ws-reset-7',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr-reports/demo-reset/run-r7',
          summaryDocPath: '/tmp/cr-reports/demo-reset/run-r7/review-summary.md',
          focus: 'Old task focus',
          reviewMode: 'code',
          reviewScope: 'full-repo',
          scopeToken: 'scope-full-repo',
          autoFixAndReReview: true,
          allowDirectFixAndReReview: true,
          fixWithReviewer: false,
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          canContinueFixAndReReview: false,
          canContinueNextRound: false,
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          gate: { verdict: 'PASS', reason: 'noBlockingFindings', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-5.4' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', effective: { model: 'claude-opus-4-6' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };

        // 1) Writable PASS / PASS_WITH_NOTES
        const s1Pass = { ...copy(baseRun), runId: 'r7-1-pass', revision: ++runRev };
        window.nextLatestRun = copy(s1Pass);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-reset-7', displayName: 'demo-reset', branch: 'main' } });
        await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'idle', 'State 1 (Writable PASS) stays in idle view with compact result card');
        check(Boolean(q('.run-progress-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 1 renders top-right Reset and no Collapse button');

        // 2) Writable continuable (BLOCKED at maxRounds with H/M)
        const s2Cont = {
          ...copy(baseRun),
          runId: 'r7-2-wcont',
          revision: ++runRev,
          round: 3,
          maxRounds: 3,
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 1, remainingMedium: 1, nextRound: 4, nextMaxRounds: 4, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 4, nextMaxRounds: 4, reason: 'ok' },
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 3, canAutoPass: true }
        };
        events['cr.runChanged'](s2Cont);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'continuable', 'State 2 (Writable continuable) enters continuable view');
        check(Boolean(q('.run-hero-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 2 renders top-right Reset and no Collapse button');

        // 3) Read-only continuable (paused / read-only PASS)
        const s3RoCont = {
          ...copy(baseRun),
          runId: 'r7-3-rocont',
          revision: ++runRev,
          autoFixAndReReview: false,
          fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false },
          canContinueFixAndReReview: false,
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 2, nextMaxRounds: 3, reason: 'ok' }
        };
        events['cr.runChanged'](s3RoCont);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'continuable', 'State 3 (Read-only continuable PASS) enters continuable view');
        check(Boolean(q('.run-hero-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 3 renders top-right Reset and no Collapse button');

        // 4) STOPPED / INCOMPLETE / retry
        const s4Retry = {
          ...copy(baseRun),
          runId: 'r7-4-retry',
          revision: ++runRev,
          stopRequestedAt: nowTs - 1500,
          gate: { verdict: 'STOPPED', reason: 'stoppedByUser', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 1, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: false }
        };
        events['cr.runChanged'](s4Retry);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'retry', 'State 4 (STOPPED/retry) enters retry view');
        check(Boolean(q('.run-hero-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 4 renders top-right Reset and no Collapse button');

        // 5) NEEDS_SIGN_OFF
        const s5SignOff = {
          ...copy(baseRun),
          runId: 'r7-5-signoff',
          revision: ++runRev,
          gate: { verdict: 'NEEDS_SIGN_OFF', reason: 'manualSignOffRequired', high: 0, medium: 0, low: 2, info: 0, blocking: 0, advisory: 2, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: false }
        };
        events['cr.runChanged'](s5SignOff);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'signoff', 'State 5 (NEEDS_SIGN_OFF) enters signoff view');
        check(Boolean(q('.run-hero-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 5 renders top-right Reset and no Collapse button');

        // 6) Non-continuable BLOCKED (round 1 / 3 with needsNextRound: true) -> before Reset CTA is Start Round 2; after Reset CTA returns to Round 1 Start Review (2), persists across workspace restore, and keeps reviewers/models!
        const s6Blocked = {
          ...copy(baseRun),
          runId: 'r7-6-blocked',
          revision: ++runRev,
          round: 1,
          maxRounds: 3,
          scopeToken: 'scope-full-repo',
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: true }
        };
        events['cr.runChanged'](s6Blocked);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'idle', 'State 6 (Non-continuable BLOCKED) renders idle + compact result card');
        check(q('[data-action="run-review"]').textContent.includes('Round 2'), 'State 6 before Reset shows Start Round 2 CTA: ' + q('[data-action="run-review"]').textContent);
        check(Boolean(q('.run-progress-right .run-reset-btn[data-action="clear-run"]')), 'State 6 renders top-right Reset');
        const clearsBeforeS6 = calls.filter(c => c.method === 'cr.clearLatestRun').length;
        window.nextLatestRun = copy(s6Blocked);
        q('.run-progress-right .run-reset-btn[data-action="clear-run"]').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.clearLatestRun').length === clearsBeforeS6 + 1, 'State 6 Reset calls cr.clearLatestRun');
        check(!q('#cr-compact-result-card') && q('[data-action="run-review"]').textContent.trim() === 'Start Review (2)', 'State 6 Reset restores Round 1 Start Review (2) and preserves reviewers: ' + q('[data-action="run-review"]').textContent);
        // Simulate reopen / workspace restore (cr.getLatestRun returns null after clearLatestRun) -> cleared run MUST NOT resurrect!
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-reset-7-reopen', displayName: 'demo-reset', branch: 'main' } });
        await tick(); await tick();
        check(!q('#cr-compact-result-card') && q('#app').getAttribute('data-panel-view') === 'idle', 'Reopen / restore after Reset never resurrects cleared run');

        // 7) Bot Home finished review
        fixture.isBotWorkspace = true;
        fixture.focusedWorkspace = { isBotWorkspace: true, workspaceId: 'bot:home-1' };
        fixture.botWorkspace = { workspaceId: 'bot:home-1', displayName: 'Bot Home' };
        fixture.revision = ++rev;
        const s7BotPass = {
          ...copy(baseRun),
          runId: 'r7-7-bot',
          revision: ++runRev,
          isBotHomeOnly: true,
          autoFixAndReReview: false,
          fixPlan: { executor: 'none', reason: 'bot-home-readonly', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false }
        };
        window.nextLatestRun = copy(s7BotPass);
        hostEvents['workspace.changed']({ context: { workspaceId: 'bot:home-1', displayName: 'Bot Home', branch: '' } });
        await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'idle' && q('#app').getAttribute('data-bot-home') === 'true', 'State 7 (Bot Home PASS) renders Bot Home compact result card');
        check(Boolean(q('.run-progress-right .run-reset-btn[data-action="clear-run"]')) && !q('[data-action="collapse-results"]'), 'State 7 renders top-right Reset and no Collapse button');

        // 7b) Bot Home retry -> + New review calls cr.clearLatestRun and SKIPS cr.setReviewPolicy scope write!
        const s7BotRetry = { ...copy(s7BotPass), runId: 'r7-7-bot-retry', revision: ++runRev, stopRequestedAt: nowTs - 500, gate: { ...s4Retry.gate } };
        events['cr.runChanged'](s7BotRetry);
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'retry', 'Bot Home STOPPED enters retry view');
        const policyCallsBeforeBotNew = calls.filter(c => c.method === 'cr.setReviewPolicy').length;
        const runCallsBeforeBotNew = calls.filter(c => c.method === 'cr.runReview').length;
        q('[data-action="new-review"]').click();
        await tick();
        if (pending['cr.setWorkspaceFocus']) {
          fixture.workspaceProfile.focus = '';
          fixture.revision = ++rev;
          pending['cr.setWorkspaceFocus'].ok(copy(fixture));
          await tick();
        }
        check(calls.filter(c => c.method === 'cr.runReview').length === runCallsBeforeBotNew, 'Bot Home + New review NEVER calls cr.runReview');
        check(calls.filter(c => c.method === 'cr.setReviewPolicy').length === policyCallsBeforeBotNew, 'Bot Home + New review skips reviewScope reset write');
        check(q('#app').getAttribute('data-panel-view') === 'idle' && !q('#cr-compact-result-card'), 'Bot Home + New review returns cleanly to idle');

        // Restore non-Bot workspace for fail-closed + 11-locale 100%/125% zoom checks
        fixture.isBotWorkspace = false;
        fixture.focusedWorkspace = { isBotWorkspace: false, workspaceId: 'ws-reset-7' };
        fixture.botWorkspace = null;
        fixture.workspaceProfile = { workspaceKey: 'ws-reset-7', source: 'workspace', hasOverride: true, displayName: 'demo-reset', focus: 'Keep on fail' };
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Fail-closed test: if cr.clearLatestRun rejects during Reset or + New review, UI stays intact and focus/scope are untouched!
        const sFailCont = { ...copy(s2Cont), runId: 'r7-fail-closed', revision: ++runRev };
        window.nextLatestRun = copy(sFailCont);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-reset-7-fail', displayName: 'demo-reset', branch: 'main' } });
        await tick(); await tick();
        const origReq = window.orca.plugin.request;
        let failClearOnce = true;
        window.orca.plugin.request = function(method, input) {
          if (method === 'cr.clearLatestRun' && failClearOnce) {
            failClearOnce = false;
            calls.push({ method, input: copy(input) });
            return Promise.reject(new Error('disk lock busy'));
          }
          return origReq.call(this, method, input);
        };
        const focusBeforeFail = calls.filter(c => c.method === 'cr.setWorkspaceFocus').length;
        const policyBeforeFail = calls.filter(c => c.method === 'cr.setReviewPolicy').length;
        q('[data-action="new-review"]').click();
        await tick();
        check(q('#app').getAttribute('data-panel-view') === 'continuable', 'Fail-closed: failed cr.clearLatestRun keeps continuable hero card intact');
        check(calls.filter(c => c.method === 'cr.setWorkspaceFocus').length === focusBeforeFail && calls.filter(c => c.method === 'cr.setReviewPolicy').length === policyBeforeFail, 'Fail-closed: failed cr.clearLatestRun does NOT mutate focus or scope');
        window.orca.plugin.request = origReq;

        // 11-Locale × 330px × 100%/125% zoom check across continuable, retry, signoff, and compact-result states
        const layoutStates = [
          { name: 'continuable', run: { ...copy(s2Cont), runId: 'r7-lay-cont', revision: ++runRev } },
          { name: 'retry', run: { ...copy(s4Retry), runId: 'r7-lay-retry', revision: ++runRev } },
          { name: 'signoff', run: { ...copy(s5SignOff), runId: 'r7-lay-signoff', revision: ++runRev } },
          { name: 'compact', run: { ...copy(s1Pass), runId: 'r7-lay-pass', revision: ++runRev } }
        ];
        for (const st of layoutStates) {
          events['cr.runChanged'](st.run);
          await tick();
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              const resetBtn = q('.run-reset-btn[data-action="clear-run"]');
              check(Boolean(resetBtn), st.name + ' missing top-right Reset in ' + loc);
              if (zoomPct === '100%' && loc === 'zh') {
                check(resetBtn.textContent.trim() === '重置', 'zh Reset label mismatch: ' + resetBtn.textContent);
                const newBtnZh = q('[data-action="new-review"]');
                if (newBtnZh) check(newBtnZh.textContent.trim() === '新建审阅', 'zh New review label mismatch: ' + newBtnZh.textContent);
              }
              if (zoomPct === '100%' && loc === 'en') {
                check(resetBtn.textContent.trim() === 'Reset', 'en Reset label mismatch: ' + resetBtn.textContent);
                const newBtnEn = q('[data-action="new-review"]');
                if (newBtnEn) check(newBtnEn.textContent.trim() === 'New review', 'en New review label mismatch: ' + newBtnEn.textContent);
              }
              check(document.documentElement.scrollWidth <= 330, st.name + ' ' + loc + ' @ ' + zoomPct + ' root overflow: ' + document.documentElement.scrollWidth);
              const checkNodes = all('.run-reset-btn, .run-progress-head, .run-hero-head, [data-action="new-review"], .launch-primary-btn, .launch-secondary-btn');
              for (const el of checkNodes) {
                check(el.scrollWidth <= el.clientWidth + 1, st.name + ' ' + loc + ' @ ' + zoomPct + ' inner clipping on ' + el.className + ': ' + el.scrollWidth + '>' + el.clientWidth + ' (' + (el.textContent || '').trim().slice(0, 40) + ')');
              }
            }
          }
        }
        document.documentElement.style.fontSize = '';
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Panel followLatest UI: __latest__ option, Devin vendor switch latest family, Pi/OpenCode/Cursor client default without unlisted, 330px x 11 locales x 100%/125% zoom', t => {
  const scenario = `
    <script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const latest = method => calls.filter(c => c.method === method).at(-1);
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
      async function scenario() {
        await tick();
        let rev = fixture.revision || 1;
        fixture.catalog.configuredModels = {
          pi: 'xiaomi-token-plan-cn/mimo-v2.6-pro',
          cursor: 'claude-fable-5-2'
        };
        fixture.catalog.agents.codex = [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }], isDefault: true },
          { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }] }
        ];
        fixture.catalog.agents.pi = [
          { id: 'xiaomi-token-plan-cn/mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', efforts: ['off', 'high'] },
          { id: 'xiaomi-token-plan-cn/mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', efforts: ['off', 'high'] }
        ];
        fixture.catalog.agents.opencode = [
          { id: 'nearai/deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated', label: 'nearai/DeepSeek V4.1 Flash 1017', efforts: ['low', 'high'] }
        ];
        fixture.catalog.agents.cursor = [
          { id: 'default', label: 'Auto', efforts: [] },
          { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts: [] }
        ];
        fixture.catalog.devinVendors = [
          {
            vendor: 'Claude',
            models: [
              { family: 'Claude Opus 5.6', efforts: [{ id: 'claude-opus-5-6-high', label: 'High' }] },
              { family: 'Claude Fable 5.2', efforts: [{ id: 'claude-fable-5-2-high', label: 'High' }, { id: 'claude-fable-5-2-max', label: 'Max' }] }
            ]
          },
          {
            vendor: 'Google',
            models: [
              { family: 'Gemini 4 Carbon', efforts: [{ id: 'gemini-4-carbon-high', label: 'High' }] },
              { family: 'Gemini 4 Neon', efforts: [{ id: 'gemini-4-neon-high', label: 'High' }, { id: 'gemini-4-neon-xhigh', label: 'XHigh' }] }
            ]
          }
        ];
        fixture.config.reviewers = ['codex', 'devin'];
        fixture.config.primaryAgents = ['codex', 'devin', 'cursor', 'pi', 'opencode', 'antigravity'];
        fixture.config.agentOrder = ['codex', 'devin', 'cursor', 'pi', 'opencode', 'antigravity', 'claude', 'mimo-code'];
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', followLatest: true };
        fixture.config.agents.devin = { vendor: 'Claude', family: 'Claude Fable 5.2', model: 'claude-fable-5-2-high', fast: false, followLatest: true };
        fixture.config.agents.cursor = { model: 'default' };
        fixture.config.agents.pi = { model: 'default' };
        fixture.config.agents.opencode = { model: 'default' };
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 1. Expand Codex & Devin rows -> Codex renders __latest__ top option selected
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        q('[data-agent-card="devin"] [data-action="toggle-card-expand"]').click();
        await tick();
        const codexSel = q('select[data-action="select-model"][data-agent="codex"]');
        check(Boolean(codexSel), 'Codex model select must render');
        check(codexSel.value === '__latest__', 'Codex followLatest=true selects __latest__ option, got ' + codexSel.value);
        check(codexSel.options[0].textContent.includes('Latest (GPT-6.3-Astra)'), 'Codex __latest__ label shows resolved latest model: ' + codexSel.options[0].textContent);

        // 2. Clicking effort while in followLatest preserves followLatest: true!
        const ultraBtn = q('[data-action="set-effort"][data-agent="codex"][data-effort="ultra"]');
        check(Boolean(ultraBtn), 'Codex Ultra effort button must render');
        ultraBtn.click();
        await tick();
        check(latest('cr.setAgentModel').input.followLatest === true, 'Changing effort while in Latest mode must preserve followLatest: true');
        check(latest('cr.setAgentModel').input.model === 'gpt-6.3-astra' && latest('cr.setAgentModel').input.effort === 'ultra', 'Effort change sends resolved concrete model + new effort');
        fixture.config.agents.codex.effort = 'ultra';
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();

        // 3. Selecting concrete model clears followLatest
        const codexSel1 = q('select[data-action="select-model"][data-agent="codex"]');
        codexSel1.value = 'gpt-6.2-astra';
        codexSel1.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        check(latest('cr.setAgentModel').input.followLatest === undefined, 'Picking concrete model omits followLatest');
        check(latest('cr.setAgentModel').input.model === 'gpt-6.2-astra', 'Picking concrete model sends exact ID');
        fixture.config.agents.codex = { model: 'gpt-6.2-astra', effort: 'ultra' };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();

        // 4. Selecting __latest__ re-enables followLatest: true with concrete resolved model
        const codexSel2 = q('select[data-action="select-model"][data-agent="codex"]');
        codexSel2.value = '__latest__';
        codexSel2.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        check(latest('cr.setAgentModel').input.followLatest === true && latest('cr.setAgentModel').input.model === 'gpt-6.3-astra', 'Picking __latest__ sends followLatest: true + resolved concrete model');
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'ultra', followLatest: true };
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();

        // 5. Devin vendor switch Claude -> Google picks ranked latest Gemini 4 Neon (not index 0 Carbon) with followLatest: true!
        const devinFamSel = q('select[data-action="select-devin-family"][data-agent="devin"]');
        check(Boolean(devinFamSel) && devinFamSel.value === '__latest__', 'Devin followLatest selects __latest__');
        check(devinFamSel.options[0].textContent.includes('Claude Fable 5.2'), 'Devin Claude __latest__ keeps Claude Fable 5.2: ' + devinFamSel.options[0].textContent);
        const devinVendorSel = q('select[data-action="select-devin-vendor"][data-agent="devin"]');
        devinVendorSel.value = 'Google';
        devinVendorSel.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        const devinReq = latest('cr.setDevinModel').input;
        check(devinReq.vendor === 'Google' && devinReq.family === 'Gemini 4 Neon' && devinReq.model === 'gemini-4-neon-high' && devinReq.followLatest === true, 'Switching Devin vendor to Google picks Gemini 4 Neon with followLatest: true: ' + JSON.stringify(devinReq));
        fixture.config.agents.devin = { vendor: 'Google', family: 'Gemini 4 Neon', model: 'gemini-4-neon-high', fast: false, followLatest: true };
        fixture.revision = ++rev;
        pending['cr.setDevinModel'].ok(copy(fixture));
        await tick();

        // 6. Client-routed channels (Cursor, Pi, OpenCode) expand cleanly with ZERO '(unlisted)' warnings
        for (const id of ['cursor', 'pi', 'opencode']) {
          const card = q('[data-agent-card="' + id + '"]');
          if (card && card.getAttribute('data-card-expanded') === 'false') {
            card.querySelector('[data-action="toggle-card-expand"]').click();
            await tick();
          }
          const sel = q('select[data-action="select-model"][data-agent="' + id + '"]');
          check(Boolean(sel), id + ' select must render');
          check(sel.value === 'default', id + ' defaults to default option, got ' + sel.value);
          const opt0 = sel.options[0].textContent || '';
          check(!opt0.includes('unlisted'), id + ' default option must never show unlisted: ' + opt0);
          if (id === 'pi') {
            check(opt0.includes('MiMo-V2.6-Pro'), 'Pi default option shows configuredModelId hint: ' + opt0);
          }
          if (id === 'cursor') {
            check(opt0 === 'Auto', 'Cursor default option shows Auto: ' + opt0);
          }
        }

        // 7. Collapsed 1-row summary shows Latest badge when followLatest=true
        const codexCard = q('[data-agent-card="codex"]');
        codexCard.querySelector('[data-action="toggle-card-expand"]').click();
        await tick();
        const compactEn = (q('[data-agent-card="codex"] .agent-compact-model').textContent || '').trim();
        check(compactEn.includes('Latest') && compactEn.includes('GPT-6.3-Astra'), 'Collapsed Codex summary shows Latest + model in en: ' + compactEn);

        // 8. 330px x 11 locales x 100%/125% zoom: zero overflow & zero clipping
        for (const zoomPct of ['100%', '125%']) {
          document.documentElement.style.fontSize = zoomPct;
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            if (zoomPct === '100%' && loc === 'zh') {
              const zhCompact = (q('[data-agent-card="codex"] .agent-compact-model').textContent || '').trim();
              check(zhCompact.includes('最新') && zhCompact.includes('GPT-6.3-Astra'), 'Collapsed Codex summary in zh: ' + zhCompact);
              const zhDevinOpt0 = q('select[data-action="select-devin-family"][data-agent="devin"]').options[0].textContent || '';
              check(zhDevinOpt0.includes('最新（Gemini 4 Neon）'), 'Devin zh latest option: ' + zhDevinOpt0);
              const zhPiOpt0 = q('select[data-action="select-model"][data-agent="pi"]').options[0].textContent || '';
              check(zhPiOpt0.includes('客户端默认（MiMo-V2.6-Pro）') && !zhPiOpt0.includes('未收录'), 'Pi zh client default: ' + zhPiOpt0);
            }
            check(document.documentElement.scrollWidth <= 330, 'followLatest ' + loc + ' @ ' + zoomPct + ' overflow: ' + document.documentElement.scrollWidth);
          }
        }
        document.documentElement.style.fontSize = '';
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies overnight (>24h) continued runs show current-round elapsed timer instead of stale original startedAt', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };

      async function scenario() {
        await tick();
        let rev = fixture.revision + 1;
        fixture.workspaceProfile = { workspaceKey: 'ws-demo', repoId: 'repo-demo', displayName: 'demo', source: 'workspace', hasOverride: true, focus: '' };
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const nowMs = Date.now();
        const oldStartedAt = nowMs - 25 * 60 * 60 * 1000; // 25 hours ago
        const contStartedAt = nowMs - 5000; // 5 seconds ago

        // 1. Overnight cr.continueNextRound active run with activeRoundStartedAt
        const contNextRun = {
          runId: '20261222T181221Z-r2',
          revision: 20,
          clientRequestId: 'req-overnight-next',
          round: 3,
          maxRounds: 3,
          startedAt: oldStartedAt,
          activeRoundStartedAt: contStartedAt,
          manualContinueRound: 3,
          manualContinuations: [{ at: contStartedAt, fromRound: 2, toRound: 3, fromMaxRounds: 2, toMaxRounds: 3, hasOwnerNotes: false }],
          project: 'demo',
          workspacePath: '/tmp/demo',
          workspaceId: 'ws-demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr/20261222T181221Z-r2',
          focus: '',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'waitingReports', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 3, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', startedAt: contStartedAt, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/round-3/codex-review.md' },
            { agent: 'claude', status: 'accepted', stage: 'promptDelivered', startedAt: contStartedAt, requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr/round-3/claude-review.md' }
          ]
        };
        window.nextLatestRun = copy(contNextRun);
        window.nextRunStatus = copy(contNextRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-demo', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();

        const heroElapsed = q('.run-total-metric.run-elapsed');
        check(Boolean(heroElapsed), 'Running hero elapsed metric must render');
        check(Number(heroElapsed.getAttribute('data-elapsed-start')) === contStartedAt, 'Hero data-elapsed-start must use activeRoundStartedAt (' + contStartedAt + '), got ' + heroElapsed.getAttribute('data-elapsed-start'));
        const heroText = (heroElapsed.textContent || '').trim();
        check(!heroText.startsWith('25:') && !heroText.includes('25h'), 'Hero elapsed text must show current round seconds (e.g. 0:05), NOT 25h: ' + heroText);

        // 2. Overnight cr.continueFixAndReReview post-fix re-review (legacy run without activeRoundStartedAt, falling back to manualExtensions[].at)
        const contFixReReviewStart = nowMs - 8000;
        const contFixRun = copy(contNextRun);
        contFixRun.revision = 21;
        delete contFixRun.activeRoundStartedAt;
        delete contFixRun.manualContinuations;
        contFixRun.manualExtensions = [{ at: contFixReReviewStart, fromRound: 2, fromMaxRounds: 2, toMaxRounds: 3, remainingHigh: 1, remainingMedium: 0 }];
        contFixRun.fixHandoff = { mode: 'multiAgentCrossReview', fixer: 'claude', fixerRole: 'origin', reReviewers: ['codex', 'claude'], phase: 'completed', startedAt: contFixReReviewStart, completedAt: nowMs - 2000, reportPath: '/tmp/cr/round-3/fix-summary-claude.md' };
        contFixRun.launched[0].startedAt = contFixReReviewStart;
        contFixRun.launched[1].startedAt = contFixReReviewStart;
        events['cr.runChanged'](contFixRun);
        await tick();

        const heroElapsed2 = q('.run-total-metric.run-elapsed');
        check(Boolean(heroElapsed2), 'Running hero elapsed metric must render on legacy continued run');
        check(Number(heroElapsed2.getAttribute('data-elapsed-start')) === contFixReReviewStart, 'Legacy continued run must fall back to manualExtensions[].at (' + contFixReReviewStart + '), got ' + heroElapsed2.getAttribute('data-elapsed-start'));
        const heroText2 = (heroElapsed2.textContent || '').trim();
        check(!heroText2.startsWith('25:') && !heroText2.includes('25h'), 'Legacy continued run elapsed text must show current round seconds, NOT 25h: ' + heroText2);

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('real Chromium verifies clean running view (read-only context strip + full-attention active zone, zero greyed-out form/agent walls, zero next-setup accordion), covers Bot Home & stopping/unknown/checkpointOnly, and passes 330px x 11 locales x 100%/125% zoom in dark & light themes', (t?: ChromiumTestContext) => {
  const html = fs.readFileSync(path.join(process.cwd(), 'panel', 'index.html'), 'utf8')
  assert.ok(!html.includes('data-action="focus-run-session"'), 'panel/index.html must not contain focus-run-session button')
  assert.ok(!html.includes('session-peek-drawer'), 'panel/index.html must not contain session-peek-drawer DOM/CSS')
  assert.ok(!html.includes('cr-session-peek-slot'), 'panel/index.html must not contain cr-session-peek-slot')
  assert.ok(!html.includes('sessionPeekTitle'), 'panel/index.html must not contain dead sessionPeek i18n keys')
  assert.ok(!html.includes('renderRunningHeroCardHtml'), 'panel/index.html must not contain separate running takeover renderer')
  assert.ok(!html.includes('v3NextSetupRunning'), 'panel/index.html must not contain dead v3NextSetupRunning i18n keys')

  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const act = name => q('[data-action="' + name + '"]');
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision + 1;
        fixture.uiLocale = 'en';
        fixture.workspaceProfile = { workspaceKey: 'ws-demo-clean', repoId: 'repo-demo-clean', displayName: 'demo-wallet', source: 'workspace', hasOverride: true, focus: 'Check auth flow' };
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.leadReviewer = 'antigravity';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const activeRun = {
          runId: 'run-clean-ui-1',
          revision: 5,
          clientRequestId: 'req-clean-ui-1',
          round: 1,
          maxRounds: 2,
          startedAt: Date.now() - 15000,
          project: 'demo-wallet',
          workspacePath: '/tmp/demo-wallet',
          workspaceId: 'ws-demo-clean',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reviewMode: 'code',
          reviewScope: 'auto',
          autoFixAndReReview: true,
          fixWithReviewer: false,
          fixPlan: { executor: 'origin', reason: 'origin-fix', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          reportDir: '/tmp/cr/run-clean-ui-1',
          focus: 'Check auth flow',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          leadReviewer: 'antigravity',
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 1, reportsComplete: false, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', liveState: 'done', launchSurface: 'chat', dispatchId: 'ctx_c1', launchRef: 'structworker_c1', startedAt: Date.now() - 14000, requested: { model: 'gpt-6.3-astra' }, effective: { model: 'gpt-6.3-astra' }, reportPath: '/tmp/cr/run-clean-ui-1/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
            { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', launchSurface: 'chat', dispatchId: 'ctx_a1', launchRef: 'structworker_a1', startedAt: Date.now() - 14000, requested: { model: 'gemini-4-carbon' }, effective: { model: 'gemini-4-carbon' }, reportPath: '/tmp/cr/run-clean-ui-1/antigravity-review.md' }
          ],
          dedupedFindings: [
            { id: 'live-f1', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Missing nonce validation on refresh token', sources: ['codex'], status: 'open' }
          ]
        };
        window.nextLatestRun = copy(activeRun);
        window.nextRunStatus = copy(activeRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-demo-clean', displayName: 'demo-wallet', branch: 'main' } });
        await tick(); await tick(); await tick();

        // 1. Clean running surface: NO greyed-out top setup wall, NO greyed-out bottom agent wall, NO options drawer, NO next-setup accordion, NO launch buttons!
        const mainCard = q('#cr-idle-launch-card');
        const ctxStrip = q('#cr-running-context-strip');
        const ctxFocus = q('[data-running-context-focus="true"]');
        const activeZoneEl = q('#cr-run-active-zone');
        check(Boolean(mainCard) && mainCard.dataset.viewCard === 'running' && mainCard.dataset.runningLocked === 'true', 'Active review renders inside clean running surface');
        check(Boolean(ctxStrip) && !ctxStrip.textContent.startsWith('Code') && ctxStrip.textContent.includes('Auto') && ctxStrip.textContent.includes('Codex') && ctxStrip.textContent.includes('★ Antigravity'), 'Read-only context summary strip omits legacy Code prefix and shows scope, Lead roster, and fix policy: ' + (ctxStrip && ctxStrip.textContent));
        check(Boolean(ctxFocus) && ctxFocus.textContent.includes('Focus: Check auth flow'), 'Optional truncated 1-line focus note renders when active focus is non-empty');
        check(!q('#cr-setup-fields') && !q('#cr-focus-input') && !q('#cr-scope-select') && !q('.role-flow'), 'Must NOT render greyed-out disabled top setup form while running');
        check(!q('#cr-agents-section') && !q('#other-disclosure') && !q('.agent-card') && !q('#cr-options-drawer'), 'Must NOT render greyed-out disabled agent cards or options drawer while running');
        check(!q('#cr-hero-card') && !q('#cr-next-setup-drawer'), 'Must NOT render separate #cr-hero-card takeover or #cr-next-setup-drawer accordion while running');
        check(!act('run-review') && !act('new-review'), 'Must NEVER render Start Review or New Review while active');
        check(!act('focus-run-session') && !q('[data-session-peek-drawer]') && !q('#cr-session-peek-slot'), 'Must NOT render Open session or Session Peek');
        check(all('#cr-running-context-strip input, #cr-running-context-strip select, #cr-running-context-strip button').length === 0, 'Context strip must be pure read-only text (no disabled form widgets)');

        // 2. Layout order right below slim topbar: read-only context strip -> full-attention active zone -> single-row compact macOS activity footer with right-aligned Stop
        const topbarEl = q('#topbar');
        const stopBtn = act('stop-review');
        const stopBar = stopBtn && stopBtn.closest('.rd-footer-bar.is-running');
        const progressEl = q('.run-progress');
        check(Boolean(topbarEl && activeZoneEl && stopBtn && stopBar && progressEl), 'All clean running sections render');
        check(ctxStrip.getBoundingClientRect().top <= topbarEl.getBoundingClientRect().bottom + 20, 'Context strip sits directly beneath slim top utility bar');
        check(ctxStrip.getBoundingClientRect().bottom <= activeZoneEl.getBoundingClientRect().top + 12, 'Active run zone sits directly below read-only context strip');
        check(all('#cr-launch-actions-slot button').length === 1, 'Running actions slot has exactly one button (Stop review)');
        check(stopBtn.getBoundingClientRect().width < 140 && stopBtn.getBoundingClientRect().right >= window.innerWidth - 20, 'Stop button is compact content-sized and right-aligned');
        check(Boolean(stopBtn.closest('#cr-sticky-footer')) && stopBtn.getBoundingClientRect().top >= progressEl.getBoundingClientRect().top, 'Stop button is pinned in sticky bottom action footer below scrollable progress');
        check(Boolean(q('[data-progress-agent="codex"]')) && Boolean(q('[data-progress-agent="antigravity"]')), 'Per-slot progress rows render for all reviewers');
        // Item 106 live progressive findings preview remains intact with clickable file:line and zero triage write buttons!
        const liveRow = q('.run-finding-row.is-live-preview[data-finding-id="live-f1"]');
        check(Boolean(liveRow) && Boolean(liveRow.querySelector('[data-action="open-finding-file"]')) && all('.finding-triage-btn').length === 0, 'Live findings preview renders with clickable file:line and hidden triage write buttons');

        // 3. Read-only / active affordances remain fully interactive: poll-run, open-report, open-finding-file, and stop-review!
        const pollsBefore = calls.filter(c => c.method === 'cr.getLatestRun').length;
        act('poll-run').click();
        await tick();
        check(calls.filter(c => c.method === 'cr.getLatestRun').length > pollsBefore, 'Refresh status icon stays interactive while running');
        act('open-report').click();
        await tick();
        check(calls.some(c => c.method === 'cr.readReport'), 'View report stays interactive while running');
        if (pending['cr.readReport']) pending['cr.readReport'].ok({ kind: 'summary', title: 'Summary', content: '# Live Summary', tabs: [] });
        await tick();
        if (q('[data-action="close-report-viewer"]')) { q('[data-action="close-report-viewer"]').click(); await tick(); }

        // 4. Verify stopping + checkpointOnly stays in clean running view
        const stoppingRun = copy(activeRun);
        stoppingRun.revision = 6;
        stoppingRun.stopRequestedAt = Date.now();
        stoppingRun.stopCoordinatorDelivery = 'checkpointOnly';
        events['cr.runChanged'](copy(stoppingRun));
        await tick();
        check(q('#cr-idle-launch-card')?.dataset.viewCard === 'running' && !q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && Boolean(q('.run-stop-checkpoint-note')) && act('stop-review').disabled, 'Stopping + checkpointOnly stays in clean running view with disabled Stopping button');

        // Restore normal running state for 11-locale x 100%/125% zoom x dark/light layout checks
        events['cr.runChanged']({ ...copy(activeRun), revision: 7 });
        await tick();

        // 5. 330px x 11 locales x 100%/125% zoom x dark & light themes -> zero horizontal overflow & zero inner child clipping
        for (const scheme of ['dark', 'light']) {
          hostEvents['theme']({ colorScheme: scheme });
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              check(!act('focus-run-session') && !q('[data-session-peek-drawer]') && !q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section'), 'Clean running invariant holds in ' + loc + ' (' + scheme + ')');
              check(document.documentElement.scrollWidth <= 330, 'Clean running ' + loc + ' (' + scheme + ') @ ' + zoomPct + ' horizontal overflow: ' + document.documentElement.scrollWidth);
              const curCard = q('#cr-idle-launch-card');
              const curCtx = q('#cr-running-context-strip');
              const curStop = act('stop-review');
              check(curCard.getBoundingClientRect().right <= 330.5, 'Main surface clips right edge in ' + loc + ' (' + scheme + ') @ ' + zoomPct);
              check(curCtx.getBoundingClientRect().right <= 330.5 && curCtx.scrollWidth <= curCtx.clientWidth + 1, 'Context strip clips in ' + loc + ' (' + scheme + ') @ ' + zoomPct);
              check(curStop.getBoundingClientRect().right <= 330.5 && curStop.getBoundingClientRect().width < 160, 'Stop button stays compact and inside 330px in ' + loc + ' (' + scheme + ') @ ' + zoomPct);
              check(curStop.scrollWidth <= curStop.clientWidth + 1, 'Stop button inner text clips in ' + loc + ' (' + scheme + ') @ ' + zoomPct + ': ' + curStop.textContent);
              for (const rowEl of all('.run-agent-row')) {
                check(rowEl.getBoundingClientRect().right <= curCard.getBoundingClientRect().right + 1, 'Per-slot progress row clips right edge in ' + loc + ' (' + scheme + ') @ ' + zoomPct);
              }
            }
          }
        }
        hostEvents['theme']({ colorScheme: 'dark' });
        document.documentElement.style.fontSize = '';

        // 6. Bot Home active run uses crisp Bot read-only context strip cleanly with zero overflow
        fixture.uiLocale = 'en';
        fixture.isBotWorkspace = true;
        fixture.focusedWorkspace = { workspaceId: 'folder:bot-single', displayName: 'Bot Single', isBotWorkspace: true };
        fixture.botWorkspace = { workspaceId: 'folder:bot-single', name: 'Bot Single', path: '/home/.orca/bots/bot-single' };
        fixture.revision = ++rev;
        const botActiveRun = { ...copy(activeRun), runId: 'run-bot-single-1', revision: 8, maxRounds: 1, isBotHomeOnly: true, focus: '' };
        window.nextLatestRun = copy(botActiveRun);
        window.nextRunStatus = copy(botActiveRun);
        events['cr.stateChanged'](copy(fixture));
        hostEvents['workspace.changed']({ context: { workspaceId: 'folder:bot-single', displayName: 'Bot Single', branch: '' } });
        await tick(); await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'running' && q('#app').getAttribute('data-bot-home') === 'true', 'Bot Home enters clean running view');
        check(q('#cr-idle-launch-card')?.dataset.viewCard === 'running' && !q('#cr-hero-card') && !q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section') && !q('#cr-options-drawer') && Boolean(act('stop-review')), 'Bot Home running renders clean context strip + full-width Stop without greyed-out walls');
        check(q('#cr-running-context-strip').textContent.includes('Bot') && !q('[data-running-context-focus="true"]'), 'Bot Home context strip shows Bot read-only label and omits empty focus line');
        check(document.documentElement.scrollWidth <= 330, 'Bot Home clean running has zero overflow at 330px');

        // 7. Unknown-sync state (transient launch timeout) stays in clean running view with Check Status CTA, then returns cleanly to idle when settled
        fixture.isBotWorkspace = false;
        fixture.focusedWorkspace = { workspaceId: 'ws-unknown-sync', displayName: 'demo-unknown', isBotWorkspace: false };
        delete fixture.botWorkspace;
        fixture.workspaceProfile = { workspaceKey: 'ws-unknown-sync', repoId: 'repo-u', displayName: 'demo-unknown', source: 'workspace', hasOverride: true, focus: '' };
        fixture.revision = ++rev;
        window.nextLatestRun = null;
        window.nextRunStatus = null;
        events['cr.stateChanged'](copy(fixture));
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-unknown-sync', displayName: 'demo-unknown', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'idle' && !q('#cr-focus-input').disabled && Boolean(act('run-review')) && Boolean(q('#cr-agents-section')), 'Idle state restores full interactive setup & agent cards cleanly');
        act('run-review').click();
        await tick();
        pending['cr.runReview'].no(new Error('IPC timeout'));
        await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'running' && q('#cr-idle-launch-card')?.dataset.viewCard === 'running' && !q('#cr-hero-card') && !q('#cr-next-setup-drawer') && !q('#cr-setup-fields') && !q('#cr-agents-section'), 'Unknown-sync uses clean running view without greyed-out walls');
        check(Boolean(act('check-run-status')) && !act('run-review') && Boolean(q('#cr-running-context-strip')), 'Unknown-sync shows context strip + Check Status CTA and blocks launching another review');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Live findings i18n parity & reduced-motion CSS contract across all 11 locales', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'panel', 'index.html'), 'utf8')
  for (const key of ['liveFindingsTitle', 'liveFindingsHint', 'liveFindingsHintLead']) {
    const matches = html.match(new RegExp(`\\b${key}:`, 'g')) || []
    assert.equal(matches.length, 11, `${key} must be defined across all 11 locales`)
  }
  const reducedIdx = html.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(reducedIdx > 0, 'prefers-reduced-motion block must exist')
  const reducedBlock = html.slice(reducedIdx, reducedIdx + 2200)
  assert.ok(reducedBlock.includes('.live-finding-dot'), 'reduced-motion must disable .live-finding-dot animation')
  assert.ok(reducedBlock.includes('.run-finding-row.is-live-preview.is-new'), 'reduced-motion must disable .is-new animation')
  assert.ok(reducedBlock.includes('.run-finding-row.is-live-preview.is-updated'), 'reduced-motion must disable .is-updated animation')
})

test('real Chromium verifies live progressive findings preview, one-shot drift/poll-immune animation, triage write-lock, simplified running card layout, Round 2+/retry/architecture filtering, reduced-motion, and 330px x 11 locales x 100%/125% zoom', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick();
        let rev = fixture.revision + 1;
        fixture.workspaceProfile = { workspaceKey: 'ws-live', repoId: 'repo-live', displayName: 'live-demo', source: 'workspace', hasOverride: true, focus: '' };
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const nowMs = Date.now();
        const baseRun = {
          runId: '20261224T010000Z-live',
          revision: 1,
          clientRequestId: 'req-live-findings-1',
          round: 1,
          maxRounds: 3,
          startedAt: nowMs - 12000,
          activeRoundStartedAt: nowMs - 12000,
          project: 'live-demo',
          workspacePath: '/tmp/live-demo',
          workspaceId: 'ws-live',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr/20261224T010000Z-live',
          focus: '',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs - 12000, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/codex-review.md' },
            { agent: 'claude', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs - 12000, requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr/claude-review.md' }
          ]
        };

        // 1. 0 findings while running -> NO .run-findings-box bloat
        window.nextLatestRun = copy(baseRun);
        window.nextRunStatus = copy(baseRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-live', displayName: 'live-demo', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(Boolean(q('[data-view-card="running"]')), 'Running hero card renders');
        check(!q('.run-findings-box'), 'No findings box rendered when 0 findings exist');

        // 2. Slot 1 (claude) completes with 4 findings -> shows top 3 + "+1" toggle, source chip, clickable file:line, NO triage buttons, and .is-new ONCE!
        const runStep1 = copy(baseRun);
        runStep1.revision = 2;
        runStep1.launched[1].stage = 'reportReady';
        runStep1.launched[1].liveState = 'done';
        runStep1.launched[1].findings = { parsed: true, verdict: 'blocked', high: 1, medium: 2, low: 1, info: 0, blocking: 3, total: 4 };
        runStep1.dedupedFindings = [
          { id: 'claude-h1', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Auth bypass on missing session cookie', sources: ['claude'], status: 'open' },
          { id: 'claude-m1', severity: 'medium', file: 'src/db.ts', line: 18, title: 'Unbounded SQL query page size', sources: ['claude'], status: 'open' },
          { id: 'claude-m2', severity: 'medium', file: 'src/api.ts', line: 90, title: 'Missing retry jitter on upstream timeout', sources: ['claude'], status: 'open' },
          { id: 'claude-l1', severity: 'low', file: 'src/log.ts', line: 11, title: 'Verbose debug log left in handler', sources: ['claude'], status: 'open' }
        ];
        events['cr.runChanged'](copy(runStep1));
        await tick();

        check(Boolean(q('.run-findings-box[data-live-findings="true"]')), 'Live findings box renders once Slot 1 completes');
        check(Boolean(q('.live-finding-dot')), 'Live findings pulsing dot renders');
        check(q('.run-findings-label.is-live').textContent.includes('4'), 'Live findings count shows 4');
        check(all('.run-finding-row.is-live-preview').length === 3, 'Live findings defaults to top 3 rows, got ' + all('.run-finding-row.is-live-preview').length);
        check(all('.run-finding-row.is-live-preview.is-new').length === 3, 'All 3 newly arrived visible findings get .is-new on first appearance');
        check(q('[data-action="toggle-findings-list"]').textContent.trim() === '+1', 'Expand toggle shows +1');
        check(all('.run-finding-sources-line').length >= 3 && q('.run-finding-sources-line').textContent.includes('Claude'), 'Single-slot live finding displays reporting slot source line');
        check(all('[data-action="triage-finding"]').length === 0, 'Triage mutation buttons must be hidden during active running state');

        // Clicking file:line during running invokes cr.openFindingFile cleanly
        q('[data-action="open-finding-file"][data-file="src/auth.ts"]').click();
        await tick();
        const openCall = calls.filter(c => c.method === 'cr.openFindingFile').at(-1);
        check(Boolean(openCall) && openCall.input.file === 'src/auth.ts' && openCall.input.line === 42, 'file:line click opens editor safely during running');
        pending['cr.openFindingFile'].ok({ opened: true, path: 'src/auth.ts' });
        await tick();

        // 3. Subsequent poll / unrelated slot liveState change / clicking +1 expand MUST NOT replay .is-new!
        const runPollNoFindingChange = copy(runStep1);
        runPollNoFindingChange.revision = 3;
        runPollNoFindingChange.launched[0].liveState = 'waiting';
        events['cr.runChanged'](copy(runPollNoFindingChange));
        await tick();
        check(all('.run-finding-row.is-new').length === 0, 'Unrelated slot change poll must NOT replay .is-new');
        check(all('.run-finding-row.is-updated').length === 0, 'Unrelated poll must NOT trigger .is-updated');

        q('[data-action="toggle-findings-list"]').click();
        await tick();
        check(all('.run-finding-row.is-live-preview').length === 4, 'Clicking +1 expands all 4 live findings');
        check(all('.run-finding-row.is-new').length === 0, 'Expanding +N must NOT replay .is-new');
        // Collapse back to 3 for next steps
        q('[data-action="toggle-findings-list"]').click();
        await tick();

        // 4. Slot 0 (codex) finishes, merging into claude-h1 with DRIFTED id + reworded title (1->2 sources -> .is-updated ONCE, NOT .is-new!) + 1 genuinely new High finding (-> .is-new ONCE & ranked first within High!)
        const runStep2 = copy(runPollNoFindingChange);
        runStep2.revision = 4;
        runStep2.launched[0].stage = 'reportReady';
        runStep2.launched[0].liveState = 'done';
        runStep2.launched[0].findings = { parsed: true, verdict: 'blocked', high: 2, medium: 0, low: 0, info: 0, blocking: 2, total: 2 };
        runStep2.leadReviewer = 'codex';
        runStep2.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirming', reportPath: '/tmp/cr/lead-confirmation.md', startedAt: nowMs - 1000 };
        runStep2.gate = { verdict: 'IN_PROGRESS', reason: 'leadConfirming', high: 2, medium: 2, low: 1, info: 0, blocking: 4, advisory: 1, total: 5, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true };
        runStep2.dedupedFindings = [
          { id: 'codex-drifted-h1', severity: 'high', file: 'src/auth.ts', line: 41, title: 'Missing session verification allows auth bypass', sources: ['codex', 'claude'], status: 'open' },
          { id: 'codex-new-h2', severity: 'high', file: 'src/cache.ts', line: 77, title: 'Cache poisoning via untrusted host header', sources: ['codex'], status: 'open' },
          { id: 'claude-m1', severity: 'medium', file: 'src/db.ts', line: 18, title: 'Unbounded SQL query page size', sources: ['claude'], status: 'open' },
          { id: 'claude-m2', severity: 'medium', file: 'src/api.ts', line: 90, title: 'Missing retry jitter on upstream timeout', sources: ['claude'], status: 'open' },
          { id: 'claude-l1', severity: 'low', file: 'src/log.ts', line: 11, title: 'Verbose debug log left in handler', sources: ['claude'], status: 'open' }
        ];
        events['cr.runChanged'](copy(runStep2));
        await tick();

        const rowsAfterStep2 = all('.run-finding-row.is-live-preview');
        check(rowsAfterStep2.length === 3, 'Still capped at 3 rows when collapsed');
        check(rowsAfterStep2[0].getAttribute('data-finding-id') === 'codex-new-h2', 'Newest High finding appears first within High severity, got ' + rowsAfterStep2[0].getAttribute('data-finding-id'));
        check(rowsAfterStep2[0].classList.contains('is-new'), 'Brand-new finding codex-new-h2 gets .is-new');
        check(rowsAfterStep2[1].getAttribute('data-finding-id') === 'codex-drifted-h1', 'Drifted merged finding stays second');
        check(!rowsAfterStep2[1].classList.contains('is-new') && rowsAfterStep2[1].classList.contains('is-updated'), 'Drifted finding gaining 2nd agent gets .is-updated ONCE, NOT .is-new');
        check(Boolean(rowsAfterStep2[1].querySelector('.run-finding-sources-line[data-consensus="true"]')) && rowsAfterStep2[1].querySelector('.run-finding-sources-line').textContent.includes('Codex') && rowsAfterStep2[1].querySelector('.run-finding-sources-line').textContent.includes('Claude'), '2-agent finding renders unified single-line consensus sources');
        check(q('.run-findings-live-hint').textContent.includes('Lead'), 'Lead-pending stage hint renders when Lead confirmation is pending');

        // 5. Transition from dedupedFindings -> findingsLedger during lead-confirming / cross-reviewing (even with SAME revision on external-style update!) -> NO replay on existing items, new cross-review/Lead item gets .is-new ONCE, triage buttons stay hidden!
        const runStep3Ledger = copy(runStep2);
        // Keep SAME revision (4) to prove runLiveSignature detects findingsLedger changes!
        runStep3Ledger.reviewMode = 'architecture';
        runStep3Ledger.architectureCrossReview = { phase: 'crossReviewing', round: 1, maxRounds: 1, intraRound: true };
        runStep3Ledger.findingsLedger = {
          schemaVersion: 1,
          runId: runStep3Ledger.runId,
          round: 1,
          updatedAt: new Date(nowMs).toISOString(),
          leadReviewer: 'codex',
          leadConfirmationStatus: 'pending',
          entries: [
            { issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 41, title: 'Missing session verification allows auth bypass', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex', 'claude'], observations: [{ slotId: 'claude', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Auth bypass on missing session cookie', round: 1 }], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] },
            { issueId: 'RD-002', severity: 'high', file: 'src/cache.ts', line: 77, title: 'Cache poisoning via untrusted host header', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [{ slotId: 'codex', severity: 'high', file: 'src/cache.ts', line: 77, title: 'Cache poisoning via untrusted host header', round: 1 }], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] },
            { issueId: 'RD-003', severity: 'high', file: 'src/queue.ts', line: 15, title: 'Cross-review discovered dead-letter starvation', firstSeenRound: 1, lastSeenRound: 1, sources: ['claude'], observations: [{ slotId: 'claude', severity: 'high', file: 'src/queue.ts', line: 15, title: 'Cross-review discovered dead-letter starvation', round: 1 }], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] },
            { issueId: 'RD-004', severity: 'medium', file: 'src/db.ts', line: 18, title: 'Unbounded SQL query page size', firstSeenRound: 1, lastSeenRound: 1, sources: ['claude'], observations: [], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] }
          ]
        };
        events['cr.runChanged'](copy(runStep3Ledger));
        await tick();

        check(Boolean(q('.run-findings-box[data-ledger-findings="true"][data-live-findings="true"]')), 'Same-revision findingsLedger update detected by runLiveSignature and rendered');
        check(all('[data-action="triage-finding"]').length === 0, 'Ledger triage buttons MUST stay hidden while running');
        check(q('[data-issue-id="RD-003"]').classList.contains('is-new'), 'Cross-review newly added RD-003 gets .is-new');
        check(!q('[data-issue-id="RD-001"]').classList.contains('is-new') && !q('[data-issue-id="RD-001"]').classList.contains('is-updated'), 'Already-seen RD-001 does NOT replay motion on deduped->ledger switch');
        check(!q('[data-issue-id="RD-002"]').classList.contains('is-new'), 'Already-seen RD-002 does NOT replay motion on deduped->ledger switch');

        // 5b. Lead confirmation adds a new finding RD-006 and merges RD-004 into RD-001 while fixing is active -> RD-006 animates ONCE, RD-004 sinks cleanly
        const runStep3Lead = copy(runStep3Ledger);
        runStep3Lead.revision = 5;
        runStep3Lead.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirmed', reportPath: '/tmp/cr/lead-confirmation.md', startedAt: nowMs - 1000, completedAt: nowMs - 200 };
        runStep3Lead.fixHandoff = { mode: 'multiAgentCrossReview', fixer: 'codex', fixerRole: 'origin', reReviewers: ['codex', 'claude'], phase: 'fixing', startedAt: nowMs - 100, reportPath: '/tmp/cr/fix-summary-codex.md' };
        runStep3Lead.gate = { verdict: 'IN_PROGRESS', reason: 'fixing', high: 4, medium: 0, low: 0, info: 0, blocking: 4, advisory: 0, total: 4, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true };
        runStep3Lead.findingsLedger.leadConfirmationStatus = 'confirmed';
        runStep3Lead.findingsLedger.entries[0].leadDecision = 'confirmed';
        runStep3Lead.findingsLedger.entries[0].leadRank = 2;
        runStep3Lead.findingsLedger.entries[3].leadDecision = 'merged';
        runStep3Lead.findingsLedger.entries[3].mergedInto = 'RD-001';
        runStep3Lead.findingsLedger.entries.push({
          issueId: 'RD-006', severity: 'high', file: 'src/guard.ts', line: 9, title: 'Lead synthesized missing rate-limit guard',
          firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'],
          observations: [{ slotId: 'codex', severity: 'high', file: 'src/guard.ts', line: 9, title: 'Lead synthesized missing rate-limit guard', round: 1 }],
          validity: 'confirmed', disposition: 'none', verification: 'unverified', leadDecision: 'confirmed', leadRank: 1, history: []
        });
        events['cr.runChanged'](copy(runStep3Lead));
        await tick();
        const leadRows = all('.run-finding-row.is-live-preview');
        check(leadRows[0].getAttribute('data-issue-id') === 'RD-006' && leadRows[0].classList.contains('is-new'), 'Lead-added #1 RD-006 ranks first and plays .is-new ONCE');
        check(!q('[data-issue-id="RD-001"]').classList.contains('is-new'), 'Existing RD-001 does NOT replay .is-new after Lead ranking');
        check(!q('[data-issue-id="RD-004"]'), 'Lead-merged RD-004 sinks below top 3 when collapsed');

        // 5c. Simplified running main panel: NO Open session button and NO Session Peek drawer; compact Stop sits cleanly in sticky activity bar
        check(!q('[data-action="focus-run-session"]'), 'Running hero card with live findings must NOT show Open session button');
        check(!q('[data-session-peek-drawer]') && !q('#cr-session-peek-slot'), 'Running hero card with live findings must NOT render Session Peek drawer');
        const liveStopBtn = q('[data-action="stop-review"]');
        const liveStopBar = liveStopBtn && liveStopBtn.closest('.rd-footer-bar.is-running');
        check(Boolean(liveStopBtn && liveStopBar) && liveStopBtn.getBoundingClientRect().width < 140, 'Compact Stop button renders cleanly inside sticky running activity bar');

        // 6. 330px x 11 locales x 100%/125% zoom zero overflow & zero inner clipping with compact macOS Stop + Live Findings Preview!
        for (const zoomPct of ['100%', '125%']) {
          document.documentElement.style.fontSize = zoomPct;
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            check(document.documentElement.scrollWidth <= 330, 'Live findings running card overflow at 330px ' + loc + ' @ ' + zoomPct + ': ' + document.documentElement.scrollWidth);
            check(!q('[data-action="focus-run-session"]') && !q('[data-session-peek-drawer]'), 'No Open session or Session Peek in ' + loc + ' @ ' + zoomPct);
            const stopEl = q('[data-action="stop-review"]');
            check(stopEl.getBoundingClientRect().right <= 330.5 && stopEl.getBoundingClientRect().width < 160, 'Stop button stays compact and inside 330px in ' + loc + ' @ ' + zoomPct);
            check(stopEl.scrollWidth <= stopEl.clientWidth + 1, 'Stop button must not clip inner text in ' + loc + ' @ ' + zoomPct);
            const box = q('.run-findings-box[data-live-findings="true"]');
            check(Boolean(box), 'Live findings box visible in ' + loc + ' @ ' + zoomPct);
            const boxRect = box.getBoundingClientRect();
            const headRect = box.querySelector('.run-findings-head').getBoundingClientRect();
            check(headRect.right <= boxRect.right + 1, 'Live findings header must not clip right in ' + loc + ' @ ' + zoomPct);
            const toggleBtn = box.querySelector('[data-action="toggle-findings-list"]');
            if (toggleBtn) {
              check(toggleBtn.getBoundingClientRect().right <= boxRect.right + 1, 'Live findings +N toggle must not clip in ' + loc + ' @ ' + zoomPct);
            }
          }
        }
        document.documentElement.style.fontSize = '';
        fixture.uiLocale = 'en';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(all('.run-finding-row.is-new').length === 0 && all('.run-finding-row.is-updated').length === 0, 'Locale re-renders must NOT replay .is-new or .is-updated');

        // 7. Round 2+ continuation: prior-round entries (firstSeenRound=1) MUST NOT appear or animate before R2 reports; only R2 entries animate once!
        const runR2Start = copy(runStep3Ledger);
        runR2Start.revision = 10;
        runR2Start.round = 2;
        runR2Start.maxRounds = 3;
        runR2Start.manualContinueRound = 2;
        runR2Start.reviewMode = 'code';
        delete runR2Start.architectureCrossReview;
        delete runR2Start.leadConfirmation;
        delete runR2Start.dedupedFindings;
        runR2Start.gate = { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true };
        runR2Start.launched = [
          { agent: 'codex', status: 'accepted', stage: 'queued', startedAt: nowMs, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/round-2/codex-review.md' },
          { agent: 'claude', status: 'accepted', stage: 'queued', startedAt: nowMs, requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr/round-2/claude-review.md' }
        ];
        events['cr.runChanged'](copy(runR2Start));
        await tick();
        check(!q('.run-findings-box'), 'Round 2 start must NOT show stale Round 1 ledger entries as live discoveries');

        const runR2Found = copy(runR2Start);
        runR2Found.revision = 11;
        runR2Found.launched[0].stage = 'reportReady';
        runR2Found.launched[0].liveState = 'done';
        runR2Found.launched[0].findings = { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 };
        runR2Found.findingsLedger.round = 2;
        runR2Found.findingsLedger.entries.push({
          issueId: 'RD-005', severity: 'high', file: 'src/retry.ts', line: 22, title: 'Round 2 regression in backoff loop',
          firstSeenRound: 2, lastSeenRound: 2, sources: ['codex'],
          observations: [{ slotId: 'codex', severity: 'high', file: 'src/retry.ts', line: 22, title: 'Round 2 regression in backoff loop', round: 2 }],
          validity: 'pending', disposition: 'none', verification: 'unverified', history: []
        });
        events['cr.runChanged'](copy(runR2Found));
        await tick();
        check(all('.run-finding-row.is-live-preview').length === 1 && Boolean(q('[data-issue-id="RD-005"].is-new')), 'Round 2 live preview renders & animates ONLY Round 2 regression RD-005');

        // 8. Partial retry (carriedForward slot): carried-forward finding seeded silently without .is-new; rerun slot finding gets .is-new!
        const retryRun = copy(baseRun);
        retryRun.runId = '20261224T011500Z-retry';
        retryRun.revision = 1;
        retryRun.clientRequestId = 'req-live-retry-1';
        retryRun.retryOfRunId = baseRun.runId;
        retryRun.launched = [
          { agent: 'codex', status: 'accepted', stage: 'reportReady', carriedForward: true, startedAt: nowMs - 5000, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/r/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
          { agent: 'claude', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs - 1000, requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr/r/claude-review.md' }
        ];
        retryRun.dedupedFindings = [
          { id: 'carried-f1', severity: 'high', file: 'src/old.ts', line: 5, title: 'Carried forward finding from codex', sources: ['codex'], status: 'open' }
        ];
        window.nextLatestRun = copy(retryRun);
        window.nextRunStatus = copy(retryRun);
        q('[data-action="poll-run"]').click();
        await tick(); await tick();
        check(all('.run-finding-row.is-live-preview').length === 1 && Boolean(q('[data-finding-id="carried-f1"]')) && !q('[data-finding-id="carried-f1"]').classList.contains('is-new'), 'Carried-forward finding MUST NOT play .is-new on retry start');

        const retryStep2 = copy(retryRun);
        retryStep2.revision = 2;
        retryStep2.launched[1].stage = 'reportReady';
        retryStep2.launched[1].liveState = 'done';
        retryStep2.leadReviewer = 'codex';
        retryStep2.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirming', reportPath: '/tmp/cr/r/lead.md' };
        retryStep2.dedupedFindings.push({ id: 'rerun-f2', severity: 'high', file: 'src/new.ts', line: 12, title: 'Fresh finding from rerun claude slot', sources: ['claude'], status: 'open' });
        events['cr.runChanged'](copy(retryStep2));
        await tick();
        check(Boolean(q('[data-finding-id="rerun-f2"].is-new')) && Boolean(q('[data-finding-id="carried-f1"]')) && !q('[data-finding-id="carried-f1"]').classList.contains('is-new'), 'Only rerun slot finding plays .is-new on partial retry');

        // 9. Verify CSS stylesheet contains prefers-reduced-motion: reduce rule disabling live finding animations
        let reducedNewDisabled = false;
        let reducedUpdatedDisabled = false;
        let reducedDotDisabled = false;
        for (const sheet of Array.from(document.styleSheets)) {
          for (const rule of Array.from(sheet.cssRules || [])) {
            if (rule.type === CSSRule.MEDIA_RULE && String(rule.conditionText || '').includes('prefers-reduced-motion')) {
              for (const child of Array.from(rule.cssRules || [])) {
                const sel = String(child.selectorText || '');
                const animNone = child.style && (child.style.animationName === 'none' || child.style.animation === 'none');
                if (animNone && sel.includes('.run-finding-row.is-live-preview.is-new')) reducedNewDisabled = true;
                if (animNone && sel.includes('.run-finding-row.is-live-preview.is-updated')) reducedUpdatedDisabled = true;
                if (animNone && sel.includes('.live-finding-dot')) reducedDotDisabled = true;
              }
            }
          }
        }
        check(reducedNewDisabled && reducedUpdatedDisabled && reducedDotDisabled, 'Stylesheet must contain prefers-reduced-motion: reduce disabling .is-new, .is-updated, and .live-finding-dot');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Multi-round pager i18n parity across all 11 locales & reduced-motion CSS contract', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'panel', 'index.html'), 'utf8')
  for (const key of [
    'roundPagerPrev', 'roundPagerNext', 'roundPagerLabel',
    'roundHistBadge', 'roundBackLatestTip',
    'roundHistLoading', 'roundHistLoadFailed', 'roundHistRetry',
    'histFixTimingPost', 'histFixTimingPre', 'histFixRoleOrigin', 'histFixRoleReviewer',
    'histFixFiles', 'histFixTestsPass', 'histFixTestsFail',
    'histViewFixSummary', 'histViewPatch', 'histViewSummary', 'histViewNotes',
    'histOwnerNoteTitle', 'readerPatchPrefix', 'readerNotesTab',
    'histFindingsMeta', 'histFindingsTruncated'
  ]) {
    const matches = html.match(new RegExp(`\\b${key}:`, 'g')) || []
    assert.equal(matches.length, 11, `${key} must be defined across all 11 locales`)
  }
  const reducedIdx = html.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(reducedIdx > 0, 'prefers-reduced-motion block must exist')
  const reducedBlock = html.slice(reducedIdx, reducedIdx + 2200)
  assert.ok(reducedBlock.includes('.round-live-dot'), 'reduced-motion must disable .round-live-dot animation')
})

test('real Chromium verifies multi-round left/right pager, lazy snapshot cache, historical findings & fix process, strict read-only isolation, patch viewer, zero polling hijack, keyboard arrows, and 330px x 11 locales x 100%/125% zoom', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) throw Error(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];
      async function scenario() {
        await tick(); await tick();
        let rev = fixture.revision;
        const nowMs = Date.now();
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.leadReviewer = 'antigravity';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.workspaceProfile = { workspaceKey: 'ws-pager-1', repoId: 'repo-p', displayName: 'pager-demo', source: 'workspace', hasOverride: true, focus: '' };

        // 1. Single-round run MUST show static round pill without ◀/▶ pager
        const singleRun = {
          runId: '20261224T010000Z-single',
          revision: 1,
          clientRequestId: 'req-single-1',
          round: 1,
          maxRounds: 3,
          startedAt: nowMs - 20000,
          completedAt: nowMs - 5000,
          project: 'pager-demo',
          workspacePath: '/tmp/pager-demo',
          dispatchSettled: true,
          ownerPid: 1,
          workspaceId: 'ws-pager-1',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/cr/single',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          reportsComplete: true,
          gate: { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/single/codex-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: { model: 'gemini-3-pro' }, effective: { model: 'gemini-3-pro' }, reportPath: '/tmp/cr/single/antigravity-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 } }
          ]
        };
        window.nextLatestRun = copy(singleRun);
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-pager-1', displayName: 'pager-demo', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(!q('[data-round-pager="true"]') && Boolean(q('.run-round-pill')), 'Single-round run renders clean static round pill without pager');

        // 2. Multi-round settled continuable run (Round 3 of 3) with availableRounds [R1, R2, R3]
        const multiRun = {
          ...copy(singleRun),
          runId: '20261224T020000Z-r2',
          revision: 10,
          clientRequestId: 'req-multi-3',
          round: 3,
          maxRounds: 3,
          previousRunId: '20261224T010000Z-r1',
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 0, remainingMedium: 1, nextRound: 4, nextMaxRounds: 4, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 4, nextMaxRounds: 4, reason: 'ok' },
          availableRounds: [
            { round: 1, runId: '20261224T010000Z-r1', storageKind: 'sibling', verdict: 'BLOCKED', high: 1, medium: 1, low: 0, hasFix: true },
            { round: 2, runId: '20261224T020000Z-r2', storageKind: 'inplace-root', verdict: 'BLOCKED', high: 0, medium: 1, low: 0, hasFix: false, hasOwnerNotes: true },
            { round: 3, runId: '20261224T020000Z-r2', storageKind: 'inplace-subdir', verdict: 'BLOCKED', high: 0, medium: 1, low: 0, hasFix: true }
          ],
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 0, medium: 1, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 4, canAutoPass: false },
          findingsLedger: {
            schemaVersion: 1,
            runId: '20261224T020000Z-r2',
            round: 3,
            updatedAt: new Date(nowMs).toISOString(),
            entries: [
              { issueId: 'RD-002', severity: 'medium', file: 'src/auth.ts', line: 24, title: 'R3 remaining medium bug', firstSeenRound: 1, lastSeenRound: 3, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'none', verification: 'failed', history: [] }
            ]
          }
        };
        window.nextLatestRun = copy(multiRun);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick(); await tick(); await tick();
        check(Boolean(q('[data-round-pager="true"]')), 'Multi-round continuable view renders compact round pager');
        check(!q('[data-action="round-prev"]').disabled && q('[data-action="round-next"]').disabled, 'On latest round: ◀ enabled, ▶ disabled');
        check(Boolean(q('[data-action="continue-fix-rereview"]')) && Boolean(q('[data-action="triage-finding"]')), 'Latest round retains write CTAs and triage buttons');

        const r2Snapshot = {
          runId: '20261224T020000Z-r2',
          rootRunId: '20261224T020000Z-r2',
          round: 2,
          maxRounds: 2,
          totalRounds: 3,
          storageKind: 'inplace-root',
          isHistorical: true,
          reviewMode: 'code',
          resolvedScopeSummary: 'uncommitted -> peer fixes',
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 0, medium: 1, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: false },
          hasReviewSummaryDoc: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-5.4' }, findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1, round: 2 }, hasReport: true },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', effective: { model: 'gemini-3-pro' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 }, hasReport: true }
          ],
          leadReviewer: 'antigravity',
          leadConfirmation: { slotId: 'antigravity', agent: 'antigravity', phase: 'confirmed', confirmedCount: 1, rejectedCount: 0, downgradedCount: 0, summary: 'RD-001 verified fixed; RD-002 remains open', hasReport: true },
          findings: [
            { issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 12, title: 'Missing auth token expiry check', sources: ['codex'], firstSeenRound: 1, lastSeenRound: 1, leadDecision: 'confirmed', leadRank: 1, validity: 'confirmed', disposition: 'fixed', verification: 'passed', roundVerification: { result: 'fixed', voters: ['codex'], note: 'Verified fixed' } },
            { issueId: 'RD-002', severity: 'medium', file: 'src/auth.ts', line: 24, title: 'Unhandled empty token payload', sources: ['codex', 'antigravity'], firstSeenRound: 1, lastSeenRound: 2, leadDecision: 'confirmed', leadRank: 2, validity: 'confirmed', disposition: 'none', verification: 'failed' }
          ],
          newInRoundCount: 0,
          verifiedInRoundCount: 2,
          fixProcess: {
            timing: 'pre-rereview',
            steps: [
              { agent: 'antigravity', role: 'origin', ownedIssueIds: ['RD-002'], phase: 'halted', reason: 'Reached maxRounds=2 cap before manual +1', hasFixSummary: false, hasPatch: false }
            ]
          },
          outgoingOwnerNote: { toRound: 3, excerpt: 'Please fix RD-002 only and keep auth.ts minimal.', hasOwnerNotes: true }
        };

        const r1Snapshot = {
          runId: '20261224T010000Z-r1',
          rootRunId: '20261224T020000Z-r2',
          round: 1,
          maxRounds: 2,
          totalRounds: 3,
          storageKind: 'sibling',
          isHistorical: true,
          reviewMode: 'code',
          resolvedScopeSummary: 'full-repo (main@abc1234)',
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: false },
          hasReviewSummaryDoc: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-5.4' }, findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2, round: 1 }, hasReport: true },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', effective: { model: 'gemini-3-pro' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 }, hasReport: true }
          ],
          leadReviewer: 'antigravity',
          leadConfirmation: { slotId: 'antigravity', agent: 'antigravity', phase: 'confirmed', confirmedCount: 2, rejectedCount: 0, downgradedCount: 0, summary: 'Confirmed RD-001 and RD-002', hasReport: true },
          findings: [
            { issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 12, title: 'Missing auth token expiry check', sources: ['codex'], firstSeenRound: 1, lastSeenRound: 1, leadDecision: 'confirmed', leadRank: 1, validity: 'confirmed', disposition: 'fixed', verification: 'unverified' },
            { issueId: 'RD-002', severity: 'medium', file: 'src/auth.ts', line: 24, title: 'Unhandled empty token payload', sources: ['codex', 'antigravity'], firstSeenRound: 1, lastSeenRound: 1, leadDecision: 'confirmed', leadRank: 2, validity: 'confirmed', disposition: 'fixed', verification: 'unverified' }
          ],
          newInRoundCount: 2,
          verifiedInRoundCount: 0,
          fixProcess: {
            timing: 'post-review',
            steps: [
              {
                agent: 'antigravity',
                role: 'origin',
                ownedIssueIds: ['RD-001', 'RD-002'],
                phase: 'fixed',
                filesChanged: 2,
                testsPassed: true,
                summaryExcerpt: ['Fixed auth token expiry bug in src/auth.ts:12', 'Added regression test for empty session'],
                hasFixSummary: true,
                hasPatch: true,
                patchLines: 14,
                patchFiles: ['src/auth.ts']
              }
            ]
          }
        };

        // 3. Flip ◀ to Round 2 -> lazy fetch cr.getRoundSnapshot
        q('[data-action="round-prev"]').click();
        await tick();
        check(Boolean(q('[data-hist-loading="true"]')), 'Shows loading state while fetching historical snapshot');
        const reqR2 = [...calls].reverse().find(c => c.method === 'cr.getRoundSnapshot');
        check(reqR2 && reqR2.input.round === 2, 'Clicking ◀ on R3 fetches Round 2 snapshot');
        pending['cr.getRoundSnapshot'].ok({ ok: true, snapshot: copy(r2Snapshot) });
        await tick();
        check(Boolean(q('[data-round-history-badge="true"]')) && Boolean(q('[data-action="round-back-latest"]')), 'Historical Round 2 shows History badge & Back-to-latest button');
        check(Boolean(q('[data-hist-owner-note="true"]')), 'Historical Round 2 displays outgoing owner note card');
        check(q('[data-hist-fix-process="true"]')?.dataset.histFixTiming === 'pre-rereview', 'Fix process renders pre-rereview timing attribute');

        // Strict Read-Only Isolation on historical round!
        check(all('[data-action="triage-finding"]').length === 0, 'Historical view MUST NOT render triage write buttons');
        check(all('[data-action="revert-fix-patch"]').length === 0, 'Historical view MUST NOT render patch undo write buttons');
        check(!q('[data-action="continue-fix-rereview"]') && !q('[data-action="continue-next-round"]') && !q('#cr-continue-note-input'), 'Historical view MUST NOT render continuation CTAs or note input');

        // 4. Flip ◀ to Round 1 -> verify ◀ disabled on R1, fix process card, patch viewer & tab targetRound preservation
        q('[data-action="round-prev"]').click();
        await tick();
        const reqR1 = [...calls].reverse().find(c => c.method === 'cr.getRoundSnapshot');
        check(reqR1 && reqR1.input.round === 1, 'Clicking ◀ on R2 fetches Round 1 snapshot');
        pending['cr.getRoundSnapshot'].ok({ ok: true, snapshot: copy(r1Snapshot) });
        await tick();
        check(q('[data-action="round-prev"]').disabled && !q('[data-action="round-next"]').disabled, 'On Round 1: ◀ disabled, ▶ enabled');
        check(q('[data-hist-fix-process="true"]')?.dataset.histFixTiming === 'post-review', 'Round 1 fix process renders post-review timing');
        check(all('.hist-issue-chip').length === 2 && Boolean(q('[data-action="open-patch-doc"]')) && Boolean(q('[data-action="open-fix-report"]')), 'Round 1 renders ownedIssueIds chips, View Fix Summary, and View Patch buttons');

        // Open Round 1 patch in Report Viewer -> verify targetRound=1, kind='patch', XSS-safe diff rendering, and tab switch preserving targetRound=1
        q('[data-action="open-patch-doc"]').click();
        await tick();
        const patchReq = [...calls].reverse().find(c => c.method === 'cr.readReport');
        check(patchReq && patchReq.input.kind === 'patch' && patchReq.input.targetRound === 1, 'View Patch requests cr.readReport(kind=patch, targetRound=1)');
        pending['cr.readReport'].ok({
          ok: true,
          activeId: 'patch:origin',
          fileName: 'fix-origin.patch',
          content: 'diff --git a/src/auth.ts b/src/auth.ts\\n@@ -1 +1 @@\\n-<img src=x onerror="window.__xss=1">\\n+export const safe = true',
          docs: [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: nowMs, size: 100 },
            { id: 'patch:origin', kind: 'patch', fileName: 'fix-origin.patch', mtimeMs: nowMs, size: 100 }
          ]
        });
        await tick();
        check(!q('#report-viewer').hidden && Boolean(q('.report-patch-pre .patch-line.is-add')) && Boolean(q('.report-patch-pre .patch-line.is-del')) && !window.__xss, 'Patch viewer renders colorized XSS-safe diff lines');
        q('.report-tab-btn[data-kind="summary"]').click();
        await tick();
        const tabReq = [...calls].reverse().find(c => c.method === 'cr.readReport');
        check(tabReq && tabReq.input.kind === 'summary' && tabReq.input.targetRound === 1, 'Switching tabs inside Report Viewer preserves targetRound=1');
        pending['cr.readReport'].ok({ ok: true, activeId: 'summary', fileName: 'review-summary.md', content: '# R1 Summary', docs: [] });
        await tick();
        q('[data-action="close-report-viewer"]').click();
        await tick();

        // 5. Caching + Keyboard ArrowRight/ArrowLeft navigation -> ZERO duplicate cr.getRoundSnapshot calls!
        const snapCallsBeforeCacheCheck = calls.filter(c => c.method === 'cr.getRoundSnapshot').length;
        const nextBtn = q('[data-round-pager="true"] [data-action="round-next"]');
        nextBtn.focus();
        nextBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await tick();
        check(q('[data-round-pager="true"]')?.dataset.viewingRound === '2', 'Keyboard ArrowRight flips from R1 to cached R2 immediately');
        check(calls.filter(c => c.method === 'cr.getRoundSnapshot').length === snapCallsBeforeCacheCheck, 'Cached Round 2 triggers zero duplicate cr.getRoundSnapshot RPC calls');

        // 6. Zero Polling Hijack: while reading Round 2, latest Round 3 updates (or becomes running) -> stays on Round 2 + shows live dot!
        const updatedR3 = copy(multiRun);
        updatedR3.revision = 11;
        updatedR3.gate.verdict = 'PASS';
        updatedR3.gate.medium = 0;
        updatedR3.gate.blocking = 0;
        updatedR3.gate.total = 0;
        events['cr.runChanged'](copy(updatedR3));
        await tick();
        check(q('[data-round-pager="true"]')?.dataset.viewingRound === '2' && Boolean(q('[data-historical-round-body="2"]')), 'Incoming cr.runChanged MUST NOT snap user away from Round 2');
        check(Boolean(q('[data-round-live-dot="true"]')), 'Back-to-latest button displays pulsing live dot when latest round updates');

        // Clicking Back to Latest returns to Round 3 and clears live dot
        q('[data-action="round-back-latest"]').click();
        await tick();
        check(q('[data-round-pager="true"]')?.dataset.viewingRound === '3' && !q('[data-round-history-badge="true"]') && !q('[data-round-live-dot="true"]'), 'Back-to-latest returns to latest round and clears live dot');

        // 7. While actively RUNNING Round 2, flipping ◀ to Round 1 works cleanly and stays read-only
        const runningR2 = copy(multiRun);
        runningR2.runId = '20261224T030000Z-running-r2';
        runningR2.revision = 20;
        runningR2.round = 2;
        runningR2.maxRounds = 3;
        runningR2.canContinueFixAndReReview = false;
        runningR2.canContinueNextRound = false;
        runningR2.availableRounds = [
          { round: 1, runId: '20261224T010000Z-r1', storageKind: 'sibling', verdict: 'BLOCKED', high: 1, medium: 1, low: 0, hasFix: true },
          { round: 2, runId: '20261224T030000Z-running-r2', storageKind: 'sibling', verdict: 'IN_PROGRESS' }
        ];
        runningR2.gate = { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: false };
        runningR2.launched = [
          { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs - 5000, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/r2/codex-review.md' },
          { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs - 5000, requested: { model: 'gemini-3-pro' }, effective: { model: 'gemini-3-pro' }, reportPath: '/tmp/r2/antigravity-review.md' }
        ];
        window.nextLatestRun = copy(runningR2);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick(); await tick(); await tick();
        check(q('#app').getAttribute('data-panel-view') === 'running' && Boolean(q('[data-round-pager="true"]')), 'Running Round 2 renders pager in active zone');
        q('[data-action="round-prev"]').click();
        await tick();
        pending['cr.getRoundSnapshot'].ok({ ok: true, snapshot: copy({ ...r1Snapshot, rootRunId: runningR2.runId, totalRounds: 2 }) });
        await tick();
        check(Boolean(q('[data-viewing-historical-while-running="true"]')) && Boolean(q('[data-historical-round-body="1"]')) && Boolean(q('#cr-sticky-footer [data-action="round-back-latest"]')) && Boolean(q('#cr-sticky-footer .rd-footer-stop-compact[data-action="stop-review"]')), 'Can browse historical Round 1 while Round 2 is actively running with Back-to-latest + compact Stop in sticky footer');
        q('[data-action="round-back-latest"]').click();
        await tick();
        check(Boolean(q('[data-action="stop-review"]')) && !q('[data-viewing-historical-while-running="true"]'), 'Returning to active running Round 2 restores Stop button');

        // 8. 330px x 11 locales x 100%/125% zoom -> ZERO horizontal overflow & ZERO inner clipping on historical view (with fix process + findings + owner note)!
        window.nextLatestRun = copy(multiRun);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick(); await tick(); await tick();
        check(q('[data-round-pager="true"]')?.dataset.viewingRound === '3', 'Returned to multiRun Round 3 before 11-locale zoom sweep');
        q('[data-action="round-prev"]').click();
        await tick();
        if (pending['cr.getRoundSnapshot'] && !q('[data-historical-round-body="2"]')) {
          pending['cr.getRoundSnapshot'].ok({ ok: true, snapshot: copy(r2Snapshot) });
          await tick();
        }
        // Switch to Round 1 (has fix card + bullets + issue chips + buttons) for full stress check across 11 locales x 2 zooms
        q('[data-action="round-prev"]').click();
        await tick();
        if (pending['cr.getRoundSnapshot'] && !q('[data-historical-round-body="1"]')) {
          pending['cr.getRoundSnapshot'].ok({ ok: true, snapshot: copy(r1Snapshot) });
          await tick();
        }
        check(Boolean(q('[data-historical-round-body="1"]')), 'Loaded Round 1 historical view before 11-locale zoom sweep');
        for (const theme of ['dark', 'light']) {
          document.documentElement.classList.toggle('light', theme === 'light');
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              check(document.documentElement.scrollWidth <= 330, 'Historical pager view ' + theme + ' ' + loc + ' @ ' + zoomPct + ' horizontal overflow: ' + document.documentElement.scrollWidth);
              const pager = q('[data-round-pager="true"]');
              const backBtn = q('[data-action="round-back-latest"]');
              const fixCard = q('[data-hist-fix-process="true"]');
              check(Boolean(pager && backBtn && fixCard), 'Pager, Back-to-latest, and Fix Process card present in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              check(pager.getBoundingClientRect().right <= 330.5, 'Pager clips right edge in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              check(backBtn.getBoundingClientRect().right <= 330.5, 'Back-to-latest clips right edge in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              check(fixCard.getBoundingClientRect().right <= 330.5, 'Fix process card clips right edge in ' + theme + ' ' + loc + ' @ ' + zoomPct);
            }
          }
        }
        document.documentElement.classList.remove('light');
        document.documentElement.style.fontSize = '';
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Option 1+ Continuation Editable Config: inline 3-way fixer switch, live CTA & badges, edit roster shortcut, read-only-to-fix unlock, historical/Bot-Home guards, and 330px x 11 locales x Dark/Light x 100%/125% zoom', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(r => setTimeout(r, 35));
      const check = (cond, msg) => { if (!cond) { errors.push(msg); throw Error(msg); } };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick(); await tick();
        let rev = fixture.revision;
        fixture.uiLocale = 'zh';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.agents.codex = { model: 'gpt-5.4', effort: 'high' };
        fixture.config.agents.claude = { model: 'claude-opus-4-6', effort: 'high' };
        fixture.config.reviewMode = 'code';
        fixture.config.reviewPolicy.reviewScope = 'branch';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.workspaceProfile = { workspaceKey: 'ws-opt1', source: 'workspace', hasOverride: true, displayName: 'demo', focus: '' };

        let scopePreviewState = {
          scopeToken: 'branch:main..HEAD',
          reviewMode: 'code',
          requestedMode: 'branch',
          effectiveMode: 'branch',
          isGit: true,
          branch: 'feat/opt1',
          uncommittedCount: 1,
          summary: 'Branch changes',
          workspaceKey: 'ws-opt1',
          fixPlanPreview: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
        };
        const origRequest = window.orca.plugin.request;
        window.orca.plugin.request = function(method, input) {
          if (method === 'cr.getScopePreview') {
            calls.push({ method, input: copy(input || null) });
            return Promise.resolve(copy(scopePreviewState));
          }
          if (method === 'cr.getFixPlanPreview') {
            calls.push({ method, input: copy(input || null) });
            return Promise.resolve(copy(scopePreviewState.fixPlanPreview));
          }
          if (method === 'cr.setReviewPolicy') {
            calls.push({ method, input: copy(input || null) });
            Object.assign(fixture.config.reviewPolicy, input || {});
            fixture.revision = ++rev;
            return Promise.resolve(copy(fixture));
          }
          return origRequest.call(this, method, input);
        };

        const blockedOriginRun = {
          runId: '20261224T050000Z-opt1',
          revision: 5,
          clientRequestId: 'req-opt1-panel',
          round: 2,
          maxRounds: 2,
          project: 'demo',
          workspaceId: 'ws-opt1',
          workspacePath: '/tmp/demo',
          hostId: 'local',
          kind: 'worktree',
          branch: 'feat/opt1',
          reportDir: '/tmp/reports/demo/20261224T050000Z-opt1',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'branch',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          allowDirectFixAndReReview: true,
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          expected: ['codex', 'claude'],
          originReviewers: ['codex', 'claude'],
          leadReviewer: 'codex',
          leadConfirmation: { slotId: 'codex', agent: 'codex', phase: 'confirmed', reportPath: '/tmp/lead.md' },
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 1, remainingMedium: 0, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          availableRounds: [
            { round: 1, runId: '20261224T050000Z-opt1', storageKind: 'inplace-root', verdict: 'BLOCKED', high: 2, medium: 0, low: 0, hasFix: true },
            { round: 2, runId: '20261224T050000Z-opt1', storageKind: 'inplace-subdir', verdict: 'BLOCKED', high: 1, medium: 0, low: 0, hasFix: true }
          ],
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: { model: 'gpt-5.4', effort: 'high' }, effective: { model: 'gpt-5.4', effort: 'high' }, reportPath: '/tmp/codex.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1, round: 2 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: { model: 'claude-opus-4-6', effort: 'high' }, effective: { model: 'claude-opus-4-6', effort: 'high' }, reportPath: '/tmp/claude.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
          ]
        };

        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        window.nextLatestRun = copy(blockedOriginRun);
        window.nextRunStatus = copy(blockedOriginRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-opt1', displayName: 'demo', branch: 'feat/opt1' } });
        await tick(); await tick(); await tick();

        // 1. Inline 3-way fixer switch + live roster row render inside continuation hero card
        check(Boolean(q('[data-continue-config="true"]')), 'Inline continuation config box must render');
        check(Boolean(q('[data-continue-fix-seg="true"]')), 'Inline 3-way fixer segmented control must render');
        check(Boolean(q('[data-continue-lineup-row="true"]')), 'Live lineup row must render');
        check(!q('[data-continue-fixer-changed="true"]') && !q('[data-continue-roster-changed="true"]'), 'No edited badges before config changes');

        // 2. Clicking "评审代理" sends cr.setReviewPolicy, updates CTA to reviewer fix, and displays "已切为评审代理" badge
        scopePreviewState.fixPlanPreview = { executor: 'reviewer', reviewerFixMode: 'proposer-sequential', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true };
        q('[data-continue-fix-seg="true"] [data-action="set-fix-mode"][data-fix-mode="reviewer"]').click();
        await tick(); await tick();
        const revPolicyCall = calls.filter(c => c.method === 'cr.setReviewPolicy').pop();
        check(Boolean(revPolicyCall && revPolicyCall.input.fixWithReviewer === true && revPolicyCall.input.autoFixAndReReview === true), 'Clicking reviewer pill persists fixWithReviewer: true');
        check(Boolean(q('[data-continue-fixer-changed="true"]')), 'Switching origin -> reviewer displays switched badge');
        check((q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-fix-rereview"]')?.textContent || '').includes('评审代理修复'), 'Primary CTA reflects reviewer fix mode');

        // 3. Clicking "关闭" switches CTA live to Continue Round 3 (read-only)
        scopePreviewState.fixPlanPreview = { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: true, hasIndependentReReview: false };
        q('[data-continue-fix-seg="true"] [data-action="set-fix-mode"][data-fix-mode="off"]').click();
        await tick(); await tick();
        check(Boolean(q('#cr-launch-actions-slot .launch-primary-btn[data-action="continue-next-round"]')), 'Clicking Off switches primary CTA to Continue Round 3 read-only');
        check(!q('#cr-launch-actions-slot [data-action="continue-fix-rereview"]'), 'Off mode hides Fix & re-review CTA');

        // 4. Switching back to "当前会话" with no-origin-session shows inline warning hint
        scopePreviewState.fixPlanPreview = { executor: 'none', reason: 'no-origin-session', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false };
        q('[data-continue-fix-seg="true"] [data-action="set-fix-mode"][data-fix-mode="origin"]').click();
        await tick(); await tick();
        const hintEl = q('[data-continue-fix-hint="true"]');
        check(Boolean(hintEl && hintEl.classList.contains('is-warn') && hintEl.textContent.includes('评审代理')), 'no-origin-session shows clear amber guidance hint');

        // 5. Clicking inline roster accordion expands compact expandable agent rows right in place (zero duplicate outer drawer!); changing roster & mode/scope reflects live badges & drift note
        check(!q('#cr-next-setup-drawer'), 'Continuable state omits duplicate outer #cr-next-setup-drawer');
        check(q('[data-continue-lineup-row="true"]').getAttribute('data-continue-roster-open') === 'false', 'Inline continuation roster starts collapsed');
        q('[data-continue-lineup-row="true"] [data-action="toggle-continue-roster"]').click();
        await tick();
        check(q('[data-continue-lineup-row="true"]').getAttribute('data-continue-roster-open') === 'true' && Boolean(q('[data-continue-roster-body="true"] #cr-agents-section')), 'Clicking inline roster accordion expands compact agent rows right in place');

        fixture.config.reviewers = ['antigravity', 'claude'];
        fixture.config.leadReviewer = 'claude';
        fixture.config.reviewMode = 'architecture';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(Boolean(q('[data-continue-roster-changed="true"]')), 'Roster/Lead change displays Edited badge on continuation card');
        check(Boolean(q('[data-continue-locked-drift="true"]')), 'Mode/scope change displays drift note explaining it applies to + New review');

        // 6. Historical round view (Round 1 < 2) MUST stay strictly read-only (hides inline config & continue CTAs)
        q('[data-action="round-prev"]').click();
        await tick();
        if (pending['cr.getRoundSnapshot']) {
          pending['cr.getRoundSnapshot'].ok({
            ok: true,
            snapshot: {
              runId: blockedOriginRun.runId, rootRunId: blockedOriginRun.runId, round: 1, maxRounds: 2, totalRounds: 2,
              storageKind: 'inplace-root', isHistorical: true, reviewMode: 'code', reviewScope: 'branch',
              gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 2, medium: 0, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: true, nextRound: 2, canAutoPass: true },
              hasReviewSummaryDoc: true, launched: blockedOriginRun.launched, findings: [], newInRoundCount: 2, verifiedInRoundCount: 0
            }
          });
        }
        await tick();
        check(!q('[data-continue-config="true"]') && !q('[data-action="continue-fix-rereview"]'), 'Historical round view stays strictly read-only');
        q('[data-action="round-back-latest"]').click();
        await tick();
        check(Boolean(q('[data-continue-config="true"]')), 'Returning to latest round restores editable continuation config');

        // 7. 330px x ALL 11 locales x Dark & Light x 100% & 125% zoom -> ZERO horizontal overflow & ZERO inner clipping!
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        scopePreviewState.fixPlanPreview = { executor: 'reviewer', reviewerFixMode: 'proposer-sequential', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true };
        q('[data-action="toggle-continue-roster"]').click(); // collapse inline roster to verify hero card cleanly
        await tick();
        for (const theme of ['dark', 'light']) {
          document.documentElement.classList.toggle('light', theme === 'light');
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              check(document.documentElement.scrollWidth <= 330, 'Continue editable card overflow in ' + theme + ' ' + loc + ' @ ' + zoomPct + ': ' + document.documentElement.scrollWidth);
              const seg = q('[data-continue-fix-seg="true"]');
              const cfgBox = q('[data-continue-config="true"]');
              const primaryBtn = q('#cr-launch-actions-slot .launch-primary-btn');
              check(Boolean(seg && cfgBox && primaryBtn), 'Editable continuation controls missing in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              check(cfgBox.getBoundingClientRect().right <= 330.5, 'Config box clips right edge in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              check(seg.scrollWidth <= seg.clientWidth + 1, 'Segmented control inner overflow in ' + theme + ' ' + loc + ' @ ' + zoomPct);
              const sp = primaryBtn.querySelector('span');
              if (sp) check(sp.scrollWidth <= sp.clientWidth + 1, 'Primary CTA clips text in ' + theme + ' ' + loc + ' @ ' + zoomPct + ': ' + sp.textContent);
            }
          }
        }
        document.documentElement.classList.remove('light');
        document.documentElement.style.fontSize = '';
        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Item 115 i18n completeness guard: every static T(...) key in panel/index.html exists and is non-empty across all 11 locales', () => {
  const html = readPanelHtml()
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'expected inline <script>')
  const script = scriptMatch[1]
  const i18nMatch = script.match(/var I18N = (\{[\s\S]*?\n        \})\n\n        function T/)
  assert.ok(i18nMatch, 'expected var I18N dictionary')
  const i18n = new vm.Script('(' + i18nMatch[1] + ')').runInNewContext({}) as Record<string, Record<string, string>>
  const allLocales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  const usedKeys = new Set<string>()
  const re = /\bT\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(script)) !== null) {
    usedKeys.add(m[1])
  }
  assert.ok(usedKeys.size >= 400, `expected >= 400 static T(...) keys, got ${usedKeys.size}`)
  assert.ok(usedKeys.has('manualExtBadge'), 'expected manualExtBadge to be extracted')
  assert.ok(usedKeys.has('manualExtBadgeTip'), 'expected manualExtBadgeTip to be extracted')
  const missing: string[] = []
  for (const key of [...usedKeys].sort()) {
    for (const loc of allLocales) {
      const val = i18n[loc]?.[key]
      if (typeof val !== 'string' || !val.trim()) {
        missing.push(`${loc}.${key}`)
      }
    }
  }
  assert.deepEqual(missing, [], `Missing or empty i18n keys: ${missing.join(', ')}`)
  // Explicitly verify manualExtBadge never falls back to raw key and sticky footer pick hint points UP (above) and matches circular "+" toggle
  for (const loc of allLocales) {
    assert.notEqual(i18n[loc].manualExtBadge, 'manualExtBadge', `${loc}.manualExtBadge must be translated`)
    assert.notEqual(i18n[loc].manualExtBadgeTip, 'manualExtBadgeTip', `${loc}.manualExtBadgeTip must be translated`)
    assert.equal(
      /下方|below|abajo|ci-dessous|abaixo|ниже|aşağı|unten|아래|下の/i.test(i18n[loc].v3StepPickHint),
      false,
      `${loc}.v3StepPickHint must point upward (above), not downward: ${i18n[loc].v3StepPickHint}`
    )
    assert.ok(
      i18n[loc].v3StepPickHint.includes('+'),
      `${loc}.v3StepPickHint must reference circular "+" toggle: ${i18n[loc].v3StepPickHint}`
    )
  }
})

test('Item 116 Top-Placed Auto-Fix + Apple macOS HIG Polish: Auto-fix sits at top in Idle & Continuable states, sticky bottom footer stays pinned during .rd-scroll scrolling across Idle/Continue/Running/Historical, compact expandable agent rows persist across edits, localized manualExtBadge, and 11 locales x Dark/Light x 330px x 100%/125% zoom', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 35));
      const check = (cond, msg) => { if (!cond) { errors.push(msg); throw Error(msg); } };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick(); await tick();
        let rev = fixture.revision;
        fixture.uiLocale = 'zh';
        fixture.workspaceProfile = { workspaceKey: 'ws-scheme-a', repoId: 'repo-a', displayName: 'demo-scheme-a', source: 'workspace', hasOverride: true, focus: '' };
        fixture.catalog.agents.codex = [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }],
            isDefault: true
          }
        ];
        fixture.catalog.agents.claude = [
          { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts: ['medium', 'high', 'max'], isDefault: true }
        ];
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = 'codex';
        fixture.config.primaryAgents = ['codex', 'claude', 'devin', 'antigravity'];
        fixture.config.agentOrder = ['codex', 'claude', 'devin', 'antigravity', 'cursor', 'pi', 'mimo-code', 'opencode'];
        fixture.config.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority', followLatest: true };
        fixture.config.agents.claude = { model: 'claude-opus-5-6', effort: 'high', followLatest: true };
        fixture.config.reviewMode = 'code';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.config.reviewPolicy.autoCloseCompletedSessions = true;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 1. Idle state: Auto-fix renders at TOP above reviewers list, zero redundant top role-flow summary box, ALL agent rows compact collapsed by default
        check(!q('.role-flow') && !q('[data-flow-diagram]'), 'Redundant top role summary box must be removed');
        const idleAutoFixSlot = q('#cr-fix-plan-preview-slot');
        const idleAgentsSection = q('#cr-agents-section');
        check(
          Boolean(idleAutoFixSlot && idleAgentsSection) &&
            idleAutoFixSlot.getBoundingClientRect().top < idleAgentsSection.getBoundingClientRect().top &&
            idleAutoFixSlot.getBoundingClientRect().bottom <= idleAgentsSection.getBoundingClientRect().top + 2,
          'Idle Auto-fix control must render strictly above the Reviewers list'
        );
        const codexCard = q('[data-agent-card="codex"]');
        const claudeCard = q('[data-agent-card="claude"]');
        check(codexCard.getAttribute('data-card-expanded') === 'false' && claudeCard.getAttribute('data-card-expanded') === 'false', 'Selected agent rows start compact collapsed by default');
        const compactHeight = codexCard.getBoundingClientRect().height;
        check(compactHeight >= 32 && compactHeight <= 64, 'Compact collapsed row height stays tight: ' + compactHeight);
        check(Boolean(codexCard.querySelector('[data-lead-badge="true"]')), 'Collapsed Lead row displays ★ 终审 badge inline');
        const compactModelText = (codexCard.querySelector('.agent-compact-model')?.textContent || '').trim();
        check(compactModelText.includes('最新') && compactModelText.includes('GPT-6.3-Astra') && compactModelText.includes('High'), 'Compact row shows 1-line model/effort summary: ' + compactModelText);

        // Idle multi-locale x Dark/Light x 100%/125% zoom sweep: zero horizontal overflow & circular toggle intact
        for (const scheme of ['dark', 'light']) {
          hostEvents['theme']({ colorScheme: scheme });
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              check(document.documentElement.scrollWidth <= 330, 'Idle Apple layout overflow in ' + scheme + ' ' + loc + ' @ ' + zoomPct + ': ' + document.documentElement.scrollWidth);
              const af = q('#cr-fix-plan-preview-slot');
              const ag = q('#cr-agents-section');
              check(Boolean(af && ag) && af.getBoundingClientRect().top < ag.getBoundingClientRect().top, 'Idle Auto-fix stays above agents in ' + scheme + ' ' + loc + ' @ ' + zoomPct);
            }
          }
        }
        hostEvents['theme']({ colorScheme: 'dark' });
        document.documentElement.style.fontSize = '';
        fixture.uiLocale = 'zh';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Expand Codex row by clicking header -> edit effort -> row MUST stay expanded across render()!
        q('[data-agent-card="codex"] [data-action="toggle-card-expand"]').click();
        await tick();
        check(q('[data-agent-card="codex"]').getAttribute('data-card-expanded') === 'true', 'Clicking row header expands inline config body');
        check(Boolean(q('[data-agent-card="codex"] [data-action="select-model"]')) && Boolean(q('[data-agent-card="codex"] [data-action="toggle-lead-reviewer"]')) && Boolean(q('[data-agent-card="codex"] [data-action="add-extra-slot"]')), 'Expanded body shows model, Lead toggle, and + Add slot');
        q('[data-agent-card="codex"] [data-action="set-effort"][data-effort="xhigh"]').click();
        await tick();
        fixture.config.agents.codex.effort = 'xhigh';
        fixture.revision = ++rev;
        pending['cr.setAgentModel'].ok(copy(fixture));
        await tick();
        check(q('[data-agent-card="codex"]').getAttribute('data-card-expanded') === 'true', 'Expanded row stays open across in-place effort edit & render()');

        // Expand other agents + options drawer to create overflow in #rd-scroll, then verify sticky footer stays pinned while #rd-scroll scrolls!
        q('[data-action="toggle-other"]').click();
        q('[data-action="toggle-options-drawer"]').click();
        await tick();
        const scrollElIdle = q('#rd-scroll');
        const footerIdle = q('#cr-sticky-footer');
        check(Boolean(scrollElIdle && footerIdle), 'Flex-column #rd-scroll and #cr-sticky-footer exist');
        check(scrollElIdle.scrollHeight > scrollElIdle.clientHeight + 20, 'Idle middle pane overflows and scrolls vertically');
        const idleFooterBefore = footerIdle.getBoundingClientRect();
        const idlePrimaryBtn = footerIdle.querySelector('.launch-primary-btn');
        const idlePrimaryRect = idlePrimaryBtn.getBoundingClientRect();
        check(idleFooterBefore.height <= 68, 'Idle macOS desktop footer stays compact single-row: ' + idleFooterBefore.height);
        check(idlePrimaryRect.height >= 28 && idlePrimaryRect.height <= 34 && idlePrimaryRect.width < 200 && idlePrimaryRect.right >= window.innerWidth - 20, 'Idle primary button is compact content-sized and right-aligned: ' + JSON.stringify(idlePrimaryRect));
        check(!idlePrimaryBtn.querySelector('svg'), 'Idle macOS primary button uses pure typography without play triangle');
        check(Math.abs(idleFooterBefore.bottom - window.innerHeight) <= 2, 'Idle sticky footer pinned to viewport bottom: ' + idleFooterBefore.bottom + ' vs ' + window.innerHeight);
        scrollElIdle.scrollTop = 240;
        await tick();
        const idleFooterAfter = footerIdle.getBoundingClientRect();
        check(scrollElIdle.scrollTop > 100, 'Idle #rd-scroll actually scrolled: ' + scrollElIdle.scrollTop);
        check(Math.abs(idleFooterAfter.top - idleFooterBefore.top) <= 1 && Math.abs(idleFooterAfter.bottom - window.innerHeight) <= 2, 'Idle sticky footer does not move while .rd-scroll scrolls');

        // Collapse extras for clean multi-locale sweep later
        q('[data-action="toggle-other"]').click();
        q('[data-action="toggle-options-drawer"]').click();
        await tick();

        // 2. Continuable state: inline config directly below findings + in-place expandable roster + sticky footer pinned during scroll!
        const manyFindings = Array.from({ length: 8 }, (_, idx) => ({
          id: 'RD-00' + (idx + 1),
          severity: idx < 2 ? 'high' : 'medium',
          file: 'src/module-' + (idx + 1) + '.ts',
          line: 10 + idx * 7,
          title: 'Finding #' + (idx + 1) + ' verifying sticky footer stays visible during long findings list scroll',
          sources: ['codex', 'claude'],
          status: 'open'
        }));
        const contRun = {
          runId: '20261224T120000Z-schemea',
          revision: 10,
          clientRequestId: 'req-schemea-cont',
          round: 2,
          maxRounds: 3,
          startedAt: Date.now() - 40000,
          completedAt: Date.now() - 2000,
          project: 'demo-scheme-a',
          workspaceId: 'ws-scheme-a',
          workspacePath: '/tmp/demo-scheme-a',
          hostId: 'local',
          kind: 'worktree',
          branch: 'feat/scheme-a',
          reportDir: '/tmp/reports/demo-scheme-a/20261224T120000Z-schemea',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          allowDirectFixAndReReview: true,
          fixWithReviewer: false,
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          expected: ['codex', 'claude'],
          leadReviewer: 'codex',
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          manualContinueRound: true,
          manualExtensions: [{ round: 2, extendedAt: Date.now() - 40000 }],
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 2, remainingMedium: 6, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          canContinueNextRound: true,
          continueNextRoundEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          availableRounds: [
            { round: 1, runId: '20261224T120000Z-schemea', storageKind: 'inplace-root', verdict: 'BLOCKED', high: 3, medium: 5, low: 0, hasFix: true },
            { round: 2, runId: '20261224T120000Z-schemea', storageKind: 'inplace-subdir', verdict: 'BLOCKED', high: 2, medium: 6, low: 0, hasFix: false }
          ],
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 2, medium: 6, low: 0, info: 0, blocking: 8, advisory: 0, total: 8, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: true },
          dedupedFindings: manyFindings,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-6.3-astra', effort: 'high' }, reportPath: '/tmp/codex.md', findings: { parsed: true, verdict: 'blocked', high: 2, medium: 3, low: 0, info: 0, blocking: 5, total: 5 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', effective: { model: 'claude-opus-5-6', effort: 'high' }, reportPath: '/tmp/claude.md', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 3, low: 0, info: 0, blocking: 3, total: 3 } }
          ]
        };
        window.nextLatestRun = copy(contRun);
        window.nextRunStatus = copy(contRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-scheme-a', displayName: 'demo-scheme-a', branch: 'feat/scheme-a' } });
        await tick(); await tick(); await tick();

        // Inline continuation config sits at TOP above per-agent bars and findings list; zero duplicate outer accordion; sticky footer stays pinned during scroll
        check(!q('#cr-next-setup-drawer'), 'Continuable state must never render duplicate outer accordion');
        const agentBarsList = q('#cr-run-progress-slot .run-agent-list');
        const findingsBox = q('.run-findings-box');
        const cfgBox = q('[data-continue-config="true"]');
        check(
          Boolean(agentBarsList && findingsBox && cfgBox) &&
            cfgBox.getBoundingClientRect().top < agentBarsList.getBoundingClientRect().top &&
            cfgBox.getBoundingClientRect().bottom <= agentBarsList.getBoundingClientRect().top + 2 &&
            cfgBox.getBoundingClientRect().top < findingsBox.getBoundingClientRect().top &&
            cfgBox.getBoundingClientRect().bottom <= findingsBox.getBoundingClientRect().top + 2,
          'Inline continuation Auto-fix & Roster config must render strictly above per-agent bars and findings list'
        );
        // Expand inline roster right in place -> scroll #rd-scroll -> sticky footer stays pinned!
        q('[data-action="toggle-continue-roster"]').click();
        await tick();
        check(Boolean(q('[data-continue-roster-body="true"] [data-agent-card="codex"]')), 'Inline continuation roster expands compact agent rows in place');
        const scrollCont = q('#rd-scroll');
        const footerCont = q('#cr-sticky-footer');
        const contFooterBefore = footerCont.getBoundingClientRect();
        const contPrimaryBtn = footerCont.querySelector('.launch-primary-btn[data-action="continue-fix-rereview"]');
        const contReRevBtn = footerCont.querySelector('.launch-secondary-btn[data-action="continue-next-round"]');
        const contNewBtn = footerCont.querySelector('.launch-secondary-btn[data-action="new-review"]');
        const contPrimaryRect = contPrimaryBtn.getBoundingClientRect();
        check(contFooterBefore.height <= 104, 'Continuable macOS desktop footer stays compact (~82px, not 152px slab): ' + contFooterBefore.height);
        check(contPrimaryRect.height >= 28 && contPrimaryRect.height <= 34 && contPrimaryRect.right >= window.innerWidth - 20 && contPrimaryRect.left >= contNewBtn.getBoundingClientRect().right - 1, 'Continuable primary button is compact and right-aligned opposite quiet left secondaries');
        check(getComputedStyle(contReRevBtn).borderTopWidth === '0px' && getComputedStyle(contNewBtn).borderTopWidth === '0px', 'Continuable secondary controls are quiet borderless macOS actions');
        check(!contPrimaryBtn.querySelector('svg'), 'Continuable primary button uses pure typography without play triangle');
        check(Math.abs(contFooterBefore.bottom - window.innerHeight) <= 2, 'Continuable sticky footer pinned to bottom');
        scrollCont.scrollTop = 260;
        await tick();
        const contFooterAfter = footerCont.getBoundingClientRect();
        check(scrollCont.scrollTop > 80 && Math.abs(contFooterAfter.top - contFooterBefore.top) <= 1, 'Continuable sticky footer stays fixed while .rd-scroll scrolls');

        // Verify manualExtBadge renders localized text (NEVER raw "manualExtBadge") across ALL 11 locales!
        const extBadgeZh = q('[data-manual-ext-badge="true"]');
        check(Boolean(extBadgeZh) && extBadgeZh.textContent.trim() === '续审', 'zh manualExtBadge must say 续审, got: ' + (extBadgeZh && extBadgeZh.textContent));

        // 3. Running state: sticky footer shows live status + elapsed + full-width Stop pinned at bottom while .rd-scroll scrolls!
        const runningRun = {
          ...copy(contRun),
          revision: 11,
          round: 4,
          maxRounds: 4,
          completedAt: undefined,
          reportsComplete: false,
          canContinueFixAndReReview: false,
          canContinueNextRound: false,
          availableRounds: [
            { round: 1, runId: contRun.runId, storageKind: 'inplace-root', verdict: 'BLOCKED', high: 3, medium: 5, low: 0, hasFix: true },
            { round: 4, runId: contRun.runId, storageKind: 'inplace-subdir', verdict: 'IN_PROGRESS' }
          ],
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 2, medium: 6, low: 0, info: 0, blocking: 8, advisory: 0, total: 8, parsedCount: 1, reportsComplete: false, anyBlockedVerdict: true, needsNextRound: false, nextRound: 4, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: Date.now() - 55000, effective: { model: 'gpt-6.3-astra', effort: 'high' } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', liveState: 'done', startedAt: Date.now() - 55000, effective: { model: 'claude-opus-5-6', effort: 'high' }, findings: { parsed: true, verdict: 'blocked', high: 2, medium: 6, low: 0, info: 0, blocking: 8, total: 8 } }
          ]
        };
        events['cr.runChanged'](copy(runningRun));
        await tick();
        const scrollRun = q('#rd-scroll');
        const footerRun = q('#cr-sticky-footer');
        const runFooterBefore = footerRun.getBoundingClientRect();
        const runStopBtn = footerRun.querySelector('[data-action="stop-review"]');
        const runStopRect = runStopBtn.getBoundingClientRect();
        check(runFooterBefore.height <= 64, 'Running macOS activity footer stays compact single-row (~48px): ' + runFooterBefore.height);
        check(runStopRect.height >= 26 && runStopRect.height <= 32 && runStopRect.width < 120 && runStopRect.right >= window.innerWidth - 20, 'Running Stop button is compact content-sized and right-aligned: ' + JSON.stringify(runStopRect));
        check(Math.abs(runFooterBefore.bottom - window.innerHeight) <= 2, 'Running sticky footer pinned to bottom');
        check(Boolean(footerRun.querySelector('[data-action="stop-review"]')) && footerRun.textContent.includes('第 4 轮'), 'Running sticky footer shows unambiguous round status + Stop review: ' + footerRun.textContent);
        // Expand findings so #rd-scroll scrolls
        if (q('[data-action="toggle-findings-list"]')) { q('[data-action="toggle-findings-list"]').click(); await tick(); }
        scrollRun.scrollTop = 180;
        await tick();
        const runFooterAfter = footerRun.getBoundingClientRect();
        check(Math.abs(runFooterAfter.top - runFooterBefore.top) <= 1, 'Running sticky footer stays pinned while live findings scroll');

        // Check manualExtBadge across ALL 11 locales × Dark + Light × 100% + 125% zoom -> NEVER raw key, ZERO overflow!
        for (const scheme of ['dark', 'light']) {
          hostEvents['theme']({ colorScheme: scheme });
          for (const zoomPct of ['100%', '125%']) {
            document.documentElement.style.fontSize = zoomPct;
            for (const loc of locales) {
              fixture.uiLocale = loc;
              fixture.revision = ++rev;
              events['cr.stateChanged'](copy(fixture));
              await tick();
              const mb = q('[data-manual-ext-badge="true"]');
              check(Boolean(mb) && mb.textContent.trim().length > 0 && !mb.textContent.includes('manualExtBadge'), 'manualExtBadge localized in ' + loc + ': ' + (mb && mb.textContent));
              check(document.documentElement.scrollWidth <= 330, 'Scheme A running overflow in ' + scheme + ' ' + loc + ' @ ' + zoomPct + ': ' + document.documentElement.scrollWidth);
              const fRect = q('#cr-sticky-footer').getBoundingClientRect();
              check(fRect.right <= 330.5 && Math.abs(fRect.bottom - window.innerHeight) <= 2, 'Running sticky footer bounds clean in ' + scheme + ' ' + loc + ' @ ' + zoomPct);
            }
          }
        }
        hostEvents['theme']({ colorScheme: 'dark' });
        document.documentElement.style.fontSize = '';

        // 4. Historical Pager while running -> sticky footer shows Back to latest (Round 4) + compact Stop, pinned at bottom!
        fixture.uiLocale = 'zh';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        q('[data-action="round-prev"]').click();
        await tick();
        if (pending['cr.getRoundSnapshot']) {
          pending['cr.getRoundSnapshot'].ok({
            ok: true,
            snapshot: {
              runId: runningRun.runId, rootRunId: runningRun.runId, round: 1, maxRounds: 4, totalRounds: 4,
              storageKind: 'inplace-root', isHistorical: true, reviewMode: 'code', reviewScope: 'auto',
              gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 3, medium: 5, low: 0, info: 0, blocking: 8, advisory: 0, total: 8, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: true },
              hasReviewSummaryDoc: true, launched: contRun.launched, findings: manyFindings, newInRoundCount: 8, verifiedInRoundCount: 0
            }
          });
        }
        await tick();
        const histFooter = q('#cr-sticky-footer');
        check(Boolean(histFooter.querySelector('[data-action="round-back-latest"]')) && histFooter.textContent.includes('回到第 4 轮'), 'Historical footer shows concise localized Back to R4');
        check(Boolean(histFooter.querySelector('.rd-footer-stop-compact[data-action="stop-review"]')), 'Historical-while-running footer keeps compact Stop button 1 click away');
        const histFooterRect = histFooter.getBoundingClientRect();
        check(Math.abs(histFooterRect.bottom - window.innerHeight) <= 2, 'Historical sticky footer pinned to bottom');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario)
})

test('Codex P0/P1 & Item 117 Real-Viewport Audit: disabled styles, 0-reviewer/non-git note guard, {bytes}, signoff mutex, live Stop focus, Light focus ring, custom bright theme, reduced-transparency, and 330x660 + 264x528 (125% zoom) x 11 locales zero clipping', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 0));
      function check(ok, msg) { if (!ok) throw Error(msg) }
      async function scenario() {
        await tick();
        let rev = fixture.revision || 1;
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

        // 1. Unified Scope (6 options incl. conversation) + NO .v3-mode-seg + Idle auto-convergence indicator
        fixture.uiLocale = 'zh';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = undefined;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('.v3-mode-seg'), 'Unified stream removes Code/Architecture mode toggle');
        const scopeOpts = [...q('#cr-scope-select').options].map(o => o.value);
        check(scopeOpts.includes('conversation') && scopeOpts.length === 6, '6 unified scopes include conversation');
        check(q('#cr-sticky-footer').textContent.includes('互审'), '>=2 reviewers without Lead displays quiet peer cross-review tag in footer');

        fixture.config.leadReviewer = 'codex';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('#cr-sticky-footer').textContent.includes('★') && !q('#cr-sticky-footer').textContent.includes('互审'), '>=2 reviewers with Lead shows ★ and omits peer cross-review tag');

        // 2. Custom bright Orca theme (#D5FF87 / #111111): circular checkmark uses var(--primary-fg) (#111111), NOT hardcoded white!
        document.documentElement.style.setProperty('--orca-primary', '#D5FF87');
        document.documentElement.style.setProperty('--orca-primary-foreground', '#111111');
        await tick();
        const checkBtn = q('.default-pill.is-compact-check');
        check(Boolean(checkBtn), 'Selected circular toggle renders');
        check(getComputedStyle(checkBtn).color === 'rgb(17, 17, 17)', 'Circular checkmark uses paired --orca-primary-foreground (#111111), got: ' + getComputedStyle(checkBtn).color);
        document.documentElement.style.removeProperty('--orca-primary');
        document.documentElement.style.removeProperty('--orca-primary-foreground');

        // 3. P0-1 & P0-2: Continuable disabled styles + 0-reviewer & non-git note-input guard + >16 KiB {bytes} interpolation!
        const contRun = {
          runId: 'run-p0-audit',
          revision: 20,
          clientRequestId: 'req-p0-audit',
          round: 2,
          maxRounds: 2,
          startedAt: Date.now() - 30000,
          completedAt: Date.now() - 1000,
          project: 'demo-app',
          workspacePath: '/tmp/demo-app',
          dispatchSettled: true,
          reviewMode: 'code',
          reviewScope: 'auto',
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          canContinueFixAndReReview: true,
          canContinueNextRound: true,
          continueFixEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3, remainingHigh: 1, remainingMedium: 1 },
          continueNextRoundEligibility: { eligible: true, nextRound: 3, nextMaxRounds: 3 },
          fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 3, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-6.3-astra', effort: 'high' }, findings: { parsed: true, verdict: 'blocked', high: 1, medium: 1, low: 0, info: 0, blocking: 2, total: 2 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', effective: { model: 'claude-opus-5-6', effort: 'high' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };
        // Enable Auto-fix + set 0 selected reviewers -> primary disabled in Dark must strip background image/shadow (no blue gradient slab!)
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.config.reviewers = [];
        fixture.config.leadReviewer = undefined;
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        window.nextLatestRun = copy(contRun);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();
        await tick();
        const fixBtn0 = q('[data-action="continue-fix-rereview"]');
        const roBtn0 = q('[data-action="continue-next-round"]');
        check(Boolean(fixBtn0) && Boolean(roBtn0) && fixBtn0.disabled && roBtn0.disabled, '0 reviewers disables both Continue Fix and Re-review');
        const disStyle = getComputedStyle(fixBtn0);
        check(disStyle.backgroundImage === 'none' && disStyle.boxShadow === 'none', 'Dark disabled continuable button strips gradient & shadow: ' + disStyle.backgroundImage + ' / ' + disStyle.boxShadow);

        // Typing into note input with 0 reviewers MUST NOT re-enable Continue buttons!
        const noteEl = q('#cr-continue-note-input');
        noteEl.focus();
        noteEl.value = 'a';
        noteEl.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        check(q('[data-action="continue-fix-rereview"]').disabled && q('[data-action="continue-next-round"]').disabled, 'P0-2: typing note with 0 reviewers MUST keep both Continue buttons disabled');

        // Restore 2 reviewers + simulate non-git writable fixPlan -> typing note MUST keep Continue Fix disabled while Re-review stays enabled!
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.reviewPolicy.reviewScope = 'full-repo';
        fixture.revision = ++rev;
        window.nonGitFullRepo = true;
        window.nextFixPlanPreview = { executor: 'none', reason: 'non-git', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false };
        events['cr.stateChanged'](copy(fixture));
        window.nextLatestRun = copy(contRun);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();
        await tick();
        const noteElNonGit = q('#cr-continue-note-input');
        noteElNonGit.value = 'non-git note';
        noteElNonGit.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        check(q('[data-action="continue-fix-rereview"]').disabled && !q('[data-action="continue-next-round"]').disabled, 'P0-2: typing note in non-git writable mode MUST keep Continue Fix disabled');
        window.nonGitFullRepo = false;
        window.nextFixPlanPreview = null;
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        window.nextLatestRun = copy(contRun);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();
        await tick();

        // Simulate >16 KiB UTF-8 note -> interpolates real byte count (no literal {bytes}) + sets aria-invalid & aria-describedby
        const bigNote = '中'.repeat(6000); // 18000 UTF-8 bytes > 16384
        const noteEl2 = q('#cr-continue-note-input');
        noteEl2.value = bigNote;
        noteEl2.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        const errEl = q('#cr-continue-note-error');
        check(!errEl.hidden && errEl.textContent.includes('18000') && !errEl.textContent.includes('{bytes}'), 'P0-2: >16 KiB note interpolates exact UTF-8 byte count: ' + errEl.textContent);
        check(noteEl2.getAttribute('aria-invalid') === 'true' && noteEl2.getAttribute('aria-describedby') === 'cr-continue-note-error', 'P0-2: invalid note sets aria-invalid and aria-describedby');
        noteEl2.value = 'short note';
        noteEl2.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        check(errEl.hidden && !noteEl2.hasAttribute('aria-invalid'), 'Valid short note clears error and aria-invalid');

        // P0-5 Light mode focus ring on #cr-continue-note-input preserves visible box-shadow ring!
        hostEvents['theme']({ colorScheme: 'light' });
        await tick();
        noteEl2.focus();
        await tick();
        const lightFocusShadow = getComputedStyle(noteEl2).boxShadow;
        check(lightFocusShadow && lightFocusShadow !== 'none' && !lightFocusShadow.includes('inset'), 'P0-5: Light mode note input focus keeps outer --ring focus shadow, got: ' + lightFocusShadow);
        hostEvents['theme']({ colorScheme: 'dark' });
        await tick();

        // 4. P0-3: Sign-off in-place mutually exclusive mode swap + shared busy mutex!
        const signOffRun = {
          ...copy(contRun),
          runId: 'run-p0-signoff',
          revision: 21,
          canContinueFixAndReReview: false,
          canContinueNextRound: true,
          gate: { verdict: 'NEEDS_SIGN_OFF', reason: 'manualSignOffRequired', high: 0, medium: 0, low: 1, info: 0, blocking: 0, advisory: 1, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 3, canAutoPass: false }
        };
        events['cr.runChanged'](copy(signOffRun));
        await tick();
        check(Boolean(q('[data-action="sign-off-run"]')) && Boolean(q('[data-action="toggle-signoff-continue"]')) && !q('#cr-continue-note-input'), 'Sign-off collapsed shows Approve + Read-only continue toggle');
        q('[data-action="toggle-signoff-continue"]').click();
        await tick();
        check(Boolean(q('#cr-signoff-continue-mode')) && !q('[data-action="sign-off-run"]') && all('[data-action="continue-next-round"]').length === 1, 'P0-3: Sign-off expanded swaps cleanly to single submit Continue button without duplicate Approve/Continue');
        // Type draft, cancel, re-open -> draft preserved!
        const soNote = q('#cr-continue-note-input');
        soNote.value = 'keep my draft';
        soNote.dispatchEvent(new Event('input', { bubbles: true }));
        q('[data-action="toggle-signoff-continue"]').click();
        await tick();
        check(Boolean(q('[data-action="sign-off-run"]')), 'Cancel returns to Approve mode');
        // Start Sign-off request -> while in-flight, toggle-signoff-continue MUST be disabled (shared mutex!)
        q('[data-action="sign-off-run"]').click();
        await tick();
        check(q('[data-action="toggle-signoff-continue"]').disabled && q('[data-action="sign-off-run"]').disabled, 'P0-3: in-flight Sign-off disables toggle-signoff-continue via shared mutex');
        if (pending['cr.signOffRun']) pending['cr.signOffRun'].ok(copy(signOffRun));
        await tick();
        q('[data-action="toggle-signoff-continue"]').click();
        await tick();
        check(q('#cr-continue-note-input').value === 'keep my draft', 'P0-3: Cancel preserved draft note');

        // 5. P0-5: Live cr.runChanged poll updating findings count preserves keyboard focus on Stop button!
        const liveRun = {
          ...copy(contRun),
          runId: 'run-p0-live',
          revision: 30,
          completedAt: undefined,
          reportsComplete: false,
          canContinueFixAndReReview: false,
          canContinueNextRound: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 1, medium: 7, low: 0, info: 0, blocking: 8, advisory: 0, total: 8, parsedCount: 1, reportsComplete: false, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: Date.now() - 20000, effective: { model: 'gpt-6.3-astra' } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', liveState: 'done', startedAt: Date.now() - 20000, effective: { model: 'claude-opus-5-6' }, findings: { parsed: true, verdict: 'blocked', high: 1, medium: 7, low: 0, info: 0, blocking: 8, total: 8 } }
          ]
        };
        events['cr.runChanged'](copy(liveRun));
        await tick();
        const liveCtxText = (q('#cr-running-context-strip') && q('#cr-running-context-strip').textContent || '').trim();
        check(liveCtxText.startsWith('自动') && !liveCtxText.startsWith('代码') && !liveCtxText.startsWith('架构方案'), 'Unified running context strip omits legacy mode prefix and starts with scope: ' + liveCtxText);
        const stopBtn = q('#cr-sticky-footer [data-action="stop-review"]');
        stopBtn.focus();
        check(document.activeElement === stopBtn, 'Stop button focused before live poll');
        const liveRun2 = copy(liveRun);
        liveRun2.revision = 31;
        liveRun2.gate.total = 9;
        liveRun2.gate.medium = 8;
        liveRun2.launched[1].findings.total = 9;
        events['cr.runChanged'](liveRun2);
        await tick();
        check(document.activeElement === stopBtn, 'P0-5: live cr.runChanged poll patched footer in-place without dropping focus from Stop button to BODY');
        check(q('#cr-sticky-footer .rd-footer-live-text').textContent.includes('9'), 'Live footer updated count to 9 in place');

        // 6. P0-4 Real viewport clipping check at 330x660 across ALL 11 locales on long Lead-finish Retry button
        const retryLeadRun = {
          ...copy(contRun),
          runId: 'run-p0-retry-lead',
          revision: 40,
          leadReviewer: 'codex',
          reportsComplete: true,
          canContinueFixAndReReview: false,
          canContinueNextRound: false,
          gate: { verdict: 'INCOMPLETE', reason: 'leadConfirmationUnparsed', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true }
        };
        fixture.retryPreview = {
          eligible: true,
          mode: 'zero-rerun',
          effectiveRetryScope: 'missing',
          sourceRunId: retryLeadRun.runId,
          carriedForwardSlots: ['codex', 'claude'],
          rerunSlots: [],
          zeroRerunSettle: true
        };
        events['cr.runChanged'](copy(retryLeadRun));
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No horizontal overflow at ' + window.innerWidth + 'px in ' + loc + ': ' + document.documentElement.scrollWidth);
          const pSpan = q('#cr-sticky-footer .launch-primary-btn > span');
          check(Boolean(pSpan), 'Primary span present in ' + loc);
          const pRect = pSpan.getBoundingClientRect();
          const bRect = pSpan.parentElement.getBoundingClientRect();
          check(pSpan.scrollWidth <= pSpan.clientWidth + 1 && pRect.right <= bRect.right + 1, 'P0-4: zero text clipping on Retry Finish Lead button at ' + window.innerWidth + 'px in ' + loc);
        }

        // Verify prefers-reduced-transparency rules sit AFTER .rd-footer component rules
        const allStyles = [...document.querySelectorAll('style')].map(s => s.textContent).join('\\n');
        check(allStyles.lastIndexOf('prefers-reduced-transparency') > allStyles.lastIndexOf('/* Signature Craft:'), 'P0-5: prefers-reduced-transparency placed after .rd-footer component rules');
        check(allStyles.lastIndexOf('prefers-reduced-motion') > allStyles.lastIndexOf('/* Signature Craft:'), 'P0-5: prefers-reduced-motion placed after .rd-footer component rules');

        check(errors.length === 0, errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
  runPanelInChromium(t, scenario, { width: 264, height: 528 })
})

test('Item #119 Pre-Fix Plan Confirmation UI: planConfirming badge & row, attempt 2 revising, rejected/unparsed fail-closed notices, open-fix-plan reader, and 330x660 + 264x528 x 11 locales zero overflow', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 20));
      function check(ok, msg) { if (!ok) errors.push(msg); }
      async function scenario() {
        await tick();
        let rev = fixture.revision || 1;
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

        fixture.uiLocale = 'zh';
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.leadReviewer = 'codex';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        const basePlanRun = {
          runId: 'run-119-ui',
          revision: 10,
          clientRequestId: 'req-119-ui',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 12000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          workspaceId: 'ws-119-ui',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/run-119-ui',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          resolvedScopeSummary: 'uncommitted: 1 file',
          dispatchSettled: true,
          dispatchMode: 'orchestrated',
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          fixPlan: { executor: 'origin', agent: 'claude', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          leadReviewer: 'codex',
          leadConfirmation: { slotId: 'codex', agent: 'codex', phase: 'confirmed', reportPath: '/tmp/reports/run-119-ui/lead-confirmation.md', confirmedCount: 1, rejectedCount: 0, downgradedCount: 0, completedAt: Date.now() - 4000 },
          fixPlanConfirmation: {
            phase: 'confirming',
            attempt: 1,
            maxAttempts: 2,
            confirmers: ['codex'],
            planPath: '/tmp/reports/run-119-ui/fix-plan.md',
            startedAt: Date.now() - 3000
          },
          gate: { verdict: 'IN_PROGRESS', reason: 'planConfirming', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 2, canAutoPass: true },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/reports/run-119-ui/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'claude-sonnet-4-6' }, reportPath: '/tmp/reports/run-119-ui/claude-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };

        window.nextLatestRun = copy(basePlanRun);
        window.nextRunStatus = copy(basePlanRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-119-ui', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();

        // 1. Running stage badge & plan row in zh
        const badge1 = q('.run-verdict-badge');
        check(Boolean(badge1 && badge1.textContent.includes('确认修复思路')), 'Running badge shows 确认修复思路: ' + (badge1 && badge1.textContent));
        const planRow = q('[data-fix-plan-confirmation="confirming"]');
        check(Boolean(planRow), 'Fix plan confirmation row rendered');
        check(Boolean(planRow && planRow.textContent.includes('第 1/2 次')), 'Attempt 1/2 rendered in plan row: ' + (planRow && planRow.textContent));

        // Clicking plan row opens fixPlan document in built-in reader!
        const openPlanBtn = q('[data-action="open-fix-plan"]');
        check(Boolean(openPlanBtn), 'open-fix-plan button rendered');
        if (openPlanBtn) {
          openPlanBtn.click();
          await tick();
          const readCall = calls.find(c => c.method === 'cr.readReport' && c.input && c.input.kind === 'fixPlan');
          check(Boolean(readCall), 'Clicking plan row requests cr.readReport(kind: fixPlan)');
          if (pending['cr.readReport']) {
            pending['cr.readReport'].ok({
              ok: true,
              activeId: 'fixPlan',
              fileName: 'fix-plan.md',
              content: '# Fix Plan\\n- Fix RD-001',
              docs: [{ id: 'fixPlan', kind: 'fixPlan', fileName: 'fix-plan.md', mtimeMs: Date.now(), size: 32 }]
            });
            await tick();
          }
          const closeReader = q('[data-action="close-report-viewer"]');
          if (closeReader) closeReader.click();
          await tick();
        }

        // 2. Revising attempt 2/2 badge across all 11 locales with zero overflow at 330px & 264px
        let runRev = 10;
        const revisingRun = copy(basePlanRun);
        revisingRun.revision = ++runRev;
        revisingRun.fixPlanConfirmation.phase = 'revising';
        revisingRun.fixPlanConfirmation.attempt = 2;
        events['cr.runChanged'](copy(revisingRun));
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No horizontal overflow during planConfirming at ' + window.innerWidth + 'px in ' + loc + ': ' + document.documentElement.scrollWidth);
          const b = q('.run-verdict-badge');
          check(Boolean(b && b.textContent.includes('2/2')), 'Attempt 2/2 badge shown in ' + loc + ': ' + (b && b.textContent));
        }

        // 3. Fail-closed rejected state notice
        const rejectedRun = copy(basePlanRun);
        rejectedRun.revision = ++runRev;
        rejectedRun.completedAt = Date.now();
        rejectedRun.fixPlanConfirmation.phase = 'rejected';
        rejectedRun.fixPlanConfirmation.error = 'Reviewer rejected plan after attempt 2';
        rejectedRun.gate = { ...rejectedRun.gate, verdict: 'BLOCKED', reason: 'fixPlanRejected' };
        events['cr.runChanged'](copy(rejectedRun));
        await tick();
        check(Boolean(q('[data-fix-plan-notice="rejected"]')), 'Fail-closed rejected notice rendered');
        check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No overflow on rejected plan state at ' + window.innerWidth + 'px');

        // 4. Fail-closed unparsed state notice
        const unparsedRun = copy(basePlanRun);
        unparsedRun.revision = ++runRev;
        unparsedRun.completedAt = Date.now();
        unparsedRun.fixPlanConfirmation.phase = 'unparsed';
        unparsedRun.fixPlanConfirmation.error = 'Malformed reviewdock-fix-plan-approval JSON';
        unparsedRun.gate = { ...unparsedRun.gate, verdict: 'INCOMPLETE', reason: 'fixPlanUnparsed' };
        events['cr.runChanged'](copy(unparsedRun));
        await tick();
        check(Boolean(q('[data-fix-plan-notice="unparsed"]')), 'Fail-closed unparsed notice rendered');
        check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No overflow on unparsed plan state at ' + window.innerWidth + 'px');

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
  runPanelInChromium(t, scenario, { width: 264, height: 528 })
})



test('Item #120 Active Blocker Count UI: header renders remaining open H/M (excluding verified-fixed/dismissed/rejected/merged) + verified progress + 0 open H/M on advisory-only PASS_WITH_NOTES across 11 locales with zero overflow', (t?: ChromiumTestContext) => {
  const scenario = `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(ok => setTimeout(ok, 20));
      function check(ok, msg) { if (!ok) errors.push(msg); }
      async function scenario() {
        await tick();
        let rev = fixture.revision || 1;
        const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

        fixture.uiLocale = 'zh';
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.leadReviewer = 'antigravity';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // Case 1: Settled Round 2 (continuable) with 9 R1 fixed/passed + 1 Lead-rejected + 1 merged, leaving strictly 1 High + 4 Medium open
        const r2Entries = [];
        for (let i = 1; i <= 9; i++) {
          r2Entries.push({
            issueId: 'RD-' + String(i).padStart(3, '0'),
            severity: 'medium',
            title: 'Fixed R1 blocker ' + i,
            file: 'src/app.ts',
            line: i * 10,
            firstSeenRound: 1,
            lastSeenRound: 1,
            sources: ['codex'],
            observations: [],
            validity: 'confirmed',
            disposition: 'fixed',
            verification: 'passed',
            requiresVerification: true,
            leadDecision: 'confirmed',
            history: []
          });
        }
        r2Entries.push({
          issueId: 'RD-010',
          severity: 'high',
          title: 'Open High blocker',
          file: 'src/app.ts',
          line: 100,
          firstSeenRound: 1,
          lastSeenRound: 2,
          sources: ['codex'],
          observations: [],
          validity: 'confirmed',
          disposition: 'fixed',
          verification: 'failed',
          requiresVerification: true,
          leadDecision: 'confirmed',
          history: []
        });
        for (let i = 11; i <= 14; i++) {
          r2Entries.push({
            issueId: 'RD-' + String(i).padStart(3, '0'),
            severity: 'medium',
            title: 'Open Medium blocker ' + i,
            file: 'src/app.ts',
            line: i * 10,
            firstSeenRound: 2,
            lastSeenRound: 2,
            sources: ['codex'],
            observations: [],
            validity: 'confirmed',
            disposition: 'none',
            verification: 'unverified',
            requiresVerification: i <= 13,
            leadDecision: 'confirmed',
            history: []
          });
        }
        r2Entries.push({
          issueId: 'RD-015',
          severity: 'medium',
          title: 'Lead rejected',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex'],
          observations: [],
          validity: 'rejected',
          validityActor: 'antigravity',
          disposition: 'none',
          verification: 'unverified',
          leadDecision: 'rejected',
          history: []
        });
        r2Entries.push({
          issueId: 'RD-016',
          severity: 'high',
          title: 'Merged duplicate',
          firstSeenRound: 1,
          lastSeenRound: 1,
          sources: ['codex'],
          observations: [],
          validity: 'pending',
          disposition: 'none',
          verification: 'unverified',
          leadDecision: 'merged',
          mergedInto: 'RD-010',
          history: []
        });

        const r2Run = {
          runId: 'run-120-r2',
          revision: 20,
          clientRequestId: 'req-120-r2',
          round: 2,
          maxRounds: 2,
          startedAt: Date.now() - 40000,
          completedAt: Date.now() - 2000,
          project: 'demo',
          workspacePath: '/tmp/demo',
          workspaceId: 'ws-120-ui',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/tmp/reports/run-120-r2',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          resolvedScopeSummary: 'uncommitted: 2 files',
          convergenceLocked: true,
          previousRunId: 'run-120-r1',
          dispatchSettled: true,
          dispatchMode: 'orchestrated',
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          allowDirectFixAndReReview: true,
          fixWithReviewer: false,
          fixPlan: { executor: 'origin', agent: 'antigravity', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
          leadReviewer: 'antigravity',
          leadConfirmation: { slotId: 'antigravity', agent: 'antigravity', phase: 'confirmed', reportPath: '/tmp/reports/run-120-r2/lead-confirmation.md', confirmedCount: 5, rejectedCount: 1, mergedCount: 1, completedAt: Date.now() - 3000 },
          canContinueFixAndReReview: true,
          continueFixEligibility: { eligible: true, remainingHigh: 1, remainingMedium: 4, nextRound: 3, nextMaxRounds: 3, reason: 'ok' },
          canContinueNextRound: true,
          findingsLedger: {
            schemaVersion: 1,
            runId: 'run-120-r2',
            round: 2,
            updatedAt: new Date().toISOString(),
            leadReviewer: 'antigravity',
            leadConfirmationStatus: 'confirmed',
            entries: r2Entries
          },
          gate: {
            verdict: 'BLOCKED',
            reason: 'blockingFindings',
            high: 1,
            medium: 4,
            low: 0,
            info: 0,
            blocking: 5,
            advisory: 0,
            total: 5,
            parsedCount: 2,
            unparsedCount: 0,
            verifiedBlockingCount: 9,
            trackedBlockingCount: 13,
            coverageStatus: 'notApplicable',
            reportsComplete: true,
            anyBlockedVerdict: false,
            needsNextRound: false,
            nextRound: 2,
            canAutoPass: true
          },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          reportsComplete: true,
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/reports/run-120-r2/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 4, low: 0, info: 0, blocking: 5, total: 5, round: 2 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'gemini-3-pro' }, reportPath: '/tmp/reports/run-120-r2/antigravity-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 2 } }
          ]
        };

        window.nextLatestRun = copy(r2Run);
        window.nextRunStatus = copy(r2Run);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-120-ui', displayName: 'demo', branch: 'main' } });
        await tick(); await tick(); await tick();

        const countEl = q('.rd-continue-count');
        check(Boolean(countEl), 'Continuable header count element rendered');
        const countTxt = countEl ? countEl.textContent : '';
        check(countTxt.includes('1') && countTxt.includes('4') && !countTxt.includes('13') && !countTxt.includes('14'), 'R2 header displays strictly open 1 High / 4 Medium (not cumulative 13/14): ' + countTxt);
        const regEl = q('[data-regression-notice="true"]');
        check(Boolean(regEl && regEl.textContent.includes('9') && regEl.textContent.includes('13')), 'Verified progress 9 / 13 preserved in regression notice: ' + (regEl && regEl.textContent));

        // Check zero horizontal overflow across all 11 locales on continuable R2 view
        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No overflow on R2 open count at ' + window.innerWidth + 'px in ' + loc + ': ' + document.documentElement.scrollWidth);
        }

        // Case 2: Final PASS_WITH_NOTES (advisoryOnly) with 15 High + 18 Medium ALL verified fixed/passed + 5 Low open
        let runRev = 20;
        const passEntries = [];
        let idn = 1;
        for (let i = 0; i < 15; i++) {
          passEntries.push({ issueId: 'RD-' + String(idn++).padStart(3, '0'), severity: 'high', title: 'Fixed H ' + i, firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'fixed', verification: 'passed', requiresVerification: i < 2, leadDecision: 'confirmed', history: [] });
        }
        for (let i = 0; i < 18; i++) {
          passEntries.push({ issueId: 'RD-' + String(idn++).padStart(3, '0'), severity: 'medium', title: 'Fixed M ' + i, firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'fixed', verification: 'passed', requiresVerification: i === 0, leadDecision: 'confirmed', history: [] });
        }
        for (let i = 0; i < 5; i++) {
          passEntries.push({ issueId: 'RD-' + String(idn++).padStart(3, '0'), severity: 'low', title: 'Low advisory ' + i, firstSeenRound: 1, lastSeenRound: 1, sources: ['antigravity'], observations: [], validity: 'confirmed', disposition: 'none', verification: 'unverified', leadDecision: 'downgraded', history: [] });
        }
        const passNotesRun = {
          ...copy(r2Run),
          revision: ++runRev,
          round: 5,
          maxRounds: 5,
          canContinueFixAndReReview: false,
          continueFixEligibility: { eligible: false, remainingHigh: 0, remainingMedium: 0, nextRound: 6, nextMaxRounds: 6, reason: 'no-blocking-findings' },
          findingsLedger: {
            schemaVersion: 1,
            runId: 'run-120-r2',
            round: 5,
            updatedAt: new Date().toISOString(),
            leadReviewer: 'antigravity',
            leadConfirmationStatus: 'confirmed',
            entries: passEntries
          },
          gate: {
            verdict: 'PASS_WITH_NOTES',
            reason: 'advisoryOnly',
            high: 0,
            medium: 0,
            low: 5,
            info: 0,
            blocking: 0,
            advisory: 5,
            total: 5,
            parsedCount: 2,
            unparsedCount: 0,
            verifiedBlockingCount: 3,
            trackedBlockingCount: 3,
            coverageStatus: 'notApplicable',
            reportsComplete: true,
            anyBlockedVerdict: false,
            needsNextRound: false,
            nextRound: 1,
            canAutoPass: true
          },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/reports/run-120-r2/codex-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 5 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: { model: 'gemini-3-pro' }, reportPath: '/tmp/reports/run-120-r2/antigravity-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 5 } }
          ]
        };

        fixture.uiLocale = 'zh';
        fixture.revision = ++rev;
        events['cr.stateChanged'](copy(fixture));
        events['cr.runChanged'](copy(passNotesRun));
        await tick(); await tick();

        const metricEl = q('.run-total-metric');
        check(Boolean(metricEl), 'Compact result metric rendered on PASS_WITH_NOTES');
        const metricTxt = metricEl ? metricEl.textContent : '';
        const metricTitle = metricEl ? (metricEl.getAttribute('title') || '') : '';
        check(metricTxt.includes('5') && !metricTxt.includes('33') && !metricTxt.includes('38'), 'PASS_WITH_NOTES metric reflects only 5 open advisories (not 33/38): ' + metricTxt);
        check(!metricEl.classList.contains('is-blocked'), 'PASS_WITH_NOTES metric must NOT carry is-blocked class');
        check(!metricTitle.includes('15') && !metricTitle.includes('18'), 'PASS_WITH_NOTES tooltip must report 0 High / 0 Medium (not 15/18): ' + metricTitle);
        const regPass = q('[data-regression-notice="true"]');
        check(Boolean(regPass && regPass.textContent.includes('3') && regPass.textContent.includes('3')), 'PASS_WITH_NOTES preserves 3 / 3 verified progress: ' + (regPass && regPass.textContent));

        // Also test client-side fallback when gate is omitted
        const fallbackRun = copy(passNotesRun);
        fallbackRun.revision = ++runRev;
        delete fallbackRun.gate;
        events['cr.runChanged'](copy(fallbackRun));
        await tick();
        const fbMetric = q('.run-total-metric');
        check(Boolean(fbMetric && fbMetric.textContent.includes('5') && !fbMetric.textContent.includes('38')), 'Client fallback without gate also excludes verified-fixed items: ' + (fbMetric && fbMetric.textContent));

        for (const loc of locales) {
          fixture.uiLocale = loc;
          fixture.revision = ++rev;
          events['cr.stateChanged'](copy(fixture));
          await tick();
          check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'No overflow on PASS_WITH_NOTES advisory-only at ' + window.innerWidth + 'px in ' + loc + ': ' + document.documentElement.scrollWidth);
        }

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
  runPanelInChromium(t, scenario, { width: 264, height: 528 })
})



test('Item #121: restoreWorkspace preserves .is-new, no-op polls keep animating DOM nodes intact, and macOS flat-row highlight works across Dark/Light & 11 locales', (t?: ChromiumTestContext) => {
  const scenario = `
    <script>
      const tick = () => new Promise(r => setTimeout(r, 35));
      const q = s => document.querySelector(s);
      const all = s => Array.from(document.querySelectorAll(s));
      const check = (ok, msg) => { if (!ok) errors.push(msg); };
      const locales = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de'];

      async function scenario() {
        await tick(); await tick();
        let rev = fixture.revision;
        const nowMs = Date.now();

        const restoredActiveRun = {
          runId: '20261225T100000Z-live121',
          clientRequestId: 'req-live-121-restore',
          revision: 2,
          round: 1,
          maxRounds: 2,
          startedAt: nowMs - 45000,
          project: 'live-121',
          workspacePath: '/tmp/live-121',
          workspaceId: 'ws-live-121',
          hostId: 'local',
          kind: 'git',
          branch: 'main',
          reportDir: '/tmp/cr/20261225T100000Z-live121',
          focus: '',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 1, medium: 2, low: 0, info: 0, blocking: 3, advisory: 0, total: 3, parsedCount: 1, reportsComplete: false, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', liveCheckedAt: nowMs - 2000, liveUpdatedAt: nowMs - 2000, startedAt: nowMs - 45000, requested: { model: 'gpt-5.4' }, effective: { model: 'gpt-5.4' }, reportPath: '/tmp/cr/codex-review.md' },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', liveState: 'done', startedAt: nowMs - 45000, completedAt: nowMs - 1000, requested: { model: 'claude-opus-4-6' }, effective: { model: 'claude-opus-4-6' }, reportPath: '/tmp/cr/claude-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 2, low: 0, info: 0, blocking: 3, total: 3 } }
          ],
          dedupedFindings: [
            { id: 'c-h1', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Missing nonce verification on wallet sign-in', sources: ['claude'], status: 'open' },
            { id: 'c-m1', severity: 'medium', file: 'src/sync.ts', line: 88, title: 'Unbounded retry loop on 503 response', sources: ['claude'], status: 'open' },
            { id: 'c-m2', severity: 'medium', file: 'src/cache.ts', line: 17, title: 'Stale cache key ignores workspace scope', sources: ['claude'], status: 'open' }
          ]
        };

        // 1. restoreWorkspace() on workspace switch / panel reopen MUST preserve .is-new after .finally() settles
        window.nextLatestRun = copy(restoredActiveRun);
        window.nextRunStatus = copy(restoredActiveRun);
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-live-121', displayName: 'live-121', branch: 'main' } });
        await tick(); await tick(); await tick();

        const restoredRows = all('.run-finding-row.is-live-preview.is-new');
        check(restoredRows.length === 3, 'restoreWorkspace must preserve .is-new on all 3 restored live findings, got ' + restoredRows.length);
        const firstRowBefore = restoredRows[0];
        const firstAnimName = firstRowBefore ? getComputedStyle(firstRowBefore).animationName : '';
        check(firstAnimName.includes('liveFindingEnter') && firstAnimName.includes('liveFindingHighlight'), 'Restored .is-new row must compute liveFindingEnter + liveFindingHighlight, got: ' + firstAnimName);

        // 2. Follow-up no-op poll (only revision / liveCheckedAt / liveUpdatedAt bumped) MUST NOT replace DOM nodes or drop Stop button focus
        const stopBtn = q('[data-action="stop-review"]');
        check(Boolean(stopBtn), 'Stop button present during running restore');
        if (stopBtn) stopBtn.focus();

        const noOpHeartbeat = copy(restoredActiveRun);
        noOpHeartbeat.revision = 3;
        noOpHeartbeat.launched[0].liveCheckedAt = nowMs + 5000;
        noOpHeartbeat.launched[0].liveUpdatedAt = nowMs + 5000;
        events['cr.runChanged'](copy(noOpHeartbeat));
        await tick();

        const firstRowAfter = q('.run-finding-row.is-live-preview.is-new');
        check(firstRowAfter === firstRowBefore, 'No-op revision/liveCheckedAt poll MUST NOT replace the animating .run-finding-row DOM node');
        check(all('.run-finding-row.is-live-preview.is-new').length === 3, 'All 3 .is-new rows remain intact across no-op heartbeat poll');
        check(document.activeElement === stopBtn, 'Stop button keyboard focus survives no-op heartbeat poll');

        // 3. Genuine second-reviewer update: new finding gets .is-new, consensus finding gets .is-updated, untouched rows do NOT replay .is-new
        const step2Run = copy(noOpHeartbeat);
        step2Run.revision = 4;
        step2Run.launched[0].stage = 'reportReady';
        step2Run.launched[0].liveState = 'done';
        step2Run.launched[0].findings = { parsed: true, verdict: 'blocked', high: 2, medium: 0, low: 0, info: 0, blocking: 2, total: 2 };
        step2Run.leadReviewer = 'codex';
        step2Run.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirming', reportPath: '/tmp/cr/lead.md', startedAt: nowMs + 6000 };
        step2Run.gate = { verdict: 'IN_PROGRESS', reason: 'leadConfirming', high: 2, medium: 2, low: 0, info: 0, blocking: 4, advisory: 0, total: 4, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true };
        step2Run.dedupedFindings = [
          { id: 'c-h1', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Missing nonce verification on wallet sign-in', sources: ['claude', 'codex'], status: 'open' },
          { id: 'x-h2', severity: 'high', file: 'src/rpc.ts', line: 105, title: 'Unhandled promise rejection aborts worker queue', sources: ['codex'], status: 'open' },
          { id: 'c-m1', severity: 'medium', file: 'src/sync.ts', line: 88, title: 'Unbounded retry loop on 503 response', sources: ['claude'], status: 'open' },
          { id: 'c-m2', severity: 'medium', file: 'src/cache.ts', line: 17, title: 'Stale cache key ignores workspace scope', sources: ['claude'], status: 'open' }
        ];
        events['cr.runChanged'](copy(step2Run));
        await tick();

        const newRow = q('[data-finding-id="x-h2"]');
        const updRow = q('[data-finding-id="c-h1"]');
        const oldRow = q('[data-finding-id="c-m2"]');
        check(Boolean(newRow && newRow.classList.contains('is-new')), 'Genuine new finding x-h2 receives .is-new');
        check(Boolean(updRow && updRow.classList.contains('is-updated') && !updRow.classList.contains('is-new')), 'Consensus finding c-h1 receives .is-updated without replaying .is-new');
        check(Boolean(oldRow && !oldRow.classList.contains('is-new') && !oldRow.classList.contains('is-updated')), 'Unchanged finding c-m2 does NOT replay motion');
        const updAnimName = updRow ? getComputedStyle(updRow).animationName : '';
        check(updAnimName.includes('liveFindingHighlight'), '.is-updated row must compute liveFindingHighlight, got: ' + updAnimName);

        // 4. Verify Dark & Light theme flash tokens + final prefers-reduced-motion override AFTER component rules
        hostEvents['theme']({ colorScheme: 'dark' });
        await tick();
        const darkFlashBg = getComputedStyle(document.documentElement).getPropertyValue('--live-finding-flash-bg').trim();
        check(darkFlashBg.includes('18%'), 'Dark theme --live-finding-flash-bg uses calibrated 18% tint, got: ' + darkFlashBg);

        hostEvents['theme']({ colorScheme: 'light' });
        await tick();
        const lightFlashBg = getComputedStyle(document.documentElement).getPropertyValue('--live-finding-flash-bg').trim();
        check(lightFlashBg.includes('12%'), 'Light theme --live-finding-flash-bg uses calibrated 12% tint, got: ' + lightFlashBg);

        let lastRowRuleIdx = -1;
        let lastReducedDisableIdx = -1;
        let ruleIdx = 0;
        for (const sheet of Array.from(document.styleSheets)) {
          for (const rule of Array.from(sheet.cssRules || [])) {
            ruleIdx++;
            if (rule.type === CSSRule.STYLE_RULE) {
              const sel = String(rule.selectorText || '');
              if (sel.includes('.run-active-zone .run-finding-row') || sel.includes('.run-finding-row.is-live-preview.is-new')) {
                lastRowRuleIdx = ruleIdx;
              }
            } else if (rule.type === CSSRule.MEDIA_RULE && String(rule.conditionText || '').includes('prefers-reduced-motion')) {
              for (const child of Array.from(rule.cssRules || [])) {
                const sel = String(child.selectorText || '');
                const animNone = child.style && (child.style.animationName === 'none' || child.style.animation === 'none');
                if (animNone && sel.includes('.run-finding-row.is-live-preview.is-new') && sel.includes('.run-finding-row.is-live-preview.is-updated')) {
                  lastReducedDisableIdx = ruleIdx;
                }
              }
            }
          }
        }
        check(lastReducedDisableIdx > lastRowRuleIdx && lastRowRuleIdx > 0, 'Final prefers-reduced-motion rule must appear AFTER .run-active-zone .run-finding-row component rules (' + lastReducedDisableIdx + ' > ' + lastRowRuleIdx + ')');

        // 5. 11 locales x Dark & Light themes at 330x660 & 264x528 -> zero overflow / clipping
        for (const scheme of ['dark', 'light']) {
          hostEvents['theme']({ colorScheme: scheme });
          for (const loc of locales) {
            fixture.uiLocale = loc;
            fixture.revision = ++rev;
            events['cr.stateChanged'](copy(fixture));
            await tick();
            check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'Item #121 live findings overflow at ' + window.innerWidth + 'px ' + scheme + ' ' + loc + ': ' + document.documentElement.scrollWidth);
            const box = q('.run-findings-box[data-live-findings="true"]');
            check(Boolean(box), 'Live findings box remains visible in ' + scheme + ' ' + loc);
            if (box) {
              const boxRect = box.getBoundingClientRect();
              check(boxRect.right <= window.innerWidth + 1, 'Live findings box clips right edge in ' + scheme + ' ' + loc);
            }
          }
        }

        // 6. Null restoreWorkspace fallback still transitions cleanly to idle view
        window.nextLatestRun = null;
        window.nextRunStatus = null;
        hostEvents['workspace.changed']({ context: { workspaceId: 'ws-live-121-empty', displayName: 'empty', branch: 'main' } });
        await tick(); await tick(); await tick();
        check(q('#app')?.getAttribute('data-panel-view') === 'idle', 'Null restoreWorkspace cleanly falls back to idle view');

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
  runPanelInChromium(t, scenario, { width: 264, height: 528 })
})

test('Item #122 Wave 1 (real Chromium): queued Waiting re-reviewers, clean origin-fix header badges & full reReviewers subtitle, historical-round LIFO Undo/Reapply without current-round leakage, unified cross-review progress, Sign-Off ledger.entries, and 11-locale Dark/Light 330px & 264px parity', (t?: ChromiumTestContext) => {
  const scenario = `
    <script>
      const tick = () => new Promise(r => setTimeout(r, 35));
      const q = s => document.querySelector(s);
      const all = s => Array.from(document.querySelectorAll(s));
      const latest = m => calls.filter(c => c.method === m).at(-1);
      const check = (cond, msg) => { if (!cond) errors.push(msg); };
      const locales = ['en','zh','zh-Hant','ja','ko','es','fr','pt','ru','tr','de'];
      async function scenario() {
        await tick(); await tick();
        const myFixture = copy(fixture);
        myFixture.revision = 10;
        myFixture.uiLocale = 'zh';
        myFixture.config.reviewers = ['codex', 'antigravity'];
        myFixture.config.leadReviewer = 'antigravity';
        myFixture.config.reviewMode = 'architecture';
        myFixture.config.reviewPolicy.maxRounds = 3;
        myFixture.config.reviewPolicy.autoFixAndReReview = true;
        myFixture.config.reviewPolicy.allowDirectFixAndReReview = true;
        myFixture.config.reviewPolicy.fixWithReviewer = false;
        myFixture.workspaceProfile = { workspaceKey: 'ws-item122-live', displayName: 'sample-app', source: 'global' };

        let rev = 10;
        const liveR3 = {
          runId: '20261225T100000Z-r3',
          revision: 1,
          clientRequestId: 'req-item122-r3',
          round: 3,
          maxRounds: 3,
          manualContinueRound: 3,
          manualExtensions: [{ at: Date.now() - 5000, fromRound: 2, fromMaxRounds: 2, toMaxRounds: 3, remainingHigh: 1, remainingMedium: 1, fixerRole: 'origin', reviewers: ['codex', 'antigravity'], leadReviewer: 'antigravity' }],
          reviewMode: 'architecture',
          reviewScope: 'auto',
          project: 'sample-app',
          workspacePath: '/repo/sample-app',
          workspaceId: 'ws-item122-live',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          reportDir: '/reports/sample-app/20261225T100000Z-r3',
          dispatchMode: 'orchestrated',
          dispatchSettled: true,
          leadReviewer: 'antigravity',
          fixedBy: 'antigravity',
          fixedByAgents: ['antigravity'],
          startedAt: Date.now() - 12000,
          activeRoundStartedAt: Date.now() - 5000,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          expected: ['codex', 'antigravity'],
          originReviewers: ['codex', 'antigravity'],
          availableRounds: [
            { round: 1, runId: '20261225T090000Z-r1', storageKind: 'sibling-dir', verdict: 'BLOCKED', high: 2, medium: 1, low: 0, hasFixProcess: true, isCurrent: false },
            { round: 2, runId: '20261225T100000Z-r3', storageKind: 'inplace-subdir', verdict: 'BLOCKED', high: 1, medium: 1, low: 0, hasFixProcess: true, isCurrent: false },
            { round: 3, runId: '20261225T100000Z-r3', storageKind: 'inplace-subdir', verdict: 'IN_PROGRESS', high: 1, medium: 1, low: 0, hasFixProcess: true, isCurrent: true }
          ],
          fixHandoff: {
            mode: 'multiAgentCrossReview',
            owner: 'originalSession',
            fixerRole: 'origin',
            fixer: 'antigravity',
            reReviewers: ['codex', 'antigravity'],
            phase: 'fixing',
            startedAt: Date.now() - 4000,
            queue: [{ agent: 'antigravity', role: 'origin', phase: 'fixing', startedAt: Date.now() - 4000, reportPath: '/reports/sample-app/20261225T100000Z-r3/round-3/fix-summary-antigravity.md' }]
          },
          fixHistory: [
            { runId: '20261225T090000Z-r1', round: 1, agent: 'antigravity', role: 'origin', phase: 'fixed', reportDir: '/reports/sample-app/20261225T090000Z-r1', reportPath: '/reports/sample-app/20261225T090000Z-r1/fix-summary-antigravity.md', patchPath: '/reports/sample-app/20261225T090000Z-r1/fix-origin.patch', declaredFiles: ['src/r1.ts'], patchFiles: ['src/r1.ts'] },
            { runId: '20261225T100000Z-r3', round: 2, agent: 'antigravity', role: 'origin', phase: 'fixed', reportDir: '/reports/sample-app/20261225T100000Z-r3/round-2', reportPath: '/reports/sample-app/20261225T100000Z-r3/round-2/fix-summary-antigravity.md', patchPath: '/reports/sample-app/20261225T100000Z-r3/round-2/fix-origin.patch', declaredFiles: ['src/r2.ts'], patchFiles: ['src/r2.ts'] }
          ],
          gate: { verdict: 'IN_PROGRESS', reason: 'fixing', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 0, reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 3, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'queued', effective: { model: 'gpt-6.3-astra', effort: 'high' } },
            { agent: 'antigravity', status: 'accepted', stage: 'queued', effective: { model: 'gemini-4-neon', effort: 'high' } }
          ]
        };

        window.nextLatestRun = copy(liveR3);
        events['cr.stateChanged'](copy(myFixture));
        await tick(); await tick();
        events['cr.runChanged'](copy(liveR3));
        await tick(); await tick();

        // 1. Round 3 active fixing card checks
        check(!q('[data-fix-history-round="1"]') && !q('[data-fix-history-round="2"]'), 'Round 3 live card must NOT render prior-round fixHistory rows');
        check(!q('[data-run-mode="architecture"]'), 'No stale 架构方案 badge on Round 3 live card');
        check(!q('.run-fix-badge'), 'No false 交叉复审 / 回归复核 badge during fixing with active Lead');
        const verdictTxt = (q('.run-verdict-badge')?.textContent || '').trim();
        check(verdictTxt === '原对话修复中', 'Origin fix header verdict must say 原对话修复中, got: ' + verdictTxt);
        const fixSubTxt = (q('[data-fix-handoff="fixing"] .run-agent-model')?.textContent || '').trim();
        check(fixSubTxt.includes('Codex') && fixSubTxt.includes('Antigravity'), 'Origin fix subtitle must include ALL reReviewers (Codex、Antigravity), got: ' + fixSubTxt);

        // Queued re-reviewers render quietly as 待复审 with NO pulsing dot, NO timer, ratio 0, and AFTER active fix row
        const agentRows = all('.run-agent-list > .run-agent-row');
        check(agentRows.length === 3 && agentRows[0].dataset.fixHandoff === 'fixing', 'Active fixing row leads before muted queued re-reviewers');
        const queuedRows = all('.run-agent-row.is-queued-rereview');
        check(queuedRows.length === 2, 'Both Codex and Antigravity render as quiet muted queued re-reviewers');
        for (const qr of queuedRows) {
          check((qr.querySelector('[data-queued-rereview="true"]')?.textContent || '').trim() === '待复审', 'Queued re-reviewer tag must say 待复审');
          check(!qr.querySelector('.live-pulse-dot'), 'Queued re-reviewer must have NO pulsing blue dot');
          check(!qr.querySelector('.run-elapsed'), 'Queued re-reviewer must have NO fake ticking timer');
          check((qr.querySelector('.run-bar-fill')?.getAttribute('style') || '').includes('scaleX(0.000)'), 'Queued re-reviewer bar stays at 0');
        }

        // 2. Navigate to historical Round 2 while Round 3 is actively fixing -> Undo button exists but is DISABLED with clear tooltip
        q('[data-action="round-prev"]').click(); await tick();
        pending['cr.getRoundSnapshot'].ok({
          ok: true,
          snapshot: {
            schemaVersion: 1, round: 2, maxRounds: 3, runId: '20261225T100000Z-r3', storageKind: 'inplace-subdir', reviewMode: 'code',
            gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 1, low: 0, info: 0, blocking: 2, advisory: 0, total: 2, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 3, canAutoPass: true },
            launched: [{ agent: 'codex', stage: 'reportReady', hasReport: true }],
            fixProcess: { timing: 'pre-rereview', steps: [{ agent: 'antigravity', role: 'origin', phase: 'fixed', hasFixSummary: true, hasPatch: true, patchLines: 8, patchFiles: ['src/r2.ts'] }] },
            findings: [], newInRoundCount: 0, verifiedInRoundCount: 0, hasReviewSummaryDoc: true
          }
        }); await tick();
        const blockedUndoBtn = q('[data-fix-history-round="2"] [data-action="revert-fix-patch"]');
        check(Boolean(blockedUndoBtn) && blockedUndoBtn.disabled && (blockedUndoBtn.title || '').includes('修复中'), 'Historical Undo is disabled with clear tooltip while Round 3 is actively fixing');

        // 3. Settle Round 3 -> navigate to historical Round 1 -> Undo enabled with LIFO hint (because Round 2 patch is active!), confirm undo sends targetRound=1 & updates DOM immediately
        const settledR3 = {
          ...copy(liveR3),
          revision: 2,
          fixHandoff: {
            ...copy(liveR3.fixHandoff),
            phase: 'completed',
            queue: [{ agent: 'antigravity', role: 'origin', phase: 'fixed', reportPath: '/reports/sample-app/20261225T100000Z-r3/round-3/fix-summary-antigravity.md', patchPath: '/reports/sample-app/20261225T100000Z-r3/round-3/fix-origin.patch', declaredFiles: ['src/r3.ts'] }]
          },
          gate: { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', effective: { model: 'gpt-6.3-astra', effort: 'high' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
            { agent: 'antigravity', status: 'accepted', stage: 'reportReady', effective: { model: 'gemini-4-neon', effort: 'high' }, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };
        events['cr.runChanged'](copy(settledR3)); await tick();
        q('[data-action="round-prev"]').click(); await tick();
        pending['cr.getRoundSnapshot'].ok({
          ok: true,
          snapshot: {
            schemaVersion: 1, round: 1, maxRounds: 3, runId: '20261225T090000Z-r1', storageKind: 'sibling-dir', reviewMode: 'code',
            gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 2, medium: 1, low: 0, info: 0, blocking: 3, advisory: 0, total: 3, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: true },
            launched: [{ agent: 'codex', stage: 'reportReady', hasReport: true }],
            fixProcess: { timing: 'post-review', steps: [{ agent: 'antigravity', role: 'origin', phase: 'fixed', hasFixSummary: true, hasPatch: true, patchLines: 14, patchFiles: ['src/r1.ts'] }] },
            findings: [], newInRoundCount: 0, verifiedInRoundCount: 0, hasReviewSummaryDoc: true
          }
        }); await tick();
        const r1UndoBtn = q('[data-fix-history-round="1"] [data-action="revert-fix-patch"]');
        check(Boolean(r1UndoBtn) && !r1UndoBtn.disabled, 'Historical Round 1 Undo enabled once Round 3 settles');
        r1UndoBtn.click(); await tick();
        check(Boolean(q('[data-fix-history-round="1"] .run-undo-confirm')) && Boolean(q('[data-fix-history-round="1"] [data-undo-lifo-hint="true"]')), 'Historical Round 1 inline confirm shows cross-round LIFO hint because later rounds have active patches');
        q('[data-fix-history-round="1"] [data-action="confirm-revert-fix-patch"]').click(); await tick();
        check(latest('cr.revertFixPatch')?.input?.targetRound === 1 && latest('cr.revertFixPatch')?.input?.targetRunId === '20261225T090000Z-r1', 'Historical Round 1 confirm sends targetRound=1');
        const afterRevR1 = copy(settledR3);
        afterRevR1.revision = 3;
        afterRevR1.fixHistory[0].revertedAt = Date.now();
        pending['cr.revertFixPatch'].ok({ reverted: true, run: afterRevR1 }); await tick();
        check(Boolean(q('[data-fix-history-round="1"] [data-action="reapply-fix-patch"]')), 'Historical Round 1 flips immediately to Reapply after undo');
        q('[data-action="round-back-latest"]').click(); await tick();

        // 4. Unified code mode intra-round peer cross-review progress shows real 0/2 -> 1/2 (NOT 2/2!)
        events['cr.runChanged']({
          ...copy(settledR3),
          runId: '20261225T110000Z-cross',
          revision: 4,
          round: 1,
          maxRounds: 3,
          reviewMode: 'code',
          leadReviewer: undefined,
          availableRounds: undefined,
          fixHandoff: undefined,
          fixHistory: undefined,
          fixedBy: undefined,
          fixedByAgents: undefined,
          architectureCrossReview: { phase: 'crossReviewing', round: 1, maxRounds: 3, intraRound: true, readySlots: ['codex'], updatedAt: Date.now() },
          gate: { verdict: 'IN_PROGRESS', reason: 'crossReviewing', high: 0, medium: 1, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true }
        }); await tick();
        const crossVerdict = (q('.run-verdict-badge')?.textContent || '').trim();
        check(crossVerdict.includes('1/2'), 'Unified code mode peer cross-review progress shows real readySlots (1/2), got: ' + crossVerdict);

        // 5. Sign-Off disputed view reads real findingsLedger.entries (not nonexistent .items!)
        events['cr.runChanged']({
          ...copy(settledR3),
          runId: '20261225T120000Z-signoff',
          revision: 5,
          round: 1,
          maxRounds: 3,
          reviewMode: 'code',
          availableRounds: undefined,
          fixHandoff: { mode: 'singleDirectFix', owner: 'originalSession', fixer: 'antigravity', phase: 'skipped', reason: 'Intentional design', reReviewers: [] },
          findingsLedger: {
            schemaVersion: 1, runId: '20261225T120000Z-signoff', round: 1, updatedAt: new Date().toISOString(),
            entries: [{ issueId: 'RD-001', severity: 'high', file: 'src/app.ts', line: 1, title: 'Disputed cache invariant', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'rejected', validityActor: 'author', validityReason: 'Covered by outer mutex', disposition: 'none', verification: 'unverified', history: [] }]
          },
          gate: { verdict: 'NEEDS_SIGN_OFF', reason: 'authorRejectedFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 1, reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true }
        }); await tick();
        const heroTxt = (q('#cr-hero-card')?.textContent || '');
        check(heroTxt.includes('RD-001') && heroTxt.includes('Covered by outer mutex'), 'Sign-Off card renders disputed entries from real findingsLedger.entries');

        // 6. Restore Round 3 active origin-fix view & verify 11 locales x Dark & Light at 330x660 & 264x528 zero overflow
        events['cr.runChanged'](copy(liveR3)); await tick();
        for (const scheme of ['dark', 'light']) {
          hostEvents['theme']({ colorScheme: scheme });
          for (const loc of locales) {
            myFixture.uiLocale = loc;
            myFixture.revision = ++rev;
            events['cr.stateChanged'](copy(myFixture));
            await tick();
            check(document.documentElement.scrollWidth <= window.innerWidth + 1, 'Item #122 running-card overflow at ' + window.innerWidth + 'px ' + scheme + ' ' + loc + ': ' + document.documentElement.scrollWidth);
          }
        }

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
  runPanelInChromium(t, scenario, { width: 264, height: 528 })
})

test('Item #125 panel regression: R2 mid-run verification live findings, zero deduped->ledger duplication, and convergence-locked coverage suppression', (t) => {
  const scenario = `
    <script>
      async function scenario() {
        const errors = [];
        const check = (cond, msg) => { if (!cond) errors.push(msg); };
        const q = (sel) => document.querySelector(sel);
        const all = (sel) => Array.from(document.querySelectorAll(sel));
        const copy = (v) => JSON.parse(JSON.stringify(v));
        const tick = () => new Promise(r => setTimeout(r, 40));
        await tick(); await tick();

        const nowMs = Date.now();
        const myFixture = copy(fixture);
        myFixture.uiLocale = 'zh';
        myFixture.workspaceProfile = { workspaceKey: 'ws-sample-app', displayName: 'sample-app', source: 'global' };
        let rev = 100;
        myFixture.revision = rev;

        // 1. External R2 Architecture convergence-locked mid-run (1/2 ready, RD-008 not_fixed in dedupedFindings, no coverage block)
        const extR2Mid = {
          runId: '20261225T181827Z-r2',
          revision: 1,
          clientRequestId: 'external-sample-r2',
          round: 2,
          maxRounds: 3,
          previousRunId: '20261225T170000Z-r1',
          convergenceLocked: true,
          startedAt: nowMs - 8000,
          reportDir: '/tmp/reports/sample-app/20261225T181827Z-r2',
          project: 'sample-app',
          workspaceId: 'ws-sample-app',
          workspacePath: '/tmp/sample-app',
          dispatchSettled: true,
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          focus: '',
          reviewMode: 'architecture',
          reviewScope: 'full-repo',
          resolvedScopeSummary: 'full-repo (main@abc1234) → Peer fixes in the working tree',
          allowDirectFixAndReReview: true,
          autoFixAndReReview: true,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoCloseCompletedSessions: false,
          expected: ['antigravity', 'codex'],
          actual: ['antigravity'],
          failed: [],
          reportsComplete: false,
          launched: [
            {
              agent: 'antigravity',
              status: 'accepted',
              stage: 'reportReady',
              liveState: 'done',
              startedAt: nowMs - 8000,
              completedAt: nowMs - 1000,
              requested: { model: 'gemini-2.5-pro' },
              effective: { model: 'gemini-2.5-pro' },
              reportPath: '/tmp/reports/sample-app/20261225T181827Z-r2/antigravity-review.md',
              findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 }
            },
            {
              agent: 'codex',
              status: 'accepted',
              stage: 'promptDelivered',
              liveState: 'working',
              startedAt: nowMs - 8000,
              requested: { model: 'gpt-5.4' },
              effective: { model: 'gpt-5.4' },
              reportPath: '/tmp/reports/sample-app/20261225T181827Z-r2/codex-review.md'
            }
          ],
          dedupedFindings: [
            {
              id: 'ver-rd-008',
              issueId: 'RD-008',
              severity: 'medium',
              file: 'src/health.ts',
              line: 116,
              title: 'Health probe ignores timeout budget',
              evidence: 'src/health.ts:116 still awaits unbounded socket',
              sources: ['antigravity'],
              status: 'open'
            }
          ],
          gate: {
            verdict: 'IN_PROGRESS',
            reason: 'active',
            high: 0,
            medium: 1,
            low: 0,
            info: 0,
            blocking: 1,
            advisory: 0,
            total: 1,
            parsedCount: 1,
            coverageStatus: 'notApplicable',
            reportsComplete: false,
            anyBlockedVerdict: true,
            needsNextRound: false,
            nextRound: 2,
            canAutoPass: true
          }
        };

        window.nextLatestRun = copy(extR2Mid);
        events['cr.stateChanged'](copy(myFixture));
        await tick(); await tick();
        events['cr.runChanged'](copy(extR2Mid));
        await tick(); await tick();

        check(all('.run-finding-row.is-live-preview').length === 1, 'External R2 mid-run must render 1 live finding row for RD-008, got ' + all('.run-finding-row.is-live-preview').length);
        const rd008Row = q('.run-finding-row.is-live-preview[data-issue-id="RD-008"]');
        check(Boolean(rd008Row) && rd008Row.classList.contains('is-new'), 'RD-008 live row renders with issueId chip and .is-new animation');
        check(Boolean(rd008Row && rd008Row.querySelector('.run-finding-id') && rd008Row.querySelector('.run-finding-id').textContent.trim() === 'RD-008'), 'RD-008 chip displays on deduped live row');
        check(all('.run-cov-tag').length === 0, 'Convergence-locked Architecture R2 must NOT render coverage tag');
        check(!q('[data-coverage-notice="true"]'), 'Convergence-locked Architecture R2 must NOT render amber coverage warning box');
        const footerLiveText1 = (q('.rd-footer-live-text')?.textContent || '');
        check(footerLiveText1.includes('1'), 'Footer live finding count reflects 1 discovered finding, got: ' + footerLiveText1);

        // 2. Handoff mid-run dedupedFindings (RD-008) -> active Lead confirmation findingsLedger (RD-001 fixed, RD-008 not_fixed): ZERO duplication and NO replayed .is-new!
        const extR2Lead = copy(extR2Mid);
        extR2Lead.revision = 2;
        extR2Lead.launched[1].stage = 'reportReady';
        extR2Lead.launched[1].liveState = 'done';
        extR2Lead.launched[1].findings = { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 };
        extR2Lead.leadReviewer = 'codex';
        extR2Lead.leadConfirmation = { slotId: 'codex', agent: 'codex', phase: 'confirming', reportPath: '/tmp/reports/sample-app/20261225T181827Z-r2/lead-confirmation.md', startedAt: nowMs };
        extR2Lead.findingsLedger = {
          schemaVersion: 1,
          runId: extR2Mid.runId,
          round: 2,
          previousRunId: extR2Mid.previousRunId,
          updatedAt: new Date().toISOString(),
          entries: [
            {
              issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 42, title: 'Fixed R1 blocker',
              firstSeenRound: 1, lastSeenRound: 1, sources: ['antigravity'], observations: [],
              validity: 'confirmed', disposition: 'fixed', verification: 'passed',
              verifications: [
                { slotId: 'antigravity', round: 2, result: 'fixed', at: new Date().toISOString() },
                { slotId: 'codex', round: 2, result: 'fixed', at: new Date().toISOString() }
              ],
              history: []
            },
            {
              issueId: 'RD-008', severity: 'medium', file: 'src/health.ts', line: 116, title: 'Health probe ignores timeout budget',
              firstSeenRound: 1, lastSeenRound: 1, sources: ['antigravity'], observations: [],
              validity: 'confirmed', disposition: 'fixed', verification: 'failed', requiresVerification: true,
              verifications: [
                { slotId: 'antigravity', round: 2, result: 'not_fixed', note: 'Still unbounded', at: new Date().toISOString() },
                { slotId: 'codex', round: 2, result: 'not_fixed', note: 'Confirmed missing timeout', at: new Date().toISOString() }
              ],
              history: []
            }
          ]
        };
        extR2Lead.gate = { ...extR2Mid.gate, reason: 'leadConfirming', parsedCount: 2, reportsComplete: true };
        events['cr.runChanged'](copy(extR2Lead));
        await tick();

        const rowsAfterHandoff = all('.run-finding-row.is-live-preview');
        check(rowsAfterHandoff.length === 1, 'Handoff to findingsLedger must render ONLY RD-008 (not fixed RD-001) with zero duplication, got ' + rowsAfterHandoff.length);
        const handoffRow = q('.run-finding-row.is-live-preview[data-issue-id="RD-008"]');
        check(Boolean(handoffRow) && !handoffRow.classList.contains('is-new'), 'RD-008 must NOT replay .is-new on dedupedFindings -> findingsLedger handoff');

        // 3. In-place R2 continuation with findingsLedger already present: before R2 reports = 0 live; after R2 not_fixed + fixed/dismissed/rejected = ONLY RD-008 and footer count = 1
        const inplaceStart = copy(extR2Lead);
        inplaceStart.runId = '20261225T190000Z-inplace';
        inplaceStart.startedAt = nowMs;
        inplaceStart.revision = 10;
        inplaceStart.manualContinueRound = 2;
        delete inplaceStart.leadReviewer;
        delete inplaceStart.leadConfirmation;
        delete inplaceStart.dedupedFindings;
        inplaceStart.launched = [
          { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs, requested: {}, effective: {}, reportPath: '/tmp/r/round-2/antigravity-review.md' },
          { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', startedAt: nowMs, requested: {}, effective: {}, reportPath: '/tmp/r/round-2/codex-review.md' }
        ];
        inplaceStart.findingsLedger = {
          schemaVersion: 1,
          runId: inplaceStart.runId,
          round: 2,
          updatedAt: new Date().toISOString(),
          entries: [
            { issueId: 'RD-001', severity: 'high', file: 'src/auth.ts', line: 10, title: 'Already passed', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'fixed', verification: 'passed', verifications: [], history: [] },
            { issueId: 'RD-002', severity: 'medium', file: 'src/a.ts', line: 20, title: 'Dismissed item', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'confirmed', disposition: 'dismissed', verification: 'unverified', verifications: [], history: [] },
            { issueId: 'RD-003', severity: 'medium', file: 'src/b.ts', line: 30, title: 'Lead rejected item', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'rejected', leadDecision: 'rejected', disposition: 'none', verification: 'unverified', verifications: [], history: [] },
            { issueId: 'RD-008', severity: 'medium', file: 'src/health.ts', line: 116, title: 'Still unfixed probe', firstSeenRound: 1, lastSeenRound: 1, sources: ['antigravity'], observations: [], validity: 'confirmed', disposition: 'fixed', verification: 'unverified', requiresVerification: true, verifications: [], history: [] }
          ]
        };
        inplaceStart.gate = { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, coverageStatus: 'notApplicable', reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 2, canAutoPass: true };
        events['cr.runChanged'](copy(inplaceStart));
        await tick();
        check(!q('.run-findings-box'), 'In-place R2 start before reports must NOT show prior-round entries');

        const inplaceMid = copy(inplaceStart);
        inplaceMid.revision = 11;
        inplaceMid.launched[0].stage = 'reportReady';
        inplaceMid.launched[0].liveState = 'done';
        inplaceMid.launched[0].findings = { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 };
        inplaceMid.findingsLedger.entries[0].verifications.push({ slotId: 'antigravity', round: 2, result: 'fixed', at: new Date().toISOString() });
        inplaceMid.findingsLedger.entries[1].verifications.push({ slotId: 'antigravity', round: 2, result: 'not_fixed', at: new Date().toISOString() });
        inplaceMid.findingsLedger.entries[2].verifications.push({ slotId: 'antigravity', round: 2, result: 'not_fixed', at: new Date().toISOString() });
        inplaceMid.findingsLedger.entries[3].verification = 'failed';
        inplaceMid.findingsLedger.entries[3].verifications.push({ slotId: 'antigravity', round: 2, result: 'not_fixed', at: new Date().toISOString() });
        inplaceMid.gate = { ...inplaceStart.gate, medium: 1, blocking: 1, total: 1, parsedCount: 1, anyBlockedVerdict: true };
        events['cr.runChanged'](copy(inplaceMid));
        await tick();
        check(all('.run-finding-row.is-live-preview').length === 1 && Boolean(q('.run-finding-row.is-live-preview[data-issue-id="RD-008"].is-new')), 'In-place R2 mid-run surfaces ONLY open unfixed RD-008 (excludes fixed/dismissed/Lead-rejected)');
        const inplaceFooterText = (q('.rd-footer-live-text')?.textContent || '');
        check(inplaceFooterText.includes('1') && !inplaceFooterText.includes('4'), 'countLiveDiscoveredFindings reports 1 (not raw 4 ledger entries), got: ' + inplaceFooterText);

        // 4. Round 2 convergence-locked code & architecture runs without gate still suppress coverage; Round 1 full-repo still enforces it
        const r2CodeLockedNoGate = copy(extR2Mid);
        r2CodeLockedNoGate.runId = '20261225T193000Z-r2-code';
        r2CodeLockedNoGate.startedAt = nowMs + 1000;
        r2CodeLockedNoGate.revision = 15;
        r2CodeLockedNoGate.reviewMode = 'code';
        delete r2CodeLockedNoGate.gate;
        events['cr.runChanged'](copy(r2CodeLockedNoGate));
        await tick();
        check(all('.run-cov-tag').length === 0 && !q('[data-coverage-notice="true"]'), 'Convergence-locked Code R2 suppresses coverage tags and warning');

        const r1ArchUndeclared = copy(extR2Mid);
        r1ArchUndeclared.runId = '20261225T170000Z-r1';
        r1ArchUndeclared.startedAt = nowMs + 2000;
        r1ArchUndeclared.revision = 20;
        r1ArchUndeclared.round = 1;
        delete r1ArchUndeclared.previousRunId;
        delete r1ArchUndeclared.convergenceLocked;
        r1ArchUndeclared.resolvedScopeSummary = 'architecture-baseline (main@abc1234)';
        r1ArchUndeclared.gate = { ...extR2Mid.gate, coverageStatus: 'undeclared', nextRound: 1 };
        events['cr.runChanged'](copy(r1ArchUndeclared));
        await tick();
        check(all('.run-cov-tag[data-coverage-status="undeclared"]').length === 1, 'Round 1 full-repo Architecture run still renders undeclared coverage tag');
        check(Boolean(q('[data-coverage-notice="true"]')), 'Round 1 full-repo Architecture run still renders amber coverage notice');

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`
  runPanelInChromium(t, scenario, { width: 330, height: 660 })
})

test('Item #128 Pre-Implementation Design / Plan Review UI: 330px & 264px Dark/Light, Hybrid chips, picker, validation, ephemeral reset, nonDesignFilesModified warning, and Reader tabs', (t?: ChromiumTestContext) => {
  const buildScenario = (expectedWidth: number, theme: 'dark' | 'light') => `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(ok => setTimeout(ok, 20));
      function check(ok, msg) { if (!ok) throw Error(msg); }

      window.nextDesignDocsList = {
        workspacePath: '/sample-app',
        hasFocusedConversation: true,
        candidates: [
          { relPath: 'docs/auth-rfc.md', mtimeMs: Date.now(), size: 1200, dirty: true, source: 'git-dirty' },
          { relPath: 'plans/migration-plan.md', mtimeMs: Date.now() - 5000, size: 800, source: 'design-dir' }
        ]
      };
      window.nextFixPlanPreview = {
        executor: 'origin',
        agent: 'codex',
        reason: 'ok',
        autoFixRequested: true,
        fixWithReviewerRequested: false,
        hasIndependentReReview: true
      };

      const origReq = window.orca.plugin.request;
      window.orca.plugin.request = function(method, input) {
        if (method === 'cr.setReviewPolicy') {
          fixture.config.reviewPolicy = { ...fixture.config.reviewPolicy, ...input };
          fixture.revision += 1;
          return Promise.resolve(copy(fixture));
        }
        if (method === 'cr.setWorkspaceFocus') {
          fixture.workspaceProfile = { ...(fixture.workspaceProfile || { workspaceKey: '/sample-app', source: 'workspace', hasOverride: true }), focus: input.focus || '' };
          fixture.revision += 1;
          return Promise.resolve(copy(fixture));
        }
        if (method === 'cr.readReport') {
          const docs = [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 100 },
            { id: 'proposal', kind: 'proposal', displayLabel: 'Revised plan', fileName: 'revised-proposal.md', mtimeMs: 2, size: 200 },
            { id: 'proposalDiff:r1', kind: 'proposalDiff', displayLabel: 'Plan diff R1', fileName: 'proposal-r1.diff', mtimeMs: 3, size: 80 },
            { id: 'designDoc:0', kind: 'designDoc', displayLabel: 'ext-spec.md', fileName: '01-ext-spec.md', mtimeMs: 4, size: 150 }
          ];
          const active = (input && input.docId && docs.find(d => d.id === input.docId)) || docs.find(d => d.kind === (input && input.kind)) || docs[0];
          const content = active.kind === 'proposalDiff' ? '--- a/proposal-v0.md\\n+++ b/proposal-v1.md\\n@@ -1,1 +1,1 @@\\n-old\\n+new\\n' : '# ' + active.fileName + '\\nBody text\\n';
          return Promise.resolve({ ok: true, activeId: active.id, fileName: active.fileName, content, truncated: false, docs });
        }
        return origReq(method, input);
      };

      async function scenario() {
        await tick();
        if (${JSON.stringify(theme)} === 'light') {
          hostEvents['theme']?.({ theme: 'light' });
          await tick();
        }
        fixture.workspaceProfile = { workspaceKey: '/sample-app', source: 'workspace', hasOverride: true, focus: '' };
        events['cr.stateChanged'](copy(fixture));
        await tick();

        // 1. Default auto scope MUST hide Design Doc bar
        check(!q('[data-design-bar="true"]'), 'Design doc bar must be hidden on non-conversation scopes');

        // 2. Switch to conversation (Design / Plan) -> shows bar, suggestions, Auto-revise plan + green guard badge
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        await tick();

        check(Boolean(q('[data-design-bar="true"]')), 'Design doc bar must appear on conversation scope');
        check(all('.rd-design-sug-pill').length === 2, 'Expected 2 quick .md suggestion pills when 0 docs selected');
        check((q('[data-design-revise-block="true"] .section-label')?.textContent || '').includes('Auto-revise plan'), 'Auto-fix title must switch to Auto-revise plan');
        check(Boolean(q('[data-design-guard-badge="true"]')), 'Green No code edits guard badge must render');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (empty state): ' + document.documentElement.scrollWidth);

        // 3. Open picker dropdown -> amber dirty dot visible -> pick docs/auth-rfc.md -> chip added
        q('[data-action="toggle-design-picker"]').click();
        await tick();
        check(Boolean(q('[data-design-dropdown="true"]')), 'Candidate dropdown must open');
        check(Boolean(q('.rd-design-opt-dot')), 'Dirty doc must show amber dot');
        q('[data-action="pick-design-doc"][data-doc-path="docs/auth-rfc.md"]').click();
        await tick();
        check(all('.rd-design-chip').length === 1, 'Picking candidate must attach chip');
        check((q('[data-design-doc-hint="true"]')?.textContent || '').includes('Hybrid'), 'Hint must show Hybrid when doc + active chat');
        check((q('[data-design-subnote="true"]')?.textContent || '').includes('in place'), 'Subnote must explain in-repo doc revision');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (chip state): ' + document.documentElement.scrollWidth);

        // 4. Invalid/sensitive path via Enter shows crisp inline error
        const inp = q('#cr-design-doc-input');
        inp.value = '.env';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await tick();
        check(Boolean(q('[data-design-doc-error="true"]')), 'Sensitive .env path must display inline validation error');

        // 5. Launch passes designDocs in cr.runReview payload
        const runBtn = q('[data-action="run-review"]');
        runBtn.click();
        await tick();
        const runCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(runCall && Array.isArray(runCall.input.designDocs) && runCall.input.designDocs[0] === 'docs/auth-rfc.md'), 'cr.runReview must carry ephemeral designDocs');
        if (pending['cr.runReview']) {
          pending['cr.runReview'].ok({
            runId: '20261227T050000Z-des1',
            revision: 1,
            clientRequestId: runCall.input.clientRequestId,
            round: 1,
            maxRounds: 1,
            reportDir: '/tmp/cr-reports/sample-app/20261227T050000Z-des1',
            project: 'sample-app',
            workspacePath: '/sample-app',
            workspaceId: 'ws-sample',
            hostId: 'local',
            kind: 'worktree',
            branch: 'main',
            focus: '',
            reviewMode: 'code',
            reviewScope: 'conversation',
            resolvedEffectiveMode: 'conversation',
            resolvedScopeSummary: 'conversation (main@fd12c7f)',
            designDocs: [
              { inputPath: '/ext/ext-spec.md', resolvedPath: '/ext/ext-spec.md', name: 'ext-spec.md', isExternal: true, snapshotPath: '/tmp/cr-reports/sample-app/20261227T050000Z-des1/design-inputs/01-ext-spec.md', sha256: 'abc', bytes: 150, lineCount: 12 }
            ],
            dispatchSettled: true,
            ownerPid: 1,
            allowPassAtMaxRoundsWithoutMediumOrHigh: true,
            autoFixAndReReview: true,
            fixWithReviewer: false,
            fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
            fixHandoff: {
              mode: 'singleDirectFix',
              owner: 'originalSession',
              fixerRole: 'origin',
              fixer: 'codex',
              queue: [{
                agent: 'codex',
                role: 'origin',
                phase: 'fixed',
                reportPath: '/tmp/cr-reports/sample-app/20261227T050000Z-des1/fix-summary-codex.md',
                patchPath: '/tmp/cr-reports/sample-app/20261227T050000Z-des1/fix-origin.patch',
                patchFiles: ['src/app.ts'],
                changedFiles: ['src/app.ts'],
                nonDesignFilesModified: ['src/app.ts'],
                filesChanged: 1
              }],
              reReviewers: ['codex'],
              phase: 'completed',
              startedAt: Date.now() - 5000,
              completedAt: Date.now(),
              reportPath: '/tmp/cr-reports/sample-app/20261227T050000Z-des1/fix-summary-codex.md'
            },
            selectionSource: 'configured',
            authorizedSubstitutes: [],
            expected: ['codex'],
            actual: ['codex'],
            failed: [],
            reportsComplete: true,
            canContinueFixAndReReview: true,
            continueFixEligibility: { eligible: true, remainingHigh: 1, remainingMedium: 0, nextRound: 2, nextMaxRounds: 2, reason: 'ok' },
            canContinueNextRound: true,
            continueNextRoundEligibility: { eligible: true, nextRound: 2, nextMaxRounds: 2, reason: 'ok' },
            gate: { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 1, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
            dedupedFindings: [{ id: 'f1', issueId: 'RD-001', severity: 'high', file: 'ext-spec.md', line: 10, title: 'Missing retry policy', sources: ['codex'], status: 'open' }],
            launched: [{ agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/cr-reports/sample-app/20261227T050000Z-des1/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } }]
          });
        }
        await tick();
        await tick();

        // 6. Continuable view shows Auto-revise plan, nonDesignFilesModified warning + Undo button, and external finding opens Report Reader
        check(Boolean(q('[data-nondesign-warn="true"]')), 'Amber nonDesignFilesModified warning must render');
        check(Boolean(q('.rd-nondesign-warn-undo')), 'Direct Undo button must render inside non-design warning');
        check(Boolean(q('[data-continue-design-docs="true"]')), 'Attached design doc strip must render in continuable card');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (continuable): ' + document.documentElement.scrollWidth);

        // Expand findings if collapsed and click external design doc finding -> opens built-in Report Reader
        const findToggle = q('[data-action="toggle-findings"]');
        if (findToggle) { findToggle.click(); await tick(); }
        const extFindBtn = q('[data-action="open-finding-file"][data-file="ext-spec.md"]');
        check(Boolean(extFindBtn), 'External design doc finding button must exist');
        extFindBtn.click();
        await tick();
        await tick();
        check(!q('#report-viewer').hidden, 'Clicking external design doc finding must open built-in Report Reader');
        check(Boolean(q('#report-viewer [data-kind="proposalDiff"]')), 'Report Reader must expose Plan diff tab');
        check(Boolean(q('#report-viewer [data-kind="proposal"]')), 'Report Reader must expose Revised plan tab');
        q('#report-viewer [data-kind="proposalDiff"]').click();
        await tick();
        check(Boolean(q('#report-viewer .report-patch-pre')), 'Plan diff tab must render unified diff viewer');
        q('[data-action="close-report-viewer"]').click();
        await tick();

        // 7. + New review clears ephemeral designDocs and resets scope to auto
        q('[data-action="new-review"]').click();
        await tick();
        await tick();
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(all('.rd-design-chip').length === 0, '+ New review must clear ephemeral design doc chips');

        // 8. Bot Home hides Design Doc bar completely
        fixture.botWorkspace = { workspaceId: 'bot-1', botId: 'bot-1', name: 'Bot', path: '/tmp/bot-home' };
        fixture.focusedWorkspace = { isBotWorkspace: true, workspaceId: 'bot-1', name: 'Bot' };
        fixture.isBotWorkspace = true;
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('[data-design-bar="true"]'), 'Bot Home must hide Design Doc bar completely');

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`

  runPanelInChromium(t, buildScenario(330, 'dark'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(330, 'light'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(264, 'dark'), { width: 264, height: 528 })
})


test('real Chromium Item #131: top-level Final verdict selector (Idle & Continuable), legacy architecture gate fixes, Report Reader Cross tabs & links, and zero overflow at 330px/264px', (t?: ChromiumTestContext) => {
  const buildScenario = (expectedWidth: number, theme: 'dark' | 'light') => `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) errors.push(msg); };
      let activeMockReadReport = null;
      const origReq = window.orca.plugin.request;
      window.orca.plugin.request = function(method, input) {
        calls.push({ method, input });
        if (method === 'cr.setLeadReviewer') {
          if (input && input.agent) fixture.config.leadReviewer = input.agent;
          else delete fixture.config.leadReviewer;
          fixture.revision += 1;
          return Promise.resolve(copy(fixture));
        }
        if (method === 'cr.readReport' && typeof activeMockReadReport === 'function') {
          return Promise.resolve(activeMockReadReport(input));
        }
        return origReq(method, input);
      };
      async function scenario() {
        await tick();
        if (${JSON.stringify(theme)} === 'light') {
          hostEvents['theme']?.({ theme: 'light' });
          await tick();
        }
        await tick();

        // 1. Single reviewer -> Final verdict selector MUST stay hidden
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        fixture.config.reviewPolicy.autoFixAndReReview = false;
        fixture.config.reviewers = ['codex'];
        delete fixture.config.leadReviewer;
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('#cr-lead-select'), 'Single reviewer must hide top-level Final verdict selector');

        // 2. Two reviewers + no Lead -> Final verdict selector visible, defaults to Peer cross-review, footer shows Cross-review
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const leadSelect = q('#cr-lead-select');
        check(Boolean(leadSelect), 'Top-level Final verdict selector must render when >= 2 reviewers selected');
        check(leadSelect.value === '', 'Default Final verdict value must be empty (Peer cross-review)');
        check(q('[data-convergence-control="idle"]')?.getAttribute('data-convergence-mode') === 'cross-review', 'Idle convergence mode must be cross-review');
        check(q('[data-footer-idle-summary="true"]').textContent.includes('Cross-review'), 'Idle footer must show Cross-review tag when no Lead');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (idle cross-review): ' + document.documentElement.scrollWidth);

        // 3. Select Lead via top-level dropdown -> calls cr.setLeadReviewer, syncs card ★ Lead badge & footer Lead synthesis tag
        leadSelect.value = 'codex';
        leadSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        await tick();
        check(calls.some(c => c.method === 'cr.setLeadReviewer' && c.input && c.input.agent === 'codex'), 'Changing dropdown must call cr.setLeadReviewer');
        check(q('#cr-lead-select')?.value === 'codex', 'Dropdown must reflect active Lead codex');
        check(q('[data-convergence-control="idle"]')?.getAttribute('data-convergence-mode') === 'lead', 'Idle convergence mode must switch to lead');
        check(q('[data-convergence-hint="true"]').textContent.includes('1 authoritative design verdict'), 'Design hint must describe 1 authoritative design verdict');
        check(Boolean(q('[data-agent-card="codex"] [data-lead-badge="true"]')), 'Card ★ Lead badge must sync with top-level selector');
        check(q('[data-footer-idle-summary="true"]').textContent.includes('Lead synthesis'), 'Idle footer must show Lead synthesis tag in Design / Plan mode');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (idle lead): ' + document.documentElement.scrollWidth);

        // Switch back to Peer cross-review via dropdown
        q('#cr-lead-select').value = '';
        q('#cr-lead-select').dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
        await tick();
        check(calls.some(c => c.method === 'cr.setLeadReviewer' && c.input && c.input.agent === null), 'Selecting Peer cross-review must clear Lead via cr.setLeadReviewer(null)');

        // 4. Launch via real run-review button -> unified reviewMode='code' + reviewScope='conversation' running Peer Cross-Review (NO Lead):
        //    verifies legacy architecture gate fixes (cross-review progress row + badge + active state)
        q('[data-action="run-review"]').click();
        await tick();
        const runCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(runCall), 'Clicking run-review must dispatch cr.runReview');
        const activeCrossRun = {
          runId: '20261229T010000Z-cross1',
          revision: 2,
          clientRequestId: runCall ? runCall.input.clientRequestId : 'req-cross-1',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 8000,
          reportDir: '/tmp/cr-reports/sample-app/20261229T010000Z-cross1',
          project: 'sample-app',
          workspacePath: '/sample-app',
          workspaceId: 'ws-sample',
          hostId: 'local',
          kind: 'worktree',
          branch: 'main',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'conversation',
          resolvedEffectiveMode: 'conversation',
          resolvedScopeSummary: 'conversation · docs/design.md',
          dispatchMode: 'orchestrated',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: false,
          fixWithReviewer: false,
          fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false },
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'claude'],
          actual: ['codex', 'claude'],
          failed: [],
          reportsComplete: true,
          architectureCrossReview: {
            phase: 'crossReviewing',
            round: 1,
            maxRounds: 3,
            intraRound: true,
            readySlots: ['codex'],
            pendingSlots: ['claude'],
            updatedAt: Date.now()
          },
          gate: { verdict: 'IN_PROGRESS', reason: 'crossReviewing', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/cr-reports/sample-app/20261229T010000Z-cross1/codex-review.md', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
            { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '/tmp/cr-reports/sample-app/20261229T010000Z-cross1/claude-review.md', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
          ]
        };
        if (pending['cr.runReview']) pending['cr.runReview'].ok(copy(activeCrossRun));
        await tick();
        await tick();
        check(Boolean(q('[data-view-card="running"]')), 'Active peer cross-review under reviewMode=code must stay in running view');
        check(Boolean(q('[data-cross-review-row="crossReviewing"]')), 'Peer Cross-Review progress row must render while crossReviewing');
        check(Boolean(q('[data-arch-cross-badge="true"]')), 'Cross-review badge must render under reviewMode=code');

        // 5. Settled Continuable Peer Cross-Review (phase='completed' with open trade-off + Report Reader distinct Cross tabs & markdown links)
        activeMockReadReport = (inp) => {
          const docs = [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 200 },
            { id: 'agent:codex', kind: 'agent', agent: 'codex', slotId: 'codex', fileName: 'codex-review.md', mtimeMs: 1, size: 120 },
            { id: 'crossReview:codex', kind: 'crossReview', agent: 'codex', slotId: 'codex', fileName: 'codex-cross-review.md', mtimeMs: 1, size: 140 },
            { id: 'agent:claude', kind: 'agent', agent: 'claude', slotId: 'claude', fileName: 'claude-review.md', mtimeMs: 1, size: 120 },
            { id: 'crossReview:claude', kind: 'crossReview', agent: 'claude', slotId: 'claude', fileName: 'claude-cross-review.md', mtimeMs: 1, size: 140 }
          ];
          const active = (inp && inp.kind === 'crossReview')
            ? docs.find(d => d.id === 'crossReview:' + (inp.slotId || inp.agent || 'codex'))
            : docs[0];
          const content = active.kind === 'summary'
            ? '# Summary\\n\\n- [\`codex-cross-review.md\`](./codex-cross-review.md)\\n'
            : '# Codex Cross-Review\\n\\nWithdrew RD-001 with evidence.\\n';
          return { ok: true, activeId: active.id, kind: active.kind, fileName: active.fileName, content, truncated: false, docs };
        };
        const settledCrossRun = copy(activeCrossRun);
        settledCrossRun.revision = 3;
        settledCrossRun.canContinueFixAndReReview = true;
        settledCrossRun.continueFixEligibility = { eligible: true, remainingHigh: 1, remainingMedium: 0, nextRound: 2, nextMaxRounds: 3, reason: 'ok' };
        settledCrossRun.canContinueNextRound = true;
        settledCrossRun.continueNextRoundEligibility = { eligible: true, nextRound: 2, nextMaxRounds: 3, reason: 'ok' };
        settledCrossRun.architectureCrossReview = {
          phase: 'completed',
          round: 1,
          maxRounds: 3,
          intraRound: true,
          readySlots: ['codex', 'claude'],
          pendingSlots: [],
          openDisagreementTopics: ['Timeout budget']
        };
        settledCrossRun.gate = { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: true, needsNextRound: false, nextRound: 1, canAutoPass: true };
        events['cr.runChanged'](copy(settledCrossRun));
        await tick();
        check(Boolean(q('#cr-continue-lead-select')), 'Continuable card must render top-level Final verdict dropdown for >= 2 reviewers');
        check((q('.continue-roster-trigger')?.textContent || '').includes('Cross-review'), 'Continuable Roster trigger must include Cross-review tag when no Lead');
        check(Boolean(q('[data-arch-cross-badge="true"]')), 'Cross-review badge must remain visible on phase=completed');
        check(Boolean(q('[data-cross-review-row="completed"]')), 'Settled Peer Cross-Review row must render');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (continuable cross-review): ' + document.documentElement.scrollWidth);

        // Click Peer Cross-Review row -> opens Report Reader with distinct Cross tabs and clickable markdown cross-review link
        q('[data-action="open-cross-review-summary"]')?.click();
        await tick();
        await tick();
        check(!q('#report-viewer').hidden, 'Clicking Peer Cross-Review row must open Report Reader');
        const agentTabText = q('#report-viewer [data-doc-id="agent:codex"]')?.textContent.trim();
        const crossTabText = q('#report-viewer [data-doc-id="crossReview:codex"]')?.textContent.trim();
        check(Boolean(crossTabText && crossTabText !== agentTabText && crossTabText.startsWith('Cross · ')), 'Cross-review tab must have distinct Cross · prefix (got ' + crossTabText + ' vs ' + agentTabText + ')');
        const inlineCrossLink = q('#report-viewer .md-inline-link-btn[data-kind="crossReview"][data-slot-id="codex"]');
        check(Boolean(inlineCrossLink), 'Markdown link to codex-cross-review.md must render as clickable tab-switch button');
        q('[data-action="close-report-viewer"]')?.click();
        await tick();

        // 6. Settled Converged Peer Cross-Review under reviewMode='code' -> archCrossNoteHtml MUST render!
        const convergedRun = copy(settledCrossRun);
        convergedRun.revision = 4;
        convergedRun.canContinueFixAndReReview = false;
        convergedRun.canContinueNextRound = false;
        convergedRun.architectureCrossReview = {
          phase: 'converged',
          round: 1,
          maxRounds: 3,
          intraRound: true,
          readySlots: ['codex', 'claude'],
          pendingSlots: [],
          convergedSlots: ['codex', 'claude']
        };
        convergedRun.gate = { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true };
        events['cr.runChanged'](copy(convergedRun));
        await tick();
        check(Boolean(q('[data-arch-cross-review-outcome="converged"]')), 'Converged note must render under unified reviewMode=code');

        // 7. Settled Lead Synthesis under Design / Plan mode -> badge, Lead synthesis row, Lead synthesis tab, and clickable lead-confirmation.md link
        activeMockReadReport = (inp) => {
          const docs = [
            { id: 'summary', kind: 'summary', fileName: 'review-summary.md', mtimeMs: 1, size: 200 },
            { id: 'lead', kind: 'lead', agent: 'codex', slotId: 'codex', fileName: 'lead-confirmation.md', mtimeMs: 1, size: 180 }
          ];
          const active = inp && inp.kind === 'lead' ? docs[1] : docs[0];
          const content = active.kind === 'summary'
            ? '# Summary\\n\\n- [\`lead-confirmation.md\`](./lead-confirmation.md)\\n'
            : '# Lead Synthesis\\n\\nAuthoritative final verdict.\\n';
          return { ok: true, activeId: active.id, kind: active.kind, fileName: active.fileName, content, truncated: false, docs };
        };
        const leadSettledRun = copy(convergedRun);
        leadSettledRun.revision = 5;
        leadSettledRun.leadReviewer = 'codex';
        delete leadSettledRun.architectureCrossReview;
        leadSettledRun.leadConfirmation = {
          slotId: 'codex',
          agent: 'codex',
          phase: 'confirmed',
          reportPath: '/tmp/cr-reports/sample-app/20261229T010000Z-cross1/lead-confirmation.md',
          confirmedCount: 1,
          rejectedCount: 1,
          downgradedCount: 0,
          summary: 'Single consolidated design verdict ready'
        };
        events['cr.runChanged'](copy(leadSettledRun));
        await tick();
        check(Boolean(q('[data-lead-synthesis-badge="true"]')), 'Confirmed Lead run must show Lead synthesis badge');
        check((q('[data-lead-confirmation="confirmed"]')?.textContent || '').includes('Lead synthesis'), 'Design Lead row must say Lead synthesis');
        q('[data-action="open-summary-doc"], [data-action="open-report"]')?.click();
        await tick();
        await tick();
        check(q('#report-viewer [data-doc-id="lead"]')?.textContent.trim() === '★ Lead synthesis', 'Report Reader Lead tab must say ★ Lead synthesis in Design / Plan mode');
        check(Boolean(q('#report-viewer .md-inline-link-btn[data-kind="lead"]')), 'Markdown link to lead-confirmation.md must render as clickable Lead tab button');

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`

  runPanelInChromium(t, buildScenario(330, 'dark'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(330, 'light'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(264, 'dark'), { width: 264, height: 528 })
})

test('real Chromium Item #132: paired remote host badge, unavailable agent gating, remote scope/design-doc/autofix notes, running mirror, offline banner, and zero overflow at 330px/264px', (t?: ChromiumTestContext) => {
  const buildScenario = (expectedWidth: number, theme: 'dark' | 'light') => `<script>
      const q = sel => document.querySelector(sel), all = sel => [...document.querySelectorAll(sel)];
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) errors.push(msg); };
      const origReq = window.orca.plugin.request;
      window.orca.plugin.request = function(method, input) {
        calls.push({ method, input });
        if (method === 'cr.getScopePreview') {
          const isRemote = fixture.targetRuntime && fixture.targetRuntime.kind === 'paired-remote';
          if (isRemote) {
            const scope = (input && input.scope) || fixture.config.reviewPolicy.reviewScope || 'auto';
            return Promise.resolve({
              requestedMode: scope,
              effectiveMode: scope === 'conversation' ? 'conversation' : 'remote',
              reviewMode: fixture.config.reviewMode || 'code',
              isGit: true,
              uncommittedCount: 0,
              commitCount: 0,
              summary: 'Remote host (remote-win-box) — git scope resolved on remote host at launch',
              scopeToken: 'remote:runtime:env-win-01:' + scope,
              targetRuntime: copy(fixture.targetRuntime),
              remoteCapabilities: copy(fixture.remoteCapabilities)
            });
          }
        }
        if (method === 'cr.validateDesignDoc') {
          const raw = (input && input.path) || '';
          return Promise.resolve({
            ok: true,
            doc: { inputPath: raw, resolvedPath: raw, relPath: raw, name: raw.split('/').pop(), isExternal: false, bytes: 0, lineCount: 0, mtimeMs: Date.now() }
          });
        }
        return origReq(method, input);
      };
      async function scenario() {
        await tick();
        if (${JSON.stringify(theme)} === 'light') {
          hostEvents['theme']?.({ theme: 'light' });
          await tick();
        }
        await tick();

        // 0. Local workspace hides remote host badge
        check(q('#header-remote-badge').hidden === true, 'Local workspace must keep remote host badge hidden');

        // 1. Switch to paired remote Windows host with codex + antigravity installed, claude + devin unavailable
        const remoteRt = {
          kind: 'paired-remote',
          hostId: 'runtime:env-win-01',
          environmentId: 'env-win-01',
          environmentName: 'remote-win-box',
          hostPlatform: 'win32',
          remoteReviewDockInstalled: false
        };
        const remoteCaps = {
          scopePreview: false,
          designDocScan: false,
          patchUndo: false,
          remoteHooksAvailable: false
        };
        fixture.targetRuntime = copy(remoteRt);
        fixture.remoteCapabilities = copy(remoteCaps);
        fixture.focusedWorkspace = {
          workspaceId: 'repo-win-1::D:/sample-app',
          displayName: 'sample-app',
          branch: 'main',
          path: 'D:/sample-app',
          targetRuntime: copy(remoteRt),
          remoteCapabilities: copy(remoteCaps)
        };
        fixture.workspaceProfile = {
          source: 'workspace',
          workspaceKey: 'runtime:env-win-01::D:/sample-app',
          displayName: 'sample-app',
          branch: 'main'
        };
        fixture.catalog.targetHostId = 'runtime:env-win-01';
        fixture.catalog.installedAgents = {
          codex: true,
          antigravity: true,
          claude: false,
          devin: false
        };
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = true;
        fixture.config.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast' };
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        await tick();

        const badge = q('#header-remote-badge');
        check(Boolean(badge && !badge.hidden), 'Paired remote host badge must be visible');
        check((badge.textContent || '').includes('remote-win-box') && (badge.textContent || '').includes('win32'), 'Badge must include host name and platform: ' + badge.textContent);
        check(Boolean(q('[data-agent-card="claude"][data-remote-unavailable="true"]')), 'Unavailable remote agent claude must be marked data-remote-unavailable');
        check(Boolean(q('[data-agent-card="claude"] [data-remote-unavail-badge="true"]')), 'Unavailable remote agent must render Not installed badge');
        check(Boolean(q('[data-remote-unavail-warning="true"]')), 'Selecting unavailable remote agent must render warning');
        check(Boolean(q('[data-remote-undo-note="true"]')), 'Auto-fix enabled on remote must show local undo unavailable note');
        check(Boolean(q('[data-remote-hooks-note="true"]')), 'Fast Codex without remote ReviewDock must show remote hooks note');
        check(Boolean(q('[data-action="run-review"]').disabled), 'Start button must be disabled when an unavailable remote agent is selected');
        check((q('#cr-scope-preview-slot')?.textContent || '').includes('remote-win-box'), 'Scope preview must show honest remote host summary');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (remote idle blocked): ' + document.documentElement.scrollWidth);

        // 2. Replace unavailable claude with installed antigravity -> Start enabled!
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(!q('[data-remote-unavail-warning="true"]'), 'Warning must clear once only remote-installed agents are selected');
        check(!q('[data-action="run-review"]').disabled, 'Start button must be enabled when all selected reviewers are installed on remote host');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (remote idle ready): ' + document.documentElement.scrollWidth);

        // 3. Design / Plan scope on paired remote -> hides local picker, supports remote relative path entry
        fixture.config.reviewPolicy.reviewScope = 'conversation';
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        await tick();
        check(!q('[data-action="toggle-design-picker"]'), 'Paired remote Design scope must hide local candidate picker dropdown button');
        const designInp = q('#cr-design-doc-input');
        check(Boolean(designInp), 'Paired remote Design scope must render relative path input');
        designInp.value = 'docs/plan.md';
        designInp.dispatchEvent(new Event('input', { bubbles: true }));
        designInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await tick();
        await tick();
        check(Boolean(q('[data-design-chip="docs/plan.md"]')), 'Pressing Enter on remote design doc path must attach chip');

        // 4. Launch remote federated review via real run-review button -> shows Remote host tag in running context strip
        q('[data-action="run-review"]').click();
        await tick();
        const remoteRunCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(remoteRunCall), 'Clicking run-review on remote workspace must dispatch cr.runReview');
        const remoteRun = {
          runId: '20261229T050000Z-rem1',
          revision: 2,
          clientRequestId: remoteRunCall ? remoteRunCall.input.clientRequestId : 'req-rem-panel-1',
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 6000,
          reportDir: '/tmp/cr-reports/sample-app/20261229T050000Z-rem1',
          project: 'sample-app',
          workspacePath: 'D:/sample-app',
          workspaceId: 'repo-win-1::D:/sample-app',
          hostId: 'runtime:env-win-01',
          targetRuntime: copy(remoteRt),
          executionMode: 'paired-remote-federated',
          remoteCapabilities: copy(remoteCaps),
          kind: 'worktree',
          branch: 'main',
          focus: 'Verify token flow',
          reviewMode: 'code',
          reviewScope: 'conversation',
          resolvedEffectiveMode: 'conversation',
          resolvedScopeSummary: 'Uncommitted changes (3 files) on main',
          dispatchMode: 'orchestrated',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: false,
          fixWithReviewer: false,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex', 'antigravity'],
          failed: [],
          reportsComplete: false,
          gate: { verdict: 'IN_PROGRESS', reason: 'active', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 0, coverageStatus: 'notApplicable', reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'promptDelivered', liveState: 'working', requested: {}, effective: {}, reportPath: '/tmp/cr-reports/sample-app/20261229T050000Z-rem1/codex-review.md' },
            { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', requested: {}, effective: {}, reportPath: '/tmp/cr-reports/sample-app/20261229T050000Z-rem1/antigravity-review.md' }
          ]
        };
        if (pending['cr.runReview']) pending['cr.runReview'].ok(copy(remoteRun));
        await tick();
        await tick();
        check(Boolean(q('[data-view-card="running"]')), 'Remote federated run must render running view');
        check(Boolean(q('[data-running-remote-tag="true"]')), 'Running context strip must render paired remote host tag');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (remote running): ' + document.documentElement.scrollWidth);

        // 5. Offline paired remote host banner -> renders cleanly and disables Start CTA
        const settledEmpty = copy(remoteRun);
        settledEmpty.revision = 3;
        settledEmpty.completedAt = Date.now();
        settledEmpty.reportsComplete = true;
        settledEmpty.gate = { verdict: 'PASS', reason: 'clean', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 2, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: true };
        settledEmpty.launched.forEach(x => { x.stage = 'reportReady'; x.findings = { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }; });
        events['cr.runChanged'](copy(settledEmpty));
        await tick();
        fixture.remoteError = {
          code: 'offline',
          environmentId: 'env-win-01',
          environmentName: 'remote-win-box',
          message: 'Paired server remote-win-box is offline'
        };
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(Boolean(q('[data-remote-offline-banner="true"]')), 'Offline paired remote host must render actionable banner');
        check((q('[data-remote-offline-banner="true"]').textContent || '').includes('remote-win-box'), 'Offline banner must name the paired host');
        check(Boolean(q('[data-action="run-review"]').disabled), 'Start button must be disabled while paired host is offline');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px (remote offline): ' + document.documentElement.scrollWidth);

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`

  runPanelInChromium(t, buildScenario(330, 'dark'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(330, 'light'), { width: 330, height: 660 })
  runPanelInChromium(t, buildScenario(264, 'dark'), { width: 264, height: 528 })
})

test('real Chromium Item #134: paired remote scopeToken enables Start CTA with non-warn remote scope text and Retry/Continue respect remoteOffline & unavailable reviewer guards', (t?: ChromiumTestContext) => {
  const buildScenario = (expectedWidth: number) => `<script>
      const q = sel => document.querySelector(sel);
      const tick = () => new Promise(r => setTimeout(r, 40));
      const check = (cond, msg) => { if (!cond) errors.push(msg); };
      const origReq = window.orca.plugin.request;
      window.orca.plugin.request = function(method, input) {
        calls.push({ method, input });
        if (method === 'cr.getScopePreview') {
          const isRemote = fixture.targetRuntime && fixture.targetRuntime.kind === 'paired-remote';
          if (isRemote) {
            const scope = (input && input.scope) || fixture.config.reviewPolicy.reviewScope || 'auto';
            const mode = (input && input.mode) || fixture.config.reviewMode || 'code';
            return Promise.resolve({
              scopeToken: 'remote:' + fixture.targetRuntime.hostId + ':' + scope + ':' + mode,
              reviewMode: mode,
              requestedMode: scope,
              effectiveMode: scope === 'conversation' ? 'conversation' : 'remote',
              isGit: true,
              branch: 'main',
              uncommittedCount: 0,
              summary: 'Remote host (remote-win-box) — git scope resolved on remote host at launch',
              isRemoteUnprobed: true,
              workspaceKey: fixture.workspaceProfile.workspaceKey,
              targetWorkspaceId: fixture.focusedWorkspace.workspaceId,
              targetRuntime: copy(fixture.targetRuntime),
              remoteCapabilities: copy(fixture.remoteCapabilities)
            });
          }
        }
        return origReq(method, input);
      };
      async function scenario() {
        await tick();
        const remoteRt = {
          kind: 'paired-remote',
          hostId: 'runtime:env-win-01',
          environmentId: 'env-win-01',
          environmentName: 'remote-win-box',
          hostPlatform: 'win32',
          remoteReviewDockInstalled: true
        };
        const remoteCaps = {
          scopePreview: false,
          designDocScan: false,
          patchUndo: false,
          remoteHooksAvailable: true
        };
        fixture.targetRuntime = copy(remoteRt);
        fixture.remoteCapabilities = copy(remoteCaps);
        fixture.focusedWorkspace = {
          isBotWorkspace: false,
          workspaceId: 'repo-win-1::D:/sample-app',
          name: 'sample-app',
          path: 'D:/sample-app',
          branch: 'main',
          hostId: 'runtime:env-win-01',
          targetRuntime: copy(remoteRt),
          remoteCapabilities: copy(remoteCaps)
        };
        fixture.workspaceProfile = {
          workspaceKey: 'runtime:env-win-01::d:\\\\sample-app',
          displayName: 'sample-app',
          source: 'workspace',
          hasOverride: true,
          focus: ''
        };
        fixture.catalog.installedAgents = { codex: true, antigravity: true, claude: false, devin: false, cursor: false };
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.config.defaultAgent = 'codex';
        fixture.config.reviewPolicy.reviewScope = 'auto';
        fixture.config.reviewPolicy.autoFixAndReReview = true;
        fixture.config.reviewPolicy.fixWithReviewer = false;
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        await tick();

        // 1. Start Review button MUST be enabled when remote scopeToken is returned & reviewers are installed
        const startBtn = q('[data-primary-cta="start-review"]');
        check(Boolean(startBtn), 'Start CTA must exist on paired remote workspace');
        check(startBtn && startBtn.disabled === false, 'Start CTA must be ENABLED when remote cr.getScopePreview returns scopeToken');
        const scopeMeta = q('.v3-scope-meta');
        check(Boolean(scopeMeta) && !scopeMeta.classList.contains('is-warn'), 'Remote scope preview must render without warn class');
        check((scopeMeta && scopeMeta.textContent || '').includes('remote-win-box'), 'Remote scope preview must name the paired host');

        // Click Start CTA -> dispatches cr.runReview with exact remote scopeToken
        startBtn.click();
        await tick();
        const launchCall = calls.filter(c => c.method === 'cr.runReview').at(-1);
        check(Boolean(launchCall && launchCall.input && launchCall.input.expectedScopeToken === 'remote:runtime:env-win-01:auto:code'), 'Clicking Start CTA must send matching expectedScopeToken');
        const activeReqId = (launchCall && launchCall.input && launchCall.input.clientRequestId) || 'req-rem-retry-1';

        // 2. Retry view: unavailable selected reviewer or remoteOffline MUST disable Retry CTA with tooltip
        const retryRun = {
          runId: '20261231T060000Z-rem-retry',
          revision: 2,
          clientRequestId: activeReqId,
          round: 1,
          maxRounds: 3,
          startedAt: Date.now() - 5000,
          completedAt: Date.now(),
          reportDir: '/tmp/cr-reports/sample-app/20261231T060000Z-rem-retry',
          project: 'sample-app',
          workspacePath: 'D:/sample-app',
          workspaceId: 'repo-win-1::D:/sample-app',
          hostId: 'runtime:env-win-01',
          targetRuntime: copy(remoteRt),
          executionMode: 'paired-remote-federated',
          kind: 'worktree',
          branch: 'main',
          focus: '',
          reviewMode: 'code',
          reviewScope: 'auto',
          scopeToken: 'remote:runtime:env-win-01:auto:code',
          dispatchMode: 'orchestrated',
          dispatchSettled: true,
          ownerPid: 1,
          allowPassAtMaxRoundsWithoutMediumOrHigh: true,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          selectionSource: 'configured',
          authorizedSubstitutes: [],
          expected: ['codex', 'antigravity'],
          actual: ['codex'],
          failed: ['antigravity'],
          reportsComplete: false,
          gate: { verdict: 'INCOMPLETE', reason: 'incomplete', high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsedCount: 1, coverageStatus: 'notApplicable', reportsComplete: false, anyBlockedVerdict: false, needsNextRound: false, nextRound: 1, canAutoPass: false },
          launched: [
            { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
            { agent: 'antigravity', status: 'failed', stage: 'cliExited', requested: {}, effective: {}, error: 'Remote timeout' }
          ]
        };
        if (pending['cr.runReview']) pending['cr.runReview'].ok(copy(retryRun));
        await tick();
        await tick();
        check(Boolean(q('[data-view-card="retry"]')), 'INCOMPLETE remote run must render Retry view');
        const retryEnabledBtn = q('[data-action="run-review"]');
        check(Boolean(retryEnabledBtn) && retryEnabledBtn.disabled === false, 'Retry CTA must be enabled when remote host is online & reviewers installed');

        // Select unavailable agent claude -> Retry CTA disables with tooltip
        fixture.config.reviewers = ['codex', 'claude'];
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const retryBlockedBtn = q('[data-action="run-review"]');
        check(Boolean(retryBlockedBtn) && retryBlockedBtn.disabled === true, 'Retry CTA must be disabled when selected reviewer is unavailable on remote host');
        check((retryBlockedBtn && retryBlockedBtn.title || '').includes('claude'), 'Retry CTA disabled tooltip must name unavailable reviewer');

        // 3. Continuable view: unavailable reviewer & remoteOffline MUST disable Continue Fix and Re-review CTAs
        fixture.config.reviewers = ['codex', 'antigravity'];
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        const blockedRun = copy(retryRun);
        blockedRun.runId = '20261231T060100Z-rem-cont';
        blockedRun.previousRunId = retryRun.runId;
        blockedRun.revision = 3;
        blockedRun.failed = [];
        blockedRun.actual = ['codex', 'antigravity'];
        blockedRun.reportsComplete = true;
        blockedRun.canContinueFixAndReReview = true;
        blockedRun.canContinueNextRound = true;
        blockedRun.continueFixEligibility = { eligible: true, nextRound: 2, nextMaxRounds: 4, remainingHigh: 1, remainingMedium: 0 };
        blockedRun.continueNextRoundEligibility = { eligible: true, nextRound: 2, nextMaxRounds: 4 };
        blockedRun.gate = { verdict: 'BLOCKED', reason: 'blockingFindings', high: 1, medium: 0, low: 0, info: 0, blocking: 1, advisory: 0, total: 1, parsedCount: 2, coverageStatus: 'notApplicable', reportsComplete: true, anyBlockedVerdict: true, needsNextRound: true, nextRound: 2, canAutoPass: false };
        blockedRun.launched[1] = { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } };
        events['cr.runChanged'](copy(blockedRun));
        await tick();
        check(q('[data-primary-cta="continue-fix"]')?.disabled === false, 'Continue Fix CTA must be enabled when remote online & reviewers installed');

        // Offline error disables Continue Fix & Re-review
        fixture.remoteError = { code: 'offline', hostId: 'runtime:env-win-01', environmentId: 'env-win-01', environmentName: 'remote-win-box', message: 'Offline' };
        fixture.revision += 1;
        events['cr.stateChanged'](copy(fixture));
        await tick();
        check(q('[data-primary-cta="continue-fix"]')?.disabled === true, 'Continue Fix CTA must be disabled while remote host is offline');
        check(q('[data-action="continue-next-round"]')?.disabled === true, 'Re-review Only CTA must be disabled while remote host is offline');
        check((q('[data-primary-cta="continue-fix"]')?.title || '').includes('remote-win-box'), 'Continue Fix disabled tooltip must explain remote offline');
        check(document.documentElement.scrollWidth <= ${expectedWidth}, 'Zero horizontal overflow at ${expectedWidth}px: ' + document.documentElement.scrollWidth);

        if (errors.length > 0) throw Error(errors.join('|'));
      }
      scenario().then(() => parent.postMessage('通过', '*'), e => parent.postMessage(e.message + ' ' + e.stack, '*'));
    </script>`

  runPanelInChromium(t, buildScenario(330), { width: 330, height: 660 })
})


