/* ==========================================================================
   hba1c.js — Estimated HbA1c (ADAG / GMI) & glycemic analytics engine
   ========================================================================== */
(function (global) {
  'use strict';

  const DAY_MS = 86400000;

  function dateKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function monthKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  // ADAG clinical formula: eA1c (%) = (meanGlucose + 46.7) / 28.7
  function calcAdagHbA1c(meanGlucose) {
    return (meanGlucose + 46.7) / 28.7;
  }

  // GMI (Glucose Management Indicator): GMI (%) = 3.31 + 0.02392 * meanGlucose
  function calcGmi(meanGlucose) {
    return 3.31 + 0.02392 * meanGlucose;
  }

  function getGlucoseZone(value, settings) {
    const low = settings.lowThreshold ?? 70;
    const high = settings.highThreshold ?? 140;
    const veryHigh = settings.veryHighThreshold ?? 180;
    if (value < low) return { id: 'low', label: '低血糖', color: '#DC2626' };
    if (value <= high) return { id: 'normal', label: '目標範囲内', color: '#0F766E' };
    if (value <= veryHigh) return { id: 'elevated', label: 'やや高め', color: '#D97706' };
    return { id: 'high', label: '高め', color: '#EA580C' };
  }

  function computeBasicStats(records, settings) {
    if (!records || records.length === 0) {
      return {
        count: 0,
        uniqueDays: 0,
        mean: null,
        sd: null,
        cv: null,
        min: null,
        max: null,
        tir: { low: 0, inRange: 0, elevated: 0, high: 0, lowPct: 0, inRangePct: 0, elevatedPct: 0, highPct: 0 },
      };
    }

    const low = settings.lowThreshold ?? 70;
    const high = settings.highThreshold ?? 140;
    const veryHigh = settings.veryHighThreshold ?? 180;

    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    let lowC = 0, inRangeC = 0, elevatedC = 0, highC = 0;
    const days = new Set();

    for (const r of records) {
      const v = Number(r.glucose);
      if (!isFinite(v) || v <= 0) continue;
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
      days.add(dateKey(r.timestamp));
      if (v < low) lowC++;
      else if (v <= high) inRangeC++;
      else if (v <= veryHigh) elevatedC++;
      else highC++;
    }

    const n = lowC + inRangeC + elevatedC + highC;
    if (n === 0) {
      return computeBasicStats([], settings);
    }

    const mean = sum / n;
    let sqDiff = 0;
    for (const r of records) {
      const v = Number(r.glucose);
      if (!isFinite(v) || v <= 0) continue;
      sqDiff += (v - mean) * (v - mean);
    }
    const sd = n > 1 ? Math.sqrt(sqDiff / (n - 1)) : 0;
    const cv = mean > 0 ? (sd / mean) * 100 : 0;

    return {
      count: n,
      uniqueDays: days.size,
      mean,
      sd,
      cv,
      min,
      max,
      tir: {
        low: lowC,
        inRange: inRangeC,
        elevated: elevatedC,
        high: highC,
        lowPct: (lowC / n) * 100,
        inRangePct: (inRangeC / n) * 100,
        elevatedPct: (elevatedC / n) * 100,
        highPct: (highC / n) * 100,
      },
    };
  }

  /**
   * Compute estimated HbA1c with data-sufficiency gating & confidence tier.
   * Uses the window ending at the latest record (or today, per settings).
   */
  function computeHbA1c(allRecords, settings, overrideWindowDays) {
    const windowDays = overrideWindowDays || settings.hba1cWindowDays || 90;
    const minDays = settings.hba1cMinDays || 7;
    const minCount = settings.hba1cMinCount || 21;

    const valid = (allRecords || []).filter((r) => isFinite(r.glucose) && r.glucose > 0);
    if (valid.length === 0) {
      return {
        ready: false,
        windowDays,
        minDays,
        minCount,
        count: 0,
        uniqueDays: 0,
        daysProgress: 0,
        countProgress: 0,
        overallProgress: 0,
        missingDays: minDays,
        missingCount: minCount,
        eHbA1c: null,
        gmi: null,
        mean: null,
        sd: null,
        cv: null,
        confidence: null,
        startDate: null,
        endDate: null,
      };
    }

    let latestTs = 0;
    for (const r of valid) {
      if (r.timestamp > latestTs) latestTs = r.timestamp;
    }

    const now = Date.now();
    // Anchor at latest record if hba1cAnchor === 'latest' (so imported history immediately computes),
    // or today if anchored to today.
    const anchorTs = settings.hba1cAnchor === 'today' ? now : latestTs;
    const endDate = new Date(anchorTs);
    const startTs = anchorTs - windowDays * DAY_MS;

    const windowRecords = valid.filter((r) => r.timestamp >= startTs && r.timestamp <= anchorTs);
    const stats = computeBasicStats(windowRecords, settings);

    let earliestInWindow = anchorTs;
    for (const r of windowRecords) {
      if (r.timestamp < earliestInWindow) earliestInWindow = r.timestamp;
    }

    const daysProgress = Math.min(1, stats.uniqueDays / minDays);
    const countProgress = Math.min(1, stats.count / minCount);
    const overallProgress = Math.min(1, (daysProgress + countProgress) / 2);
    const ready = stats.uniqueDays >= minDays && stats.count >= minCount;

    let confidence = null;
    if (ready) {
      if (stats.uniqueDays >= 30 && stats.count >= 60) {
        confidence = { level: 'high', label: '高精度', desc: '十分な日数・測定回数から算出しています' };
      } else if (stats.uniqueDays >= 14 && stats.count >= 35) {
        confidence = { level: 'medium', label: '標準精度', desc: '2週間以上の測定データから算出しています' };
      } else {
        confidence = { level: 'low', label: '参考値', desc: 'さらに記録を続けると精度が上がります' };
      }
    }

    const eHbA1c = ready ? calcAdagHbA1c(stats.mean) : null;
    const gmi = ready ? calcGmi(stats.mean) : null;

    // Detect measurement timing bias (SMBG often skews before-meal, which can underestimate HbA1c)
    let biasNote = null;
    if (ready && windowRecords.length > 0) {
      let beforeCnt = 0;
      let afterCnt = 0;
      for (const r of windowRecords) {
        const grp = global.GlucoStorage.getTimingMeta(r.timing).group;
        if (grp === 'before') beforeCnt++;
        else if (grp === 'after') afterCnt++;
      }
      const total = windowRecords.length;
      if (beforeCnt / total >= 0.70) {
        biasNote = `食前の測定が${Math.round((beforeCnt / total) * 100)}%を占めています。食後ピークが少ないため、実測HbA1cより低めに出る可能性があります。`;
      } else if (afterCnt / total >= 0.70) {
        biasNote = `食後の測定が${Math.round((afterCnt / total) * 100)}%を占めています。実測HbA1cより高めに出る可能性があります。`;
      }
    }

    // Reference evaluation band for HbA1c (Japanese Diabetes Society general guide)
    let status = null;
    if (ready) {
      if (eHbA1c < 6.0) status = { label: '良好（正常目安）', tone: 'good' };
      else if (eHbA1c < 7.0) status = { label: '合併症予防目標内', tone: 'normal' };
      else if (eHbA1c < 8.0) status = { label: 'やや高め', tone: 'warn' };
      else status = { label: '高め（要注意）', tone: 'high' };
    }

    return {
      ready,
      windowDays,
      minDays,
      minCount,
      count: stats.count,
      uniqueDays: stats.uniqueDays,
      daysProgress,
      countProgress,
      overallProgress,
      missingDays: Math.max(0, minDays - stats.uniqueDays),
      missingCount: Math.max(0, minCount - stats.count),
      eHbA1c,
      gmi,
      mean: stats.mean,
      sd: stats.sd,
      cv: stats.cv,
      tir: stats.tir,
      confidence,
      status,
      biasNote,
      startDate: new Date(earliestInWindow),
      endDate,
      isHistoricalAnchor: now - anchorTs > 7 * DAY_MS,
    };
  }

  // Compute breakdown by timing (朝食前, 昼食前, 夕食前, 食後, 就寝, etc.)
  function computeTimingBreakdown(records, settings) {
    const groups = new Map();
    for (const opt of global.GlucoStorage.TIMING_OPTIONS) {
      groups.set(opt.id, { ...opt, values: [] });
    }
    for (const r of records) {
      const id = groups.has(r.timing) ? r.timing : 'other';
      if (isFinite(r.glucose) && r.glucose > 0) {
        groups.get(id).values.push(r.glucose);
      }
    }
    const result = [];
    for (const g of groups.values()) {
      if (g.values.length === 0) continue;
      const sum = g.values.reduce((a, b) => a + b, 0);
      const mean = sum / g.values.length;
      const min = Math.min(...g.values);
      const max = Math.max(...g.values);
      result.push({
        id: g.id,
        label: g.label,
        color: g.color,
        count: g.values.length,
        mean,
        min,
        max,
        zone: getGlucoseZone(mean, settings),
      });
    }
    return result;
  }

  // Monthly average glucose & estimated HbA1c series (chronological)
  function computeMonthlySeries(allRecords) {
    const byMonth = new Map();
    for (const r of allRecords) {
      if (!isFinite(r.glucose) || r.glucose <= 0) continue;
      const mk = monthKey(r.timestamp);
      if (!byMonth.has(mk)) {
        byMonth.set(mk, { month: mk, sum: 0, count: 0, days: new Set() });
      }
      const entry = byMonth.get(mk);
      entry.sum += r.glucose;
      entry.count++;
      entry.days.add(dateKey(r.timestamp));
    }
    const keys = Array.from(byMonth.keys()).sort();
    return keys.map((k) => {
      const e = byMonth.get(k);
      const mean = e.sum / e.count;
      return {
        month: k,
        label: k.replace('-', '/'),
        shortLabel: Number(k.split('-')[1]) + '月',
        count: e.count,
        uniqueDays: e.days.size,
        mean,
        eHbA1c: calcAdagHbA1c(mean),
        reliable: e.days.size >= 7 && e.count >= 14,
      };
    });
  }

  global.GlucoAnalytics = {
    calcAdagHbA1c,
    calcGmi,
    getGlucoseZone,
    computeBasicStats,
    computeHbA1c,
    computeTimingBreakdown,
    computeMonthlySeries,
  };
})(window);
