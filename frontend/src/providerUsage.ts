export type ProviderUsageRow = {
  label: string;
  hit_rate?: string | null;
  input?: string | null;
  output?: string | null;
  cost_or_pct?: string | null;
};

export type ProviderUsageWindow = {
  window: string;
  used?: string | null;
  reset?: string | null;
  reset_at?: number | null;
};

export type ProviderUsageCredit = { account: string; balance: number };

export type SenseNovaPool = {
  name: string;
  grant_balance: number | null;
  nearest_grant_expiry: number | null;
  nearest_grant_expiring_balance: number | null;
  quotas: { window: string; limit: number; used: number; remaining: number }[];
};

export function formatProviderCredits(value: number): string {
  return Number.isFinite(value) && value >= 0
    ? new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 0 }).format(Math.trunc(value))
    : '—';
}

export type ProviderUsageSection = {
  provider: string;
  title: string;
  description: string;
  today_cost_display?: string;
  available_credits?: number;
  captured_at?: number;
  credits?: ProviderUsageCredit[];
  pools?: SenseNovaPool[];
  daily?: { account: string; used: number; observed_since: number }[];
  rows: ProviderUsageRow[];
  windows: ProviderUsageWindow[];
  errors: string[];
};

export interface ProviderUsageProvider {
  provider: string;
  title: string;
  configured: boolean;
  query_ready: boolean;
  credential_hint: string;
  setup_hint: string;
}

export interface ProviderUsagePayload {
  fetched_at: number;
  providers: ProviderUsageProvider[];
  sections: ProviderUsageSection[];
}

export function providerUsesMultiAccountLayout(provider: string, enabled: boolean, count: number): boolean {
  return enabled && count >= (provider === 'opencode' ? 3 : 4);
}

export type ProviderUsageAccountGroup = [account: string, windows: ProviderUsageWindow[]];

export function providerUsagePercent(value: string | null | undefined): number | null {
  const match = value?.match(/(-?\d+(?:\.\d+)?)\s*%/);
  if (match) {
    const percent = Number(match[1]);
    return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
  }
  const ratio = value?.match(/([\d,.]+)\s*\/\s*([\d,.]+)/);
  if (!ratio) return null;
  const used = Number(ratio[1].replace(/,/g, ''));
  const limit = Number(ratio[2].replace(/,/g, ''));
  return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? Math.max(0, Math.min(100, used / limit * 100)) : null;
}

export const workbuddyNumber = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });

export function workbuddyRemainingCredits(value: string | null | undefined): string {
  const parts = value?.match(/^(\d+(?:\.\d+)?) \/ (\d+(?:\.\d+)?)$/);
  return parts ? workbuddyNumber.format(Math.max(0, Number(parts[2]) - Number(parts[1]))) : '—';
}

export function orderWorkbuddyQuotaWindows(provider: string, windows: ProviderUsageWindow[]): ProviderUsageWindow[] {
  if (provider !== 'workbuddy') return windows;
  const available: ProviderUsageWindow[] = [];
  const exhausted: ProviderUsageWindow[] = [];
  for (const window of windows) {
    ((providerUsagePercent(window.used) ?? -1) >= 100 ? exhausted : available).push(window);
  }
  return [...available, ...exhausted];
}

export function opencodeVisibleQuotaWindows(windows: ProviderUsageWindow[]): ProviderUsageWindow[] {
  const period = (window: ProviderUsageWindow) => window.window.match(/(?:^| )(5h额度|周额度|月额度)$/)?.[1];
  const five = windows.find(window => period(window) === '5h额度');
  const week = windows.find(window => period(window) === '周额度');
  // Equal or unknown percentages prefer the weekly window.
  const short = five && week
    ? (providerUsagePercent(five.used) ?? -1) > (providerUsagePercent(week.used) ?? -1) ? five : week
    : five || week;
  return [...(short ? [short] : []), ...windows.filter(window => period(window) === '月额度')];
}

export function providerUsageAccountHasActiveQuotaWall(
  windows: ProviderUsageWindow[],
  now = Date.now() / 1000,
  quotaWallPercent = 100,
): boolean {
  return windows.some((window) => {
    const percent = providerUsagePercent(window.used);
    return percent !== null && percent >= quotaWallPercent && typeof window.reset_at === 'number' && window.reset_at > now;
  });
}

export function orderProviderUsageAccountGroups(groups: ProviderUsageAccountGroup[], quotaWallPercent = 100): ProviderUsageAccountGroup[] {
  return groups
    .map(([account, windows], index) => ({
      account,
      windows,
      index,
      hasQuotaWall: windows.some((window) => (providerUsagePercent(window.used) ?? -1) >= quotaWallPercent),
    }))
    .sort((left, right) => Number(left.hasQuotaWall) - Number(right.hasQuotaWall) || left.index - right.index)
    .map(({ account, windows }) => [account, windows]);
}

export function orderNewApiUsageRows(provider: string, rows: ProviderUsageRow[]): ProviderUsageRow[] {
  if (!['agentrouter', 'justwoker', 'hcnsec'].includes(provider)) return rows;
  const tokenUsage = (row: ProviderUsageRow) => {
    const value = Number((row.input || '').replace(/,/g, ''));
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  return [...rows].sort((left, right) => tokenUsage(right) - tokenUsage(left));
}

export function minimaxDailyTokens(section: ProviderUsageSection | undefined): string {
  if (section?.provider !== 'minimax') return '';
  const daily = section.rows.find((row) => row.label === '日用量');
  return daily?.output || daily?.input || '';
}

export function minimaxUsageRows(rows: ProviderUsageRow[]): ProviderUsageRow[] {
  return rows
    .filter((row) => ['周额度', '月额度', '周用量', '月用量'].includes(row.label))
    .map((row) => ({ ...row, label: row.label.replace('额度', '用量') }));
}

export function providerVyceCalls(description: string | undefined): string {
  return description?.match(/(?:^|[；;])\s*(?:今日)?调用次数\s+(\d[\d,]*)(?=\s*(?:·|$))/)?.[1] || '';
}

function codexCreditEntries(credits: ProviderUsageCredit[] | undefined): [string, string][] {
  const positive = (credits || []).filter((credit) => Number.isFinite(credit.balance) && Math.trunc(credit.balance) > 0);
  if (!positive.length) return [];
  const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, useGrouping: false });
  return positive.map(({ account, balance }) => [account, `Credit ${formatter.format(Math.trunc(balance))}`]);
}

export function providerCodexCreditSubtitle(credits: ProviderUsageCredit[] | undefined): string {
  return codexCreditEntries(credits).map(([account, detail]) => `${account}：${detail}`).join('；');
}

export function sectionHasContent(section: ProviderUsageSection): boolean {
  return section.rows.length > 0 || section.windows.length > 0 || section.description.length > 0
    || Boolean(section.credits?.some((credit) => Number.isFinite(credit.balance) && credit.balance > 0));
}

type CodexResetEntry = { account: string; count: number; expiry: string };

function codexResetEntries(description: string | undefined): CodexResetEntry[] {
  const text = (description || '').trim();
  if (!text) return [];
  const pattern = /([^；]+)：Reset：(\d+)个(?:；当前可用：\d+个)?(?:；到期：([^；]+))?/g;
  return Array.from(text.matchAll(pattern), (match) => ({
    account: match[1].trim(),
    count: Number(match[2]),
    expiry: match[3]?.trim() || '',
  })).filter((entry) => Number.isFinite(entry.count));
}

function codexResetDurations(expiry: string): string[] {
  return expiry.split(/[、,，]/)
    .map((value) => value.trim().replace(/后$/, ''))
    .filter(Boolean);
}

function codexAccountSubtitle(description: string | undefined, credits: ProviderUsageCredit[] | undefined, mobile: boolean): string {
  const groups = new Map<string, string[]>();
  for (const [account, detail] of codexCreditEntries(credits)) groups.set(account, [detail]);
  for (const entry of codexResetEntries(description)) {
    if (entry.count <= 0) continue;
    const detail = mobile ? codexResetDurations(entry.expiry).join(', ')
      : `${entry.count}个重置${entry.expiry ? ` ${entry.expiry}到期` : ''}`;
    if (detail) groups.set(entry.account, [...(groups.get(entry.account) || []), detail]);
  }
  return [...groups].map(([account, details]) =>
    `${account}${mobile && !details[0].startsWith('Credit ') ? ': ' : '：'}${details.join(' · ')}`
  ).join(mobile ? '; ' : '；');
}

export function providerCodexResetSubtitle(description: string | undefined, credits?: ProviderUsageCredit[]): string {
  return codexAccountSubtitle(description, credits, false);
}

export function providerCodexMobileResetSubtitle(description: string | undefined, credits?: ProviderUsageCredit[]): string {
  return codexAccountSubtitle(description, credits, true);
}

const PROVIDER_USAGE_TABLE_ONLY = new Set(['agentrouter', 'justwoker', 'hcnsec', 'openrouter', 'deepseek', 'atlascloud', 'vyceai']);
const PROVIDER_USAGE_ACCOUNT_SCOPED = new Set(['commandcode', 'codex', 'grok', 'opencode', 'zed-pro', 'sensenova', 'workbuddy']);

export function providerQuotaShortLabel(window: string): string {
  if (/(?:^| )5h额度$/.test(window)) return '5h';
  if (/(?:^| )周额度$/.test(window)) return '1w';
  if (/(?:^| )月额度$/.test(window)) return '1mo';
  return '';
}

export function providerQuotaResetLabel(resetAt: number | null | undefined, nowSeconds: number): string {
  if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) return '';
  const seconds = Math.max(0, resetAt - nowSeconds);
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(seconds / 3600);
  if (hours < 24) return `${hours}h`;
  return `${Math.ceil(seconds / 86400)}d`;
}

function providerQuotaPeriodSeconds(window: string): number | null {
  if (/(?:^| )5h额度$/.test(window)) return 5 * 3600;
  if (/(?:^| )周额度$/.test(window)) return 7 * 86400;
  if (/(?:^| )月额度$/.test(window)) return 30 * 86400;
  return null;
}

export function providerQuotaPacePercent(window: string, resetAt: number | null | undefined, nowSeconds: number): number | null {
  const period = providerQuotaPeriodSeconds(window);
  if (period === null || typeof resetAt !== 'number' || !Number.isFinite(resetAt) || !Number.isFinite(nowSeconds)) return null;
  const remaining = resetAt - nowSeconds;
  if (remaining <= 0 || remaining > period) return null;
  return (period - remaining) / period * 100;
}

function providerAccountWindowParts(window: string, provider?: string): [string, string] | null {
  const match = window.match(/^(.*) (5h额度|周额度|月额度)$/);
  if (match) return [match[1], match[2]];
  if (provider === 'workbuddy') {
    const credit = window.match(/^(.*) · ([^·]+)$/);
    if (credit) return [credit[1].trim(), credit[2].trim()];
  }
  return null;
}

const PROVIDER_USAGE_QUOTA_MOBILE = new Set(['codex', 'grok', 'antigravity', 'opendesign', 'opencode', 'minimax', 'sensenova', 'zed-pro', 'commandcode']);

export function providerUsageMobileBalanceOnly(provider: string): boolean {
  return !PROVIDER_USAGE_QUOTA_MOBILE.has(provider);
}

export function providerUsageMobileBalanceLabel(provider: string, section?: { description?: string; available_credits?: number | null }): string {
  if (provider === 'workbuddy' && section?.available_credits != null && Number.isFinite(section.available_credits)) {
    return workbuddyNumber.format(section.available_credits);
  }
  return section?.description?.match(/余额\s+\*\*([^*]+)\*\*/)?.[1] || '';
}

export function providerUsageDisplayWindows(provider: string, windows: ProviderUsageWindow[]): ProviderUsageWindow[] {
  if (PROVIDER_USAGE_TABLE_ONLY.has(provider)) return [];
  const quotaWindows = windows.filter((win) => !win.window.includes('今日'));
  const accountScoped = PROVIDER_USAGE_ACCOUNT_SCOPED.has(provider)
    && quotaWindows.some((win) => providerAccountWindowParts(win.window, provider));
  if (!accountScoped) {
    const visible = provider === 'opencode' ? opencodeVisibleQuotaWindows(quotaWindows) : quotaWindows;
    return orderWorkbuddyQuotaWindows(provider, visible);
  }
  const groups = orderProviderUsageAccountGroups(Array.from(quotaWindows.reduce<Map<string, ProviderUsageWindow[]>>((grouped, win) => {
    const account = providerAccountWindowParts(win.window, provider)?.[0] || provider;
    grouped.set(account, [...(grouped.get(account) || []), win]);
    return grouped;
  }, new Map())), provider === 'commandcode' ? 99 : 100);
  return groups.flatMap(([, group]) => {
    const visible = provider === 'commandcode'
      ? group.filter((win) => providerAccountWindowParts(win.window)?.[1] !== '5h额度')
      : provider === 'opencode' ? opencodeVisibleQuotaWindows(group) : group;
    return orderWorkbuddyQuotaWindows(provider, visible);
  });
}
