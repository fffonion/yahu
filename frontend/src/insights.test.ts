import { describe, expect, test } from 'bun:test';
import { areaPath, chartPoint, chartTooltipAlignment, chartTooltipLabel, chartTooltipPlacement, chartYAxisTicks, emptyTotals, finalizeTotals, fmtCompactAxisTick, fmtMoney, fmtPercent, fmtTokens, formatMetricValue, linePath, metricLabels, modelChartBuckets, modelDailyMetricValues, modelHourlyMetricValues, modelPeriodTotals, periodSources, stackedAreaPath, type UsageModel } from './insights';

describe('insights helpers', () => {
  test('reads the reported cache hit ratio and displays it as a percentage', () => {
    const day = { date: '2026-06-09', label: '06/09', totals: { ...emptyTotals(), input: 200, cache_read: 800, cache_hit_rate: 0.8 } };
    const model: UsageModel = { model: 'fixture', totals: day.totals, daily: [day], hourly: [{ hour: '2026-06-09T10:00:00Z', label: '10:00', totals: day.totals }] };
    expect(Object.keys(metricLabels)).toContain('cache_hit_rate');
    const daily = modelDailyMetricValues(model, [day], 'cache_hit_rate');
    expect(daily).toEqual([0.8]);
    expect(modelHourlyMetricValues(model, model.hourly || [], 'cache_hit_rate')).toEqual([0.8]);
    expect(chartYAxisTicks(daily, 3, value => formatMetricValue('cache_hit_rate', value)).map(tick => tick.label)).toEqual(['100%', '50%', '0%']);
  });
  test('formats token and percent metrics compactly', () => {
    expect(fmtTokens(1532)).toBe('1.5K');
    expect(fmtTokens(2_400_000)).toBe('2.4M');
    expect(fmtPercent(0.941)).toBe('94%');
  });

  test('formats narrow chart axis labels without decimals', () => {
    expect(fmtCompactAxisTick(1532)).toBe('2K');
    expect(fmtCompactAxisTick(1_240_000)).toBe('1M');
    expect(fmtCompactAxisTick(2_600_000_000)).toBe('3B');
  });

  test('builds animated svg line and gradient area paths from usage values', () => {
    expect(linePath([0, 50, 100], 300, 120)).toContain('C');
    const area = areaPath([0, 50, 100], 300, 120);
    expect(area.endsWith('Z')).toBe(true);
    expect(area).toContain('L 288.00 108.00');
  });

  test('builds straight paths for two points and smooth cubic paths for longer series', () => {
    expect(linePath([10, 20], 300, 120)).toContain('L');
    const smooth = linePath([0, 50, 100], 300, 120);
    expect(smooth).toContain('C 58.00 108.00, 104.00 60.00, 150.00 60.00');
    expect(smooth).not.toContain(' L 150.00 60.00 L ');
  });

  test('builds smooth stacked area band paths between lower and upper model totals', () => {
    const band = stackedAreaPath([0, 20, 40], [10, 50, 100], 300, 120, 12, 100);
    expect(band).toContain('M 12.00 98.40 C');
    expect(band).toContain('C 242.00 69.60, 196.00 88.80, 150.00 88.80');
    expect(band).not.toContain('M 12.00 98.40 L 150.00 60.00 L 288.00 12.00');
    expect(band.endsWith('Z')).toBe(true);
  });

  test('model chart series uses zero for dates missing from that model', () => {
    const days = [
      { date: '2026-06-07', label: '06/07', totals: { ...emptyTotals(), total_tokens: 100 } },
      { date: '2026-06-08', label: '06/08', totals: { ...emptyTotals(), total_tokens: 200 } },
    ];
    const model: UsageModel = {
      model: 'partial-model',
      totals: emptyTotals(),
      daily: [{ date: '2026-06-08', label: '06/08', totals: { ...emptyTotals(), total_tokens: 25 } }],
    };
    expect(modelDailyMetricValues(model, days, 'total_tokens')).toEqual([0, 25]);
  });

  test('one-day chart series uses hourly buckets with zero for missing hours', () => {
    const hours = [
      { hour: '2026-06-09T10:00:00Z', label: '10:00', totals: { ...emptyTotals(), total_tokens: 100 } },
      { hour: '2026-06-09T11:00:00Z', label: '11:00', totals: { ...emptyTotals(), total_tokens: 200 } },
    ];
    const model: UsageModel = {
      model: 'partial-model',
      totals: emptyTotals(),
      daily: [],
      hourly: [{ hour: '2026-06-09T11:00:00Z', label: '11:00', totals: { ...emptyTotals(), total_tokens: 25 } }],
    };
    expect(modelHourlyMetricValues(model, hours, 'total_tokens')).toEqual([0, 25]);
  });

  test('filtered chart totals use only matched model buckets and weight cache rates by tokens', () => {
    const first = { ...emptyTotals(), input: 100, cache_read: 100, total_tokens: 200, cost_usd: 0.25 };
    const second = { ...emptyTotals(), input: 100, cache_read: 700, total_tokens: 800, cost_usd: 0.5 };
    const unfiltered = { ...emptyTotals(), total_tokens: 9_999, cache_hit_rate: 0.9, cost_usd: 12 };
    const day = { date: '2026-06-09', label: '06/09', totals: unfiltered };
    const hour = { hour: '2026-06-09T10:00:00Z', label: '10:00', totals: unfiltered };
    const models: UsageModel[] = [
      { model: 'one', totals: first, daily: [{ ...day, totals: first }] },
      { model: 'two', totals: second, daily: [{ ...day, totals: second }], hourly: [{ ...hour, totals: second }] },
    ];
    const [daily] = modelChartBuckets([day], models);
    expect(daily).toMatchObject({ date: day.date, label: '06/09', totals: { total_tokens: 1000, cache_hit_rate: 0.8, cost_usd: 0.75 } });
    const [hourly, missing] = modelChartBuckets([hour, { ...hour, hour: '2026-06-09T11:00:00Z', label: '11:00' }], models);
    expect(hourly).toMatchObject({ hour: hour.hour, label: '10:00', totals: { total_tokens: 800, cache_hit_rate: 0.875, cost_usd: 0.5 } });
    expect(missing.totals).toEqual(emptyTotals());
    expect(modelChartBuckets([hour], [])[0].totals).toEqual(emptyTotals());
    expect(day.totals).toEqual(unfiltered);
  });

  test('period source signals prefer the selected period instead of global sources', () => {
    const allSources = [{ source: 'telegram', totals: { ...emptyTotals(), total_tokens: 300 } }];
    const periods = [{ days: 1, totals: emptyTotals(), models: [], sources: [{ source: 'telegram', totals: { ...emptyTotals(), total_tokens: 120 } }] }];
    expect(periodSources(periods, allSources, 1)[0].totals.total_tokens).toBe(120);
    expect(periodSources(periods, allSources, 7)[0].totals.total_tokens).toBe(300);
  });

  test('uses left-side axis padding and common max for chart coordinates', () => {
    const point = chartPoint(1, 50, 3, 300, 120, { top: 10, right: 20, bottom: 30, left: 60 }, 100);
    expect(point.x).toBeCloseTo(170, 2);
    expect(point.y).toBeCloseTo(50, 2);
    expect(linePath([0, 50, 100], 300, 120, { top: 10, right: 20, bottom: 30, left: 60 }, 200)).toContain('170.00 70.00');
  });

  test('creates readable y-axis ticks and point tooltip labels', () => {
    const ticks = chartYAxisTicks([0, 1200, 2400], 3);
    expect(ticks).toEqual([
      { value: 2400, label: '2.4K', pct: 0 },
      { value: 1200, label: '1.2K', pct: 50 },
      { value: 0, label: '0', pct: 100 },
    ]);
    expect(chartTooltipLabel('minimax-m3', '06/09', 1532, 'Input')).toBe('minimax-m3 · 06/09 · Input 1.5K');
  });

  test('places high datapoint tooltips below the point to stay inside the chart', () => {
    expect(chartTooltipPlacement(14, 260)).toBe('below');
    expect(chartTooltipPlacement(64, 260)).toBe('above');
    expect(chartTooltipPlacement(230, 260)).toBe('above');
    expect(chartTooltipAlignment(58, 720)).toBe('start');
    expect(chartTooltipAlignment(360, 720)).toBe('center');
    expect(chartTooltipAlignment(702, 720)).toBe('end');
  });

  test('summarizes a model over the selected period and recomputes derived metrics', () => {
    const model: UsageModel = {
      model: 'minimax-m3',
      totals: emptyTotals(),
      daily: [
        { date: '2026-06-07', label: '06/07', totals: { ...emptyTotals(), sessions: 1, input: 100, cache_read: 900, total_tokens: 1000 } },
        { date: '2026-06-08', label: '06/08', totals: { ...emptyTotals(), sessions: 1, output: 50, total_tokens: 50 } },
      ],
    };
    const totals = finalizeTotals(modelPeriodTotals(model, 2));
    expect(totals.total_tokens).toBe(1050);
    expect(totals.sessions).toBe(2);
    expect(Math.round(totals.cache_hit_rate * 100)).toBe(90);
  });

  test('rolls up row-preferred cost and unpriced token counters', () => {
    const model: UsageModel = {
      model: 'minimax-m3',
      totals: emptyTotals(),
      daily: [
        { date: '2026-06-07', label: '06/07', totals: { ...emptyTotals(), sessions: 1, total_tokens: 100, estimated_cost_usd: 0.1, cost_usd: 0.1 } },
        { date: '2026-06-08', label: '06/08', totals: { ...emptyTotals(), sessions: 1, total_tokens: 50, actual_cost_usd: 0.2, cost_usd: 0.2, unpriced_tokens: 10 } },
      ],
    };
    const totals = finalizeTotals(modelPeriodTotals(model, 2));
    expect(totals.cost_usd).toBeCloseTo(0.3, 6);
    expect(totals.unpriced_tokens).toBe(10);
  });

  test('includes cost as a chart metric option and omits cache write from selectable metrics', () => {
    expect(metricLabels.cost_usd).toBe('Cost');
    expect(Object.keys(metricLabels)).not.toContain('cache_write');
    expect(Object.values(metricLabels)).not.toContain('Cache write');
  });

  test('formats costs as USD regardless of language or exchange-rate data', () => {
    expect(fmtMoney(1.25)).toBe('$1.25');
    expect(fmtMoney(0.001)).toBe('$0.0010');
  });
});
