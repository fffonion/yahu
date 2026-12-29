import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as providerUsageModule from './providerUsage';
import { orderProviderUsageAccountGroups, providerUsageAccountHasActiveQuotaWall, providerVyceCalls, providerCodexCreditSubtitle, providerCodexMobileResetSubtitle, providerCodexResetSubtitle, sectionHasContent, type ProviderUsageAccountGroup, type ProviderUsageSection } from './providerUsage';

const app = () => readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const providerUsage = () => readFileSync(new URL('./providerUsage.ts', import.meta.url), 'utf8');
const css = () => readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const i18n = () => readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8');
const routes = () => readFileSync(new URL('./hashRoute.ts', import.meta.url), 'utf8');
const backendRoutes = () => readFileSync(new URL('../../src/backend/mod.rs', import.meta.url), 'utf8');

const section = (overrides: Partial<ProviderUsageSection> = {}): ProviderUsageSection => ({
  provider: 'openrouter',
  title: 'OpenRouter',
  description: '',
  rows: [],
  windows: [],
  errors: [],
  ...overrides,
});

describe('provider usage view', () => {
  test('MiniMax daily tokens move to the subtitle without inventing missing usage', () => {
    const dailyTokens = providerUsageModule.minimaxDailyTokens;
    expect(typeof dailyTokens).toBe('function');
    for (const value of ['12.34m', '0']) {
      expect(dailyTokens(section({ provider: 'minimax', rows: [{ label: '日用量', output: value }] }))).toBe(value);
    }
    expect(dailyTokens(section({ provider: 'minimax', rows: [{ label: '日用量', input: '123' }] }))).toBe('123');
    expect(dailyTokens(section({ provider: 'minimax' }))).toBe('');
    expect(dailyTokens(section({ rows: [{ label: '日用量', output: '123' }] }))).toBe('');
    expect(dailyTokens(undefined)).toBe('');
  });

  test('MiniMax table retains only weekly and monthly usage with current and cached labels', () => {
    const usageRows = providerUsageModule.minimaxUsageRows;
    expect(typeof usageRows).toBe('function');
    for (const labels of [['周额度', '月额度'], ['周用量', '月用量']]) {
      const rows = [{ label: '日用量', output: '12.34m' }, { label: labels[0], output: '50.00m' }, { label: labels[1], output: '90.00m' }, { label: 'general' }];
      const original = structuredClone(rows);
      rows.forEach(Object.freeze);
      Object.freeze(rows);
      expect(usageRows(rows)).toEqual([{ label: '周用量', output: '50.00m' }, { label: '月用量', output: '90.00m' }]);
      expect(rows).toEqual(original);
    }
    expect(usageRows([])).toEqual([]);
    expect(usageRows([{ label: '日用量', output: '0' }])).toEqual([]);
  });

  test('MiniMax wires daily subtitle and usage rows without changing quota windows', () => {
    const source = app();
    expect(source).toContain('minimaxDailyTokens(section)');
    expect(source).toContain("...(minimaxDaily ? [tf('usage.today', `${minimaxDaily} token`)] : []),");
    expect(source).toContain("section.provider === 'minimax' ? minimaxUsageRows(section.rows) : orderNewApiUsageRows(section.provider, section.rows)");
    expect(source).toContain("const quotaWindows = section.windows.filter((win) => !win.window.includes('今日'));");
    expect(source).toContain("orderWorkbuddyQuotaWindows(section.provider, section.provider === 'opencode' ? opencodeVisibleQuotaWindows(quotaWindows) : quotaWindows).map(renderWindow)");
  });

  test('empty subtitles reserve the same line box without placeholder copy', () => {
    const emptySubtitleRule = css().match(/\.provider-usage-subline>span:empty::before\{([^}]+)\}/)?.[1] || '';
    expect(emptySubtitleRule).toContain('content:"\\00a0"');
  });

  test('header toolstrip includes the shared mobile-UA fullscreen control', () => {
    const source = app();
    const header = source.split('<header className="chat-header header-no-drawer provider-usage-header">')[1]?.split('</HeaderToolstrip>')[0] || '';
    expect(header).toContain('<FullscreenToolbarButton />');
    expect(source).toContain('function FullscreenToolbarButton()');
    expect(source).toContain('className="icon-btn fullscreen-toolbar-button"');
  });

  test('Vyce AI favicon is enlarged inside its existing clipped frame', () => {
    const styles = css();
    expect(styles).toContain('.provider-usage-brand-icon.brand-vyceai img{transform:scale(1.45)}');
    expect(styles).toContain('background:transparent;overflow:hidden');
    expect(styles).toContain('.provider-usage-brand-icon img{display:block;width:100%;height:100%;object-fit:cover}');
    expect(styles.match(/brand-vyceai img\{/g)?.length).toBe(1);
  });
  test('Zed card displays the API daily spend before the balance', () => {
    const source = app();
    const daily = "...(enabled && ['zed-pro', 'sensenova'].includes(provider.provider) && providerTodayWindow(section) ? [providerTodayLabel(section)] : []),";
    expect(source).toContain(daily);
    expect(source).toContain("tf('usage.today', section.today_cost_display)");
    expect(source.indexOf(daily)).toBeLessThan(source.indexOf("...(balance ? [tf('usage.balance', balance)] : []),"));
    expect(source).toContain("const quotaWindows = section.windows.filter((win) => !win.window.includes('今日'));");
    expect(source).toContain("provider === 'sensenova' || provider === 'zed-pro'");
    expect(source).not.toContain("if (provider === 'sensenova') return description || '';");
  });
  test('SenseNova shares quota groups and displays integer credits beside quota labels', () => {
    expect(app()).toContain("const accountScoped = ['commandcode', 'codex', 'grok', 'opencode', 'zed-pro', 'sensenova', 'workbuddy'].includes(section.provider);");
    expect(app()).toContain('provider-usage-quota-remaining');
    expect(app()).toContain('usage.remainingCredit');
    expect(app()).toContain('usage.grantCredit');
    const format = providerUsageModule.formatProviderCredits;
    expect(typeof format).toBe('function');
    expect(format(1538.254)).toBe('1538');
    expect(format(2191.7372)).toBe('2191');
    expect(format(57989.968)).toBe('57989');
    expect(format(0)).toBe('0');
    expect(format(Number.NaN)).toBe('—');
    expect(format(-1)).toBe('—');
  });


  test('OpenCode hides the Go Plan description even in cached sections', () => {
    expect(app().includes("if (provider === 'opencode') return '';")).toBe(true);
  });

  test('Vyce AI keeps calls in the subtitle and removes the body summary', () => {
    const source = app();
    expect(source).toContain("const calls = provider.provider === 'vyceai' ? providerVyceCalls(section?.description) : '';");
    expect(source).toContain("...(tableOnly && provider.provider !== 'vyceai' ? [providerTodayLabel(section)] : []),");
    expect(source).toContain("...(provider.provider === 'vyceai' && providerTodayWindow(section) ? [providerTodayCost(section)] : []),");
    expect(source).toContain("...(calls ? [`${t('usage.calls')} ${calls}`] : []),");
    expect(source).toContain("const tableOnly = ['agentrouter', 'justwoker', 'hcnsec', 'openrouter', 'deepseek', 'atlascloud', 'vyceai'].includes(section.provider);");
  });

  test('Vyce AI shows the daily-delta subtitle and keeps raw totals out of quota tiles', () => {
    const source = app();
    expect(source).toContain("provider.provider === 'vyceai'");
    expect(source).toContain("section.provider !== 'vyceai'");
    expect(source).toContain("const paidZeroTokenUsage = section?.provider === 'vyceai'");
    expect(source).toContain('!paidZeroTokenUsage && todayUsageIsZero(used)');
  });

  test('Vyce call parsing preserves zero and large counts without period or capture labels', () => {
    expect(providerVyceCalls('余额 **$192.17**；今日调用次数 66 · 采集自 05:41（差值）')).toBe('66');
    expect(providerVyceCalls('余额 **$192.17**；今日调用次数 0 · 采集自 00:00（差值）')).toBe('0');
    expect(providerVyceCalls('调用次数 1,234,567')).toBe('1,234,567');
    expect(providerVyceCalls('余额 **$192.17**；累计调用次数 15417')).toBe('');
    expect(providerVyceCalls('今日调用次数 -1 · 采集自 00:00')).toBe('');
    expect(providerVyceCalls(undefined)).toBe('');
  });

  test('sectionHasContent treats rows, windows, or description as content', () => {
    expect(sectionHasContent(section())).toBe(false);
    expect(sectionHasContent(section({ rows: [{ label: 'm' }] }))).toBe(true);
    expect(sectionHasContent(section({ windows: [{ window: '5h', used: '10%' }] }))).toBe(true);
    expect(sectionHasContent(section({ description: '余额 **$1**' }))).toBe(true);
  });

  test('multi-account provider groups put accounts with any full quota window last', () => {
    const groups: ProviderUsageAccountGroup[] = [
      ['full-week', [{ window: 'full-week 周额度', used: '100%' }]],
      ['available', [{ window: 'available 5h额度', used: '12%' }]],
      ['full-five-hour', [{ window: 'full-five-hour 5h额度', used: '100%' }]],
      ['available-later', [{ window: 'available-later 月额度', used: '3 / 10' }]],
    ];
    expect(orderProviderUsageAccountGroups(groups).map(([account]) => account))
      .toEqual(['available', 'available-later', 'full-week', 'full-five-hour']);
  });

  test('CommandCode treats 99% and 100% as quota walls for refresh protection and ordering', () => {
    const now = 1_800_000_000;
    const groups: ProviderUsageAccountGroup[] = [
      ['commandcode-99', [{ window: 'commandcode-99 月额度', used: '99%' }]],
      ['commandcode-100', [{ window: 'commandcode-100 月额度', used: '100%' }]],
      ['commandcode-available', [{ window: 'commandcode-available 月额度', used: '20%' }]],
    ];
    expect(orderProviderUsageAccountGroups(groups, 99).map(([account]) => account))
      .toEqual(['commandcode-available', 'commandcode-99', 'commandcode-100']);
    expect(providerUsageAccountHasActiveQuotaWall([
      { window: 'commandcode-99 月额度', used: '99%', reset_at: now + 3600 },
    ], now, 99)).toBe(true);
    expect(providerUsageAccountHasActiveQuotaWall([
      { window: 'commandcode-100 月额度', used: '100%', reset_at: now + 3600 },
    ], now, 99)).toBe(true);
  });

  test('multi-account refresh protects active quota walls and refreshes other accounts', () => {
    const now = 1_800_000_000;
    expect(providerUsageAccountHasActiveQuotaWall([
      { window: 'full 周额度', used: '100%', reset_at: now + 3600 },
      { window: 'full 5h额度', used: '12%', reset_at: now + 60 },
    ], now)).toBe(true);
    expect(providerUsageAccountHasActiveQuotaWall([
      { window: 'expired 周额度', used: '100%', reset_at: now - 1 },
    ], now)).toBe(false);
    expect(providerUsageAccountHasActiveQuotaWall([
      { window: 'refreshing 周额度', used: '80%', reset_at: now + 3600 },
    ], now)).toBe(false);
  });
  test('Codex Credit subtitle keeps nonzero balances per account and hides zero', () => {
    expect(providerCodexCreditSubtitle([
      { account: 'zero', balance: 0 },
      { account: 'alpha', balance: 61894.9120765 },
      { account: 'negative', balance: -1 },
      { account: 'invalid', balance: Number.NaN },
      { account: 'infinite', balance: Number.POSITIVE_INFINITY },
      { account: 'beta', balance: 12.5 },
    ])).toBe('alpha：Credit 61894；beta：Credit 12');
    expect(providerCodexCreditSubtitle([{ account: 'tiny', balance: 0.004 }])).toBe('');
    expect(providerCodexCreditSubtitle([{ account: 'zero', balance: 0 }])).toBe('');
    expect(providerCodexCreditSubtitle(undefined)).toBe('');
    expect(sectionHasContent(section({ credits: [{ account: 'alpha', balance: 1 }] }))).toBe(true);
    expect(sectionHasContent(section({ credits: [{ account: 'zero', balance: 0 }] }))).toBe(false);
  });

  test('Codex groups Credit and reset under one account label', () => {
    const credits = [{ account: 'alpha', balance: 12.5 }, { account: 'beta', balance: 0 }, { account: 'credit-only', balance: 1.9 }];
    const description = 'alpha：Reset：2个；到期：2小时后、5天后；beta：Reset：1个；到期：29天后；empty：Reset：0个';
    expect(providerCodexResetSubtitle(description, credits)).toBe('alpha：Credit 12 · 2个重置 2小时后、5天后到期；credit-only：Credit 1；beta：1个重置 29天后到期');
    expect(providerCodexMobileResetSubtitle(description, credits)).toBe('alpha：Credit 12 · 2小时, 5天; credit-only：Credit 1; beta: 29天');
    expect(providerCodexResetSubtitle(undefined, [{ account: 'zero', balance: 0 }])).toBe('');
    expect(providerCodexMobileResetSubtitle('alpha：Reset：1个', [{ account: 'alpha', balance: 1 }])).toBe('alpha：Credit 1');
  });

  test('Codex Credit is in desktop and mobile subtitles without replacing reset details', () => {
    const source = app();
    expect(source).toContain("providerCodexResetSubtitle(section?.description, section?.credits)");
    expect(source).toContain("providerCodexMobileResetSubtitle(section?.description, section?.credits)");
    expect(source).not.toContain('const codexCreditSubtitle =');
    expect(css()).toContain('.provider-usage-provider-card[data-provider-id="codex"] .provider-usage-subline>span{white-space:normal;overflow-wrap:anywhere}');
  });

  test('Codex reset subtitle keeps positive accounts and omits zero-reset accounts', () => {
    expect(providerCodexResetSubtitle('account-a：Reset：1个；到期：28天后；me：Reset：0个'))
      .toBe('account-a：1个重置 28天后到期');
    expect(providerCodexResetSubtitle('account-a：Reset：0个')).toBe('');
    expect(providerCodexResetSubtitle('account-a：Reset：2个；当前可用：1个；到期：2小时后、5天后'))
      .toBe('account-a：2个重置 2小时后、5天后到期');
  });

  test('Codex mobile reset subtitle keeps only account names and reset durations', () => {
    expect(providerCodexMobileResetSubtitle('account-a：Reset：2个；当前可用：1个；到期：16天后、29天后；me：Reset：2个；到期：29天后、30天后'))
      .toBe('account-a: 16天, 29天; me: 29天, 30天');
    expect(providerCodexMobileResetSubtitle('account-a：Reset：0个；me：Reset：1个；到期：2小时后')).toBe('me: 2小时');
  });

  test('Codex card exposes the compact reset subtitle only to mobile layouts', () => {
    const source = app();
    const styles = css();
    expect(source).toContain('providerCodexMobileResetSubtitle');
    expect(source).toContain('provider-usage-subline-full');
    expect(source).toContain('provider-usage-subline-mobile');
    expect(styles).toContain('.provider-usage-subline>span.provider-usage-subline-mobile{display:none}');
    expect(styles).toContain('.provider-usage-subline>span.provider-usage-subline-full{display:none}.provider-usage-subline>span.provider-usage-subline-mobile{display:block}');
  });

  test('provider toggle refreshes only the toggled provider', () => {
    const source = app();
    expect(source).toContain('if (nextEnabled) void loadProviderUsageProvider(provider, true);');
    expect(source).toContain("preferenceSync.change('enabled_providers'");
  });

  test('usage is an independent mode with its own hash route and nav buttons', () => {
    expect(routes()).toContain("| { mode: 'usage' }");
    const source = app();
    expect(source).toContain("type Mode = 'chat' | 'cron' | 'memory' | 'insights' | 'usage'");
    expect(source).toContain("mode === 'usage' && <ProviderUsageMain");
    expect(css()).toContain('.provider-usage-main{');
  });

  test('OpenCode shares CommandCode vertical account strips at every account count', () => {
    expect(css()).not.toContain('[data-provider-id="opencode"]:not(.is-multi-account)');
    expect(css()).toContain('.provider-usage-account-groups{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))');
    expect(css()).toContain('.provider-usage-account-group .provider-usage-windows{display:flex;flex-direction:column');
  });

  test('OpenDesign card connects through the device-authorization routes', () => {
    const source = app();
    expect(source).toContain('function OpenDesignConnect');
    expect(source).toContain("fetch('/provider-auth/opendesign/start'");
    expect(source).toContain("fetch('/provider-auth/opendesign/status'");
    expect(source).toContain("fetch('/provider-auth/opendesign/cancel'");
    expect(source).toContain("provider.provider === 'opendesign' && (!provider.query_ready");
    expect(source).toContain('props.reloadCatalog();');
    expect(source).toContain('reloadCatalog={loadProviderUsageCatalog}');
    expect(i18n()).toContain("'usage.opendesignConnect'");
    expect(css()).toContain('.provider-usage-opendesign-button{');
  });

  test('OpenCode account cards use the shared quota-card corner radius', () => {
    expect(css()).toMatch(/\.provider-usage-provider-card\[data-provider-id="opencode"\] \.provider-usage-account-group\{[^}]*border-radius:var\(--radius-md,10px\)/);
  });

  test('OpenCode renders each account as one card without nested quota boxes', () => {
    expect(css()).toContain('.provider-usage-provider-card[data-provider-id="opencode"] .provider-usage-account-group{border:1px solid');
    expect(css()).toContain('.provider-usage-provider-card[data-provider-id="opencode"] .provider-usage-account-group .provider-usage-window{border:0;border-radius:0;background:transparent');
  });

  test('OpenCode uses double height from three accounts while other providers retain their threshold', () => {
    for (const count of [0, 1, 2]) expect(providerUsageModule.providerUsesMultiAccountLayout('opencode', true, count)).toBe(false);
    for (const count of [3, 4, 5]) expect(providerUsageModule.providerUsesMultiAccountLayout('opencode', true, count)).toBe(true);
    expect(providerUsageModule.providerUsesMultiAccountLayout('opencode', false, 2)).toBe(false);
    expect(providerUsageModule.providerUsesMultiAccountLayout('opencode', false, 5)).toBe(false);
    expect(providerUsageModule.providerUsesMultiAccountLayout('commandcode', true, 3)).toBe(false);
    expect(providerUsageModule.providerUsesMultiAccountLayout('commandcode', true, 4)).toBe(true);
    const source = app();
    expect(source).toContain('const multiAccount = providerUsesMultiAccountLayout(provider.provider, enabled, accountCount);');
    expect(source).toContain("${multiAccount ? 'is-multi-account' : ''}");
  });

  test('view renders independent provider cards with switches, refresh buttons, progress bars, and error notes', () => {
    const source = app();
    expect(source).toContain('function ProviderUsageMain');
    expect(source).toContain('provider-usage-provider-card insight-card');
    expect(source).toContain('provider-usage-brand-icon');
    expect(source).toContain('providerBrandFavicon');
    expect(source).not.toContain('providerBrandMark');
    expect(source).toContain('provider-usage-context-menu');
    expect(source).not.toContain('onContextMenu={(event) => openProviderMenu(event, provider)}');
    expect(source).toContain('provider-usage-menu-trigger');
    expect(source).toContain('<MoreVertical />');
    expect(source).toContain('onPointerDown={(event) => startProviderPointer(event, provider.provider)}');
    expect(source).toContain('provider-usage-drag-placeholder');
    expect(source).toContain('providerDragRef');
    expect(source).toContain('event.dataTransfer.effectAllowed = \'move\'');
    expect(source).toContain('finishProviderDrag(providerDragRef.current?.provider || draggedProvider, provider.provider)');
    expect(css()).toContain('.provider-usage-provider-card.is-dragging');
    expect(css()).toContain('.provider-usage-provider-card.is-touch-dragging{pointer-events:none}');
    expect(css()).not.toContain('.provider-usage-provider-card.is-dragging{opacity:.58;pointer-events:none');
    expect(css()).toContain(".provider-usage-provider-card.is-drag-over::before{content:'';position:absolute;left:10px;right:10px;top:-8.5px;height:3px;border-radius:2px;background:var(--accent);pointer-events:none}");
    expect(css()).toContain('.provider-usage-provider-card.is-drag-over{position:relative;overflow:clip;overflow-clip-margin:12px}');
    expect(css()).not.toContain('inset 0 3px 0 var(--accent)');
    expect(source).toContain('rowTone(row.label)');
    expect(css()).toContain('.provider-usage-row.tone-0');
    expect(css()).toContain('.provider-usage-status-dot.is-off');
    expect(source).toContain('provider-usage-context-toggle');
    expect(source).toContain('function ProviderUsageSectionView');
    expect(source).toContain('role="progressbar"');
    expect(source).toContain('providerResetDurationText');
    expect(source).toContain('provider-usage-table');
    expect(source).toContain('ProviderUsageSkeleton');
    expect(source).not.toContain('每张卡独立查询');
    expect(source).toContain('className="provider-usage-errors"');
    expect(source).toContain('refreshProvider');
    expect(source).toContain('refreshAll');
    expect(source).toContain('loading && accountCount <= 1 ? <ProviderUsageSkeleton /> : <>');
    expect(source).toContain('{section && <ProviderUsageSectionView section={section} loading={loading} />}');
    expect(source).toContain('providerUsageAccountHasActiveQuotaWall(windows, Date.now() / 1000, quotaWallPercent)');
    expect(source).toContain('ProviderUsageAccountSkeleton');
    expect(source).toContain("const refreshing = loading && (section.provider === 'codex' || !providerUsageAccountHasActiveQuotaWall(windows, Date.now() / 1000, quotaWallPercent));");
    expect(source).not.toContain("'\\\\u00a0'");
    expect(css()).toContain('.header-toolstrip-with-leading>.header-theme-control>.mobile-header-settings-btn{border-radius:0 var(--radius-md) var(--radius-md) 0}');
    expect(source).toContain('usagePercentTone');
    expect(source).toContain('progressPercent !== null &&');
    expect(source).not.toContain('const ageLabel = updatedAgo(section?.captured_at)');
    expect(source).not.toContain("t('usage.updated')");
    expect(source).toContain('integerPercentText(win.used)');
    expect(source).not.toContain('isMimoPlan');
    expect(source).toContain('const stale = Boolean(enabled && section?.captured_at');
    expect(source).toContain("t('usage.title')");
    expect(source).toContain('function integerPercentText');
    expect(source).not.toContain('updatedAgo(props.payload?.fetched_at)');
    expect(source).not.toContain('props.payload?.fetched_at && Date.now()');
    expect(source).toContain('nav-usage');
    expect(source).toContain("setNavMode('usage', true)");
    expect(source).toContain('ChartNoAxesColumnIncreasing');
    expect(source).not.toContain('Coins');
    expect(source).toContain('is-multi-account');
    expect(source).toContain('orderProviderUsageAccountGroups');
    expect(source).toContain('const accountCount = new Set');
    expect(source).toContain('const multiAccount = providerUsesMultiAccountLayout(provider.provider, enabled, accountCount);');
    expect(source).toContain("['commandcode', 'codex', 'grok', 'opencode', 'zed-pro', 'sensenova', 'workbuddy'].includes(section.provider)");
    expect(providerUsage()).toContain("hasQuotaWall: windows.some");
    expect(source).toContain("preferenceSync.change('provider_order'");
    expect(source).toContain('onDragStart');
    expect(source).toContain('onDrop');
    expect(source).toContain('PROVIDER_USAGE_AUTO_REFRESH_SECONDS');
    expect(source).toContain('PROVIDER_USAGE_AUTO_REFRESH_KEY');
    expect(source).toContain('PROVIDER_USAGE_AUTO_REFRESH_INTERVAL_MS');
    expect(source).toContain('toggleProviderAutoRefresh');
    expect(source).toContain('is-auto-refreshing');
    expect(source).toContain('captured_at');
    expect(source).toContain("windows.filter((win) => providerAccountWindowParts(win.window)?.[1] !== '5h额度')");
    expect(source).toContain('providerBalanceText');
    expect(css()).toContain('grid-template-columns:repeat(3,minmax(0,1fr))');
    expect(css()).toContain('--provider-usage-card-height:250px');
    expect(css()).toContain('height:var(--provider-usage-card-height);min-height:var(--provider-usage-card-height);max-height:var(--provider-usage-card-height)');
    expect(css()).toContain('.provider-usage-provider-card.is-multi-account');
    expect(css()).toContain('.provider-usage-progress.is-medium span');
    expect(css()).toContain('.provider-usage-window-skeleton');
    expect(css()).toContain('.provider-usage-account-group.is-loading');
    expect(css()).toContain('.provider-usage-title-wrap{display:flex;align-items:flex-start');
    expect(css()).toContain('.provider-usage-brand-icon{width:22px;height:22px;flex:0 0 22px;display:grid;place-items:center;margin-top:0!important;border:0');
    expect(css()).toContain('.provider-usage-provider-card.is-auto-refreshing::before');
    expect(css()).toContain('provider-usage-auto-refresh-edge 7.6s linear infinite');
    expect(css()).toContain('.provider-usage-title-row{display:flex;align-items:center;justify-content:space-between');
  });

  test('Grok refreshes the cached icon when switching to its current brand', () => {
    expect(app()).toContain("if (provider === 'grok') return '/provider-icons/grok?v=2';");
    expect(app()).toContain("if (provider === 'opendesign') return '/provider-icons/opendesign?v=2';");
  });

  test('AgentRouter uses the compact today-and-balance subtitle path', () => {
    const source = app();
    expect(source).toContain("const tableOnly = provider.provider === 'agentrouter'");
    expect(source).toContain("return `/provider-icons/${encodeURIComponent(provider)}`;");
    expect(source).not.toContain('https://www.google.com/s2/favicons');
    expect(source).toContain("const description = tableOnly || stepFunUsage ? '' : providerDescriptionText(section.description, section.provider)");
    expect(source).toContain("provider.provider === 'stepfun'");
    expect(backendRoutes()).toContain('.route("/provider-icons/agentrouter.png", get(agentrouter_logo))');
    expect(backendRoutes()).toContain('.route("/provider-icons/{provider}", get(provider_icon))');
    expect(source).toContain("quotaWindows.length > 0 && !['agentrouter', 'justwoker', 'hcnsec', 'openrouter', 'deepseek', 'atlascloud'].includes(section.provider)");
    expect(source).not.toContain("provider-usage-agentrouter-desc");
  });

  test('New API model rows sort by token usage descending for all variants', () => {
    expect(typeof providerUsageModule.orderNewApiUsageRows).toBe('function');
    const rows = [
      { label: 'a-expensive', input: '5', output: '999', cost_or_pct: '$100.00' },
      { label: 'z-high-usage', input: '2,000', output: '1', cost_or_pct: '$0.01' },
      { label: 'b-middle', input: '999', output: '200', cost_or_pct: '$1.00' },
      { label: 'c-equal', input: '999', output: '2', cost_or_pct: '$2.00' },
      { label: 'zero', input: '0' },
      { label: 'missing', input: null },
      { label: 'invalid', input: 'NaN' },
      { label: 'infinite', input: 'Infinity' },
    ];
    const originalOrder = rows.map(row => row.label);
    Object.freeze(rows);
    for (const provider of ['agentrouter', 'justwoker', 'hcnsec']) {
      expect(providerUsageModule.orderNewApiUsageRows(provider, rows).map(row => row.label)).toEqual([
        'z-high-usage', 'b-middle', 'c-equal', 'a-expensive', 'zero', 'missing', 'invalid', 'infinite',
      ]);
      expect(rows.map(row => row.label)).toEqual(originalOrder);
      expect(providerUsageModule.orderNewApiUsageRows(provider, [])).toEqual([]);
    }
  });

  test('New API row sorting leaves other providers unchanged and is used for cached rows', () => {
    const rows = [{ label: 'first', input: '1' }, { label: 'second', input: '100' }];
    for (const provider of ['vyceai', 'codex', 'openrouter', 'deepseek', 'minimax']) {
      expect(providerUsageModule.orderNewApiUsageRows(provider, rows)).toBe(rows);
    }
    expect(app()).toContain('orderNewApiUsageRows(section.provider, section.rows)');
  });

  test('hcnsec shares the compact New API usage monitor layout', () => {
    const source = app();
    expect(source).toContain("provider.provider === 'hcnsec'");
    expect(source).toContain("'agentrouter', 'justwoker', 'hcnsec', 'openrouter'");
  });

  test('JustWoker shares the New API compact usage layout', () => {
    const source = app();
    expect(source).toContain("provider.provider === 'justwoker'");
    expect(source).toContain("'agentrouter', 'justwoker', 'hcnsec', 'openrouter'");
  });

  test('mobile provider long press owns pointer movement and auto-scrolls at screen edges', () => {
    const source = app();
    expect(source).toContain('const providerUsageBodyRef = useRef<HTMLElement | null>(null);');
    expect(source).toContain('targetElement.setPointerCapture(event.pointerId)');
    expect(source).toContain("targetElement.style.touchAction = 'none'");
    expect(source).toContain('scrollProviderByFinger(event.clientY - press.startY, press.scrollContent)');
    expect(source).toContain('window.requestAnimationFrame(runProviderAutoScroll)');
    expect(source).toContain('element.scrollTop + delta');
    expect(source).toContain('updateProviderDragTarget(press.lastX, press.lastY, press.provider)');
    const styles = css();
    const panYIndex = styles.lastIndexOf('.provider-usage-provider-card{touch-action:pan-y;user-select:none}');
    const mobileNoneIndex = styles.lastIndexOf('@media (max-width:760px){.provider-usage-provider-card{touch-action:none}}');
    expect(panYIndex).toBeGreaterThanOrEqual(0);
    expect(mobileNoneIndex).toBeGreaterThan(panYIndex);
  });

  test('frontend loads the catalog first and refreshes providers concurrently', () => {
    const source = app();
    expect(source).toContain("fetch('/provider-usage'");
    expect(source).toContain("new URLSearchParams({ provider })");
    expect(source).toContain("params.set('refresh', 'true')");
    expect(source).toContain('await Promise.all(providers.map((provider) => loadProviderUsageProvider(provider, true)))');
    expect(source).toContain('function todayUsageIsZero');
    expect(source).not.toContain("t('usage.noData')");
    expect(source).not.toContain("t('usage.noWindowData')");
    expect(backendRoutes()).toContain('.route("/provider-usage", get(provider_usage_handler))');
  });

  test('WorkBuddy places exhausted credit-pack cards after available packs in both layouts', () => {
    const packs = [
      { window: '个人体验版', used: '500 / 500', reset: '明天' },
      { window: '个人版拉新权益包', used: '763.32 / 1500', reset: '后天' },
      { window: '个人版国内运营裂变包', used: '0 / 100', reset: '下周' },
      { window: '未知权益包', used: null, reset: '-' },
      { window: '恰好未满', used: '99.99%', reset: '-' },
      { window: '另一张已用完', used: '100%', reset: '-' },
    ];
    expect(providerUsageModule.orderWorkbuddyQuotaWindows('workbuddy', packs).map((win) => win.window)).toEqual([
      '个人版拉新权益包', '个人版国内运营裂变包', '未知权益包', '恰好未满', '个人体验版', '另一张已用完',
    ]);
    expect(packs[0]?.window).toBe('个人体验版');
    expect(providerUsageModule.orderWorkbuddyQuotaWindows('codex', packs)).toBe(packs);
    const source = app();
    expect(source).toContain("orderWorkbuddyQuotaWindows(section.provider, visibleWindows).map(renderWindow)");
    expect(source).toContain("orderWorkbuddyQuotaWindows(section.provider, section.provider === 'opencode' ? opencodeVisibleQuotaWindows(quotaWindows) : quotaWindows).map(renderWindow)");
  });

  test('mobile WorkBuddy is capped at the shared standard card height', () => {
    expect(css()).toContain('max-height:none!important;align-self:start}\n  .provider-usage-card.provider-usage-provider-card[data-provider-id="workbuddy"]{max-height:var(--provider-usage-card-height)!important}');
    expect(css()).toContain('.provider-usage-card-content{min-height:0;flex:1 1 auto;overflow-y:auto;');
    expect(css()).toContain('.provider-usage-card-head{flex:0 0 auto;');
    expect(css()).toContain('.provider-usage-provider-card[data-provider-id="workbuddy"] .provider-usage-card-content{touch-action:none}');
    expect(app()).toContain("getComputedStyle(scrollContent).touchAction === 'none'");
  });

  test('WorkBuddy displays available credits and the Shanghai-day Credits line without a cumulative used total', () => {
    const source = app();
    expect(source).toContain('section?.available_credits');
    expect(source).toContain("tf('usage.workbuddyAvailable', tf('usage.workbuddyCreditAmount', workbuddyNumber.format(workbuddyAvailable)))");
    expect(source).toContain("section?.windows.find((window) => window.window === '今日积分用量')");
    expect(source).toContain("tf('usage.today', tf('usage.workbuddyCreditAmount', workbuddyNumber.format(Number.parseFloat(workbuddyToday))))");
    expect(source).toContain("tf('usage.workbuddyCreditAmount', remaining)");
    expect(providerUsageModule.workbuddyRemainingCredits('21.75 / 100')).toBe('78.25');
    expect(providerUsageModule.workbuddyRemainingCredits('100 / 100')).toBe('0');
    expect(providerUsageModule.workbuddyRemainingCredits(null)).toBe('—');
  });

  test('WorkBuddy credit packs group per account and drive the progress bar', () => {
    const source = app();
    expect(source).toContain("if (provider === 'workbuddy') {");
    expect(source).toContain("const credit = window.match(/^(.*) · ([^·]+)$/);");
    expect(source).toContain("'sensenova', 'workbuddy'].includes(section.provider)");
    // "0.83 / 500" must stay parseable as a used/limit pair.
    expect(providerUsageModule.providerUsagePercent('0.83 / 500')).toBeCloseTo(0.166, 3);
    expect(providerUsageModule.providerUsagePercent('0 / 1500')).toBe(0);
  });

  test('mobile usage rows keep card order and short quota labels without desktop chrome', () => {
    expect(providerUsageModule.providerQuotaShortLabel('5h额度')).toBe('5h');
    expect(providerUsageModule.providerQuotaShortLabel('mayo 周额度')).toBe('1w');
    expect(providerUsageModule.providerQuotaShortLabel('通用积分池 月额度')).toBe('1mo');
    expect(providerUsageModule.providerQuotaShortLabel('Buddy AI个人国内运营裂变包')).toBe('');
    const now = 1_700_000_000;
    expect(providerUsageModule.providerQuotaResetLabel(now + 12 * 60, now)).toBe('12m');
    expect(providerUsageModule.providerQuotaResetLabel(now + 2 * 3600, now)).toBe('2h');
    expect(providerUsageModule.providerQuotaResetLabel(now + 15 * 86400, now)).toBe('15d');
    expect(providerUsageModule.providerQuotaResetLabel(now + 90 * 60, now)).toBe('2h');
    expect(providerUsageModule.providerQuotaResetLabel(now + 24 * 3600, now)).toBe('1d');
    expect(providerUsageModule.providerQuotaResetLabel(null, now)).toBe('');
    expect(providerUsageModule.providerQuotaPacePercent('acct 5h额度', now + 2 * 3600, now)).toBe(60);
    expect(providerUsageModule.providerQuotaPacePercent('周额度', now + 86400, now)).toBeCloseTo(600 / 7, 5);
    expect(providerUsageModule.providerQuotaPacePercent('通用积分池 月额度', now + 15 * 86400, now)).toBe(50);
    expect(providerUsageModule.providerQuotaPacePercent('5h额度', now + 5 * 3600, now)).toBe(0);
    expect(providerUsageModule.providerQuotaPacePercent('Buddy AI个人国内运营裂变包', now + 3600, now)).toBeNull();
    expect(providerUsageModule.providerQuotaPacePercent('5h额度', null, now)).toBeNull();
    expect(providerUsageModule.providerQuotaPacePercent('周额度', now - 1, now)).toBeNull();
    expect(providerUsageModule.providerQuotaPacePercent('月额度', now + 31 * 86400, now)).toBeNull();
    const windows = [
      { window: '5h额度', used: '91%' },
      { window: '周额度', used: '20%' },
      { window: '月额度', used: '40%' },
      { window: '今日用量', used: '$1' },
    ];
    expect(providerUsageModule.providerUsageDisplayWindows('opencode', windows).map((win) => win.window)).toEqual(['5h额度', '月额度']);
    expect(providerUsageModule.providerUsageDisplayWindows('antigravity', windows).map((win) => win.window)).toEqual(['5h额度', '周额度', '月额度']);
    expect(providerUsageModule.providerUsageDisplayWindows('openrouter', windows)).toEqual([]);
    expect(providerUsageModule.providerUsageDisplayWindows('commandcode', [
      { window: 'b 5h额度', used: '10%' },
      { window: 'b 周额度', used: '20%' },
      { window: 'a 月额度', used: '30%' },
    ]).map((win) => win.window)).toEqual(['b 周额度', 'a 月额度']);
    const source = app();
    expect(source).toContain('className="provider-usage-mobile-row"');
    expect(source).toContain('{index === 0 ? <button type="button" className="provider-usage-mobile-menu"');
    expect(source).toContain('<span className="provider-usage-mobile-menu" aria-hidden="true" />');
    expect(source).toContain('providerUsageDisplayWindows(');
    expect(source).toContain('providerQuotaResetLabel(');
    expect(source).toContain('providerQuotaPacePercent(');
    expect(source).toContain('<i className="provider-usage-pace" style={{ left: `${pace}%` }} aria-hidden="true" />');
    expect(source).not.toContain('provider-usage-pace-label');
    expect(source).toContain('className="provider-usage-card-head"');
    expect(source).toContain('usagePercentTone(progress)');
    const styles = css();
    expect(styles).toContain('.provider-usage-mobile-row{display:none}');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-mobile-row{display:flex');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-provider-card>.provider-usage-card-head');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-mobile-bar.is-quota{grid-template-columns:22px 3ch minmax(0,1fr) 3ch}');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-pace{position:absolute;top:0;bottom:0;width:1px;margin-left:-.5px;background:#fff;opacity:.8;pointer-events:none;z-index:1}');
    expect(styles).toContain(':root[data-theme="hermes-light"] .provider-usage-pace,:root[data-theme="vscode-light-plus"] .provider-usage-pace,:root[data-theme="catppuccin-latte"] .provider-usage-pace,:root[data-theme="codex-light"] .provider-usage-pace,:root[data-theme="claude-code-light"] .provider-usage-pace{background:#6a6a6a}');
    expect(styles).not.toMatch(/@media \(max-width:760px\)\{\s*\.provider-usage-mobile-row\{display:flex/);
  });

  test('mobile balance providers sit below quota bars as icon and amount, three per row, without drag', () => {
    expect(providerUsageModule.providerUsageMobileBalanceOnly('workbuddy')).toBe(true);
    expect(providerUsageModule.providerUsageMobileBalanceOnly('openrouter')).toBe(true);
    expect(providerUsageModule.providerUsageMobileBalanceOnly('agentrouter')).toBe(true);
    expect(providerUsageModule.providerUsageMobileBalanceOnly('codex')).toBe(false);
    expect(providerUsageModule.providerUsageMobileBalanceOnly('opencode')).toBe(false);
    expect(providerUsageModule.providerUsageMobileBalanceOnly('commandcode')).toBe(false);
    expect(providerUsageModule.providerUsageMobileBalanceLabel('workbuddy', { available_credits: 2488.4 })).toBe('2488.4');
    expect(providerUsageModule.providerUsageMobileBalanceLabel('openrouter', { description: '余额 **$11.12**；今日用量' })).toBe('$11.12');
    expect(providerUsageModule.providerUsageMobileBalanceLabel('deepseek', { description: '余额 **¥44.25**' })).toBe('¥44.25');
    expect(providerUsageModule.providerUsageMobileBalanceLabel('mimo', { description: 'MiMo Pro · 续费' })).toBe('');
    const source = app();
    expect(source).toContain('className="provider-usage-mobile-balances"');
    expect(source).toContain("data-mobile-kind={providerUsageMobileBalanceOnly(provider.provider) ? 'balance' : 'quota'}");
    const balanceBlock = source.slice(source.indexOf('provider-usage-mobile-balances'), source.indexOf('provider-usage-context-menu'));
    expect(balanceBlock).not.toContain('draggable');
    expect(balanceBlock).not.toContain('startProviderPointer');
    expect(balanceBlock).not.toContain('provider-usage-progress');
    const styles = css();
    expect(styles).toContain('.provider-usage-mobile-balances{display:none}');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-provider-card[data-mobile-kind="balance"]{display:none!important}');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-provider-card.is-disabled[data-mobile-kind="quota"]{display:none!important}');
    expect(styles).toContain('.provider-usage-main.is-list .provider-usage-mobile-balances{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))');
    expect(source).toContain('providerUsageMobileBalanceOnly(provider.provider) && props.enabled[provider.provider]');
    expect(source).toContain('className={`icon-btn provider-usage-view-toggle${listView ? \' is-active\' : \'\'}`}');
    expect(source).toContain('aria-pressed={listView}');
    expect(source).toContain("localStorage.getItem('yahu-provider-usage-view')");
    expect(i18n()).toContain("'usage.listView'");
    expect(i18n()).toContain("'usage.cardView'");
  });

  test('i18n covers the usage nav and empty/error strings', () => {
    const strings = i18n();
    expect(strings).toContain("'nav.usage'");
    expect(strings).toContain("'usage.empty'");
    expect(strings).toContain("'usage.unavailable'");
    expect(strings).toContain("'usage.refreshAria'");
    expect(strings).toContain("'usage.refreshAllAria'");
    expect(strings).not.toContain('运营商');
  });
});
