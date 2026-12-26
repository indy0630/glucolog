/* ==========================================================================
   charts.js — Zero-dependency HiDPI interactive Canvas charts
   1. Blood Glucose Trend Chart (with target range, rolling avg & tooltips)
   2. Time-of-Day Distribution Chart (0:00 - 24:00 AGP-style scatter)
   3. Monthly Average & Estimated HbA1c Trend Chart
   ========================================================================== */
(function (global) {
  'use strict';

  const chartInstances = new WeakMap();

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHexColor(color, fallback) {
    return typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : (fallback || '#0F766E');
  }

  function setupCanvas(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(240, Math.floor(rect.width));
    const height = Math.max(160, Math.floor(rect.height));
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, width, height };
  }

  function formatShortDate(ts) {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function formatDateTimeFull(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function ensureTooltipEl(canvas) {
    const wrap = canvas.parentElement;
    if (!wrap) return null;
    if (getComputedStyle(wrap).position === 'static') {
      wrap.style.position = 'relative';
    }
    let tip = wrap.querySelector('.chart-tooltip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tooltip';
      tip.hidden = true;
      wrap.appendChild(tip);
    }
    return tip;
  }

  function positionTooltip(tip, canvas, x, y) {
    if (!tip) return;
    tip.hidden = false;
    const w = canvas.clientWidth;
    const tipW = tip.offsetWidth || 180;
    const tipH = tip.offsetHeight || 72;
    let left = x + 14;
    if (left + tipW > w - 8) left = x - tipW - 14;
    if (left < 8) left = 8;
    let top = y - tipH - 10;
    if (top < 6) top = y + 14;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function bindPointer(canvas, onMove, onLeave) {
    const prev = chartInstances.get(canvas);
    if (prev && prev.cleanup) prev.cleanup();

    const handleMove = (ev) => {
      const rect = canvas.getBoundingClientRect();
      const clientX = ev.touches ? ev.touches[0].clientX : ev.clientX;
      const clientY = ev.touches ? ev.touches[0].clientY : ev.clientY;
      onMove(clientX - rect.left, clientY - rect.top);
    };
    const handleLeave = () => onLeave();

    canvas.addEventListener('mousemove', handleMove);
    canvas.addEventListener('mouseleave', handleLeave);
    canvas.addEventListener('touchstart', handleMove, { passive: true });
    canvas.addEventListener('touchmove', handleMove, { passive: true });

    const cleanup = () => {
      canvas.removeEventListener('mousemove', handleMove);
      canvas.removeEventListener('mouseleave', handleLeave);
      canvas.removeEventListener('touchstart', handleMove);
      canvas.removeEventListener('touchmove', handleMove);
    };
    chartInstances.set(canvas, { cleanup });
  }

  function drawEmptyState(ctx, width, height, message) {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#94A3B8';
    ctx.font = '500 13px "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(message || '表示できる記録がありません', width / 2, height / 2);
  }

  /* ========================================================================
     1. Main Blood Glucose Trend Chart
     ======================================================================== */
  function renderTrendChart(canvas, records, settings, options) {
    if (!canvas) return;
    const opts = options || {};
    const { ctx, width, height } = setupCanvas(canvas);
    const tip = ensureTooltipEl(canvas);
    if (tip) tip.hidden = true;

    const valid = (records || [])
      .filter((r) => isFinite(r.glucose) && r.glucose > 0)
      .sort((a, b) => a.timestamp - b.timestamp);

    if (valid.length === 0) {
      drawEmptyState(ctx, width, height, 'この期間の血糖値記録がありません');
      bindPointer(canvas, () => {}, () => {});
      return;
    }

    const low = settings.lowThreshold ?? 70;
    const high = settings.highThreshold ?? 140;
    const veryHigh = settings.veryHighThreshold ?? 180;

    const pad = {
      top: 18,
      right: 18,
      bottom: opts.compact ? 26 : 32,
      left: 44,
    };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    const minVal = Math.min(...valid.map((r) => r.glucose), low - 15);
    const maxVal = Math.max(...valid.map((r) => r.glucose), high + 25);
    const yMin = Math.max(30, Math.floor((minVal - 10) / 20) * 20);
    const yMax = Math.ceil((maxVal + 15) / 20) * 20;

    let xMin = valid[0].timestamp;
    let xMax = valid[valid.length - 1].timestamp;
    if (xMax === xMin) {
      xMin -= 3600000 * 6;
      xMax += 3600000 * 6;
    } else {
      const spanPad = (xMax - xMin) * 0.025;
      xMin -= spanPad;
      xMax += spanPad;
    }

    const toX = (ts) => pad.left + ((ts - xMin) / (xMax - xMin)) * plotW;
    const toY = (val) => pad.top + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

    const points = valid.map((r) => ({
      rec: r,
      x: toX(r.timestamp),
      y: toY(r.glucose),
      zone: global.GlucoAnalytics.getGlucoseZone(r.glucose, settings),
    }));

    // Compute moving average for smoother trend line on dense datasets
    const maWindow = valid.length > 60 ? 9 : (valid.length > 20 ? 5 : 0);
    const maPoints = [];
    if (maWindow > 0) {
      let rollingSum = 0;
      for (let i = 0; i < valid.length; i++) {
        rollingSum += valid[i].glucose;
        if (i >= maWindow) rollingSum -= valid[i - maWindow].glucose;
        if (i >= maWindow - 1) {
          const avg = rollingSum / maWindow;
          maPoints.push({ x: points[i].x, y: toY(avg) });
        }
      }
    }

    function draw(hoverIdx) {
      ctx.clearRect(0, 0, width, height);

      // Target range band (low..high)
      const yHigh = Math.max(pad.top, Math.min(pad.top + plotH, toY(high)));
      const yLow = Math.max(pad.top, Math.min(pad.top + plotH, toY(low)));
      ctx.fillStyle = 'rgba(15, 118, 110, 0.08)';
      ctx.fillRect(pad.left, yHigh, plotW, Math.max(0, yLow - yHigh));

      // Horizontal grid & Y axis labels
      const ySpan = yMax - yMin;
      const step = ySpan > 220 ? 50 : (ySpan > 120 ? 40 : 20);
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';

      for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) {
        const y = toY(v);
        ctx.strokeStyle = '#E5ECE9';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();

        ctx.fillStyle = '#64748B';
        ctx.fillText(String(v), pad.left - 8, y);
      }

      // Target range dashed borders
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(15, 118, 110, 0.45)';
      ctx.beginPath();
      ctx.moveTo(pad.left, yHigh);
      ctx.lineTo(pad.left + plotW, yHigh);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(220, 38, 38, 0.4)';
      ctx.beginPath();
      ctx.moveTo(pad.left, yLow);
      ctx.lineTo(pad.left + plotW, yLow);
      ctx.stroke();

      if (veryHigh < yMax) {
        const yVH = toY(veryHigh);
        ctx.strokeStyle = 'rgba(234, 88, 12, 0.3)';
        ctx.beginPath();
        ctx.moveTo(pad.left, yVH);
        ctx.lineTo(pad.left + plotW, yVH);
        ctx.stroke();
      }
      ctx.restore();

      // X axis ticks
      const tickCount = Math.min(opts.compact ? 5 : 7, Math.max(2, Math.floor(plotW / 72)));
      const isShortSpan = (xMax - xMin) < 36 * 3600000;
      ctx.fillStyle = '#64748B';
      ctx.font = '500 11px "Noto Sans JP", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let i = 0; i <= tickCount; i++) {
        const ts = xMin + ((xMax - xMin) * i) / tickCount;
        const x = pad.left + (plotW * i) / tickCount;
        const label = isShortSpan
          ? `${String(new Date(ts).getHours()).padStart(2, '0')}:${String(new Date(ts).getMinutes()).padStart(2, '0')}`
          : formatShortDate(ts);
        ctx.fillText(label, x, pad.top + plotH + 8);
      }

      // Connecting line (lighter when very dense so dots/moving avg stay crisp)
      if (points.length > 1) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length; i++) {
          ctx.lineTo(points[i].x, points[i].y);
        }
        ctx.strokeStyle = points.length > 120 ? 'rgba(15, 118, 110, 0.22)' : 'rgba(15, 118, 110, 0.55)';
        ctx.lineWidth = points.length > 120 ? 1.1 : 1.8;
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
      }

      // Moving average trend line
      if (maPoints.length > 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(maPoints[0].x, maPoints[0].y);
        for (let i = 1; i < maPoints.length; i++) {
          ctx.lineTo(maPoints[i].x, maPoints[i].y);
        }
        ctx.strokeStyle = '#0F766E';
        ctx.lineWidth = 2.4;
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
      }

      // Data points
      const baseRadius = points.length > 200 ? 2.4 : (points.length > 80 ? 3.2 : 4.2);
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const isHover = i === hoverIdx;
        const r = isHover ? Math.max(6, baseRadius + 2.5) : baseRadius;

        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = p.zone.color;
        ctx.fill();

        if (isHover || points.length <= 120) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = isHover ? 2.2 : 1.2;
          ctx.stroke();
        }
      }

      // Hover crosshair
      if (hoverIdx >= 0 && hoverIdx < points.length) {
        const hp = points[hoverIdx];
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(20, 34, 40, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hp.x, pad.top);
        ctx.lineTo(hp.x, pad.top + plotH);
        ctx.stroke();
        ctx.restore();
      }
    }

    draw(-1);

    bindPointer(
      canvas,
      (mx, my) => {
        if (mx < pad.left - 8 || mx > pad.left + plotW + 8 || my < pad.top - 8 || my > pad.top + plotH + 8) {
          draw(-1);
          if (tip) tip.hidden = true;
          return;
        }
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < points.length; i++) {
          const dx = points[i].x - mx;
          const dy = points[i].y - my;
          const d = dx * dx + dy * dy * 0.35;
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0 && bestDist < 1800) {
          draw(bestIdx);
          const p = points[bestIdx];
          const r = p.rec;
          const timing = global.GlucoStorage.getTimingMeta(r.timing).label;
          const medsHtml = (r.medications || []).length > 0
            ? `<div class="tip-meds">薬: ${r.medications.map((m) => {
                const cnt = isFinite(Number(m.count)) ? Number(m.count) : 1;
                return `${escapeHtml(m.name)} ${escapeHtml(cnt)}${escapeHtml(m.unit || '錠')}`;
              }).join('・')}</div>`
            : '';
          if (tip) {
            tip.innerHTML = `
              <div class="tip-date">${escapeHtml(formatDateTimeFull(r.timestamp))}</div>
              <div class="tip-val-row">
                <span class="tip-val" style="color:${safeHexColor(p.zone.color)}">${Number(r.glucose)}</span>
                <span class="tip-unit">mg/dL</span>
                <span class="tip-badge">${escapeHtml(timing)}</span>
              </div>
              ${medsHtml}
            `;
            positionTooltip(tip, canvas, p.x, p.y);
          }
        } else {
          draw(-1);
          if (tip) tip.hidden = true;
        }
      },
      () => {
        draw(-1);
        if (tip) tip.hidden = true;
      }
    );
  }

  /* ========================================================================
     2. Time-of-Day Distribution Chart (0:00 - 24:00)
     ======================================================================== */
  function renderTimeOfDayChart(canvas, records, settings) {
    if (!canvas) return;
    const { ctx, width, height } = setupCanvas(canvas);
    const tip = ensureTooltipEl(canvas);
    if (tip) tip.hidden = true;

    const valid = (records || []).filter((r) => isFinite(r.glucose) && r.glucose > 0);
    if (valid.length === 0) {
      drawEmptyState(ctx, width, height, 'この期間の記録がありません');
      bindPointer(canvas, () => {}, () => {});
      return;
    }

    const low = settings.lowThreshold ?? 70;
    const high = settings.highThreshold ?? 140;
    const pad = { top: 18, right: 18, bottom: 32, left: 44 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    const minVal = Math.min(...valid.map((r) => r.glucose), low - 15);
    const maxVal = Math.max(...valid.map((r) => r.glucose), high + 25);
    const yMin = Math.max(30, Math.floor((minVal - 10) / 20) * 20);
    const yMax = Math.ceil((maxVal + 15) / 20) * 20;

    const toX = (minutesOfDay) => pad.left + (minutesOfDay / 1440) * plotW;
    const toY = (val) => pad.top + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

    const points = valid.map((r) => {
      const d = new Date(r.timestamp);
      const mins = d.getHours() * 60 + d.getMinutes();
      return {
        rec: r,
        mins,
        x: toX(mins),
        y: toY(r.glucose),
        zone: global.GlucoAnalytics.getGlucoseZone(r.glucose, settings),
      };
    });

    // 2-hour bucket averages for trend curve
    const bucketCurve = [];
    for (let h = 0; h < 24; h += 2) {
      const inBucket = points.filter((p) => p.mins >= h * 60 && p.mins < (h + 2) * 60);
      if (inBucket.length >= 2) {
        const avg = inBucket.reduce((s, p) => s + p.rec.glucose, 0) / inBucket.length;
        bucketCurve.push({ x: toX((h + 1) * 60), y: toY(avg), avg });
      }
    }

    function draw(hoverIdx) {
      ctx.clearRect(0, 0, width, height);

      // Target band
      const yHigh = Math.max(pad.top, Math.min(pad.top + plotH, toY(high)));
      const yLow = Math.max(pad.top, Math.min(pad.top + plotH, toY(low)));
      ctx.fillStyle = 'rgba(15, 118, 110, 0.08)';
      ctx.fillRect(pad.left, yHigh, plotW, Math.max(0, yLow - yHigh));

      // Y grid
      const ySpan = yMax - yMin;
      const step = ySpan > 220 ? 50 : (ySpan > 120 ? 40 : 20);
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) {
        const y = toY(v);
        ctx.strokeStyle = '#E5ECE9';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
        ctx.fillStyle = '#64748B';
        ctx.fillText(String(v), pad.left - 8, y);
      }

      // X grid (every 3 hours)
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      for (let h = 0; h <= 24; h += 3) {
        const x = toX(h * 60);
        ctx.strokeStyle = '#EEF3F1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
        ctx.fillStyle = '#64748B';
        ctx.fillText(`${h}:00`, x, pad.top + plotH + 8);
      }

      // Scatter dots
      const rad = points.length > 250 ? 2.8 : 3.6;
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const isHover = i === hoverIdx;
        ctx.beginPath();
        ctx.arc(p.x, p.y, isHover ? 6.5 : rad, 0, Math.PI * 2);
        ctx.fillStyle = isHover ? p.zone.color : (p.zone.color + '99');
        ctx.fill();
        if (isHover) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      }

      // Bucket average curve
      if (bucketCurve.length > 1) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(bucketCurve[0].x, bucketCurve[0].y);
        for (let i = 1; i < bucketCurve.length; i++) {
          ctx.lineTo(bucketCurve[i].x, bucketCurve[i].y);
        }
        ctx.strokeStyle = '#0F172A';
        ctx.lineWidth = 2.2;
        ctx.lineJoin = 'round';
        ctx.stroke();

        for (const b of bucketCurve) {
          ctx.beginPath();
          ctx.arc(b.x, b.y, 3.5, 0, Math.PI * 2);
          ctx.fillStyle = '#0F172A';
          ctx.fill();
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    draw(-1);

    bindPointer(
      canvas,
      (mx, my) => {
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < points.length; i++) {
          const dx = points[i].x - mx;
          const dy = points[i].y - my;
          const d = dx * dx + dy * dy;
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0 && bestDist < 500) {
          draw(bestIdx);
          const p = points[bestIdx];
          const timing = global.GlucoStorage.getTimingMeta(p.rec.timing).label;
          if (tip) {
            tip.innerHTML = `
              <div class="tip-date">${escapeHtml(formatDateTimeFull(p.rec.timestamp))}</div>
              <div class="tip-val-row">
                <span class="tip-val" style="color:${safeHexColor(p.zone.color)}">${Number(p.rec.glucose)}</span>
                <span class="tip-unit">mg/dL</span>
                <span class="tip-badge">${escapeHtml(timing)}</span>
              </div>
            `;
            positionTooltip(tip, canvas, p.x, p.y);
          }
        } else {
          draw(-1);
          if (tip) tip.hidden = true;
        }
      },
      () => {
        draw(-1);
        if (tip) tip.hidden = true;
      }
    );
  }

  /* ========================================================================
     3. Monthly Average Glucose & Estimated HbA1c Chart
     ======================================================================== */
  function renderMonthlyChart(canvas, monthlySeries) {
    if (!canvas) return;
    const { ctx, width, height } = setupCanvas(canvas);
    const tip = ensureTooltipEl(canvas);
    if (tip) tip.hidden = true;

    const series = (monthlySeries || []).slice(-12);
    if (series.length === 0) {
      drawEmptyState(ctx, width, height, '月別推移を表示するデータがありません');
      bindPointer(canvas, () => {}, () => {});
      return;
    }

    const pad = { top: 28, right: 20, bottom: 32, left: 44 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    const maxMean = Math.max(...series.map((s) => s.mean), 150);
    const yMax = Math.ceil((maxMean + 20) / 20) * 20;
    const yMin = 50;

    const slotW = plotW / series.length;
    const barW = Math.min(38, Math.max(12, slotW * 0.52));

    const toY = (val) => pad.top + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

    const bars = series.map((s, idx) => {
      const cx = pad.left + slotW * idx + slotW / 2;
      const topY = toY(s.mean);
      return {
        s,
        cx,
        x: cx - barW / 2,
        y: topY,
        w: barW,
        h: Math.max(4, pad.top + plotH - topY),
      };
    });

    function draw(hoverIdx) {
      ctx.clearRect(0, 0, width, height);

      // Y grid
      const step = yMax > 200 ? 50 : 30;
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let v = 60; v <= yMax; v += step) {
        const y = toY(v);
        ctx.strokeStyle = '#E5ECE9';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
        ctx.fillStyle = '#64748B';
        ctx.fillText(String(v), pad.left - 8, y);
      }

      // Bars + HbA1c labels above each bar
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        const isHover = i === hoverIdx;
        ctx.fillStyle = isHover ? '#0F766E' : (b.s.reliable ? 'rgba(15, 118, 110, 0.72)' : 'rgba(148, 163, 184, 0.55)');

        // Rounded top bar
        const r = Math.min(6, b.w / 2);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y + b.h);
        ctx.lineTo(b.x, b.y + r);
        ctx.quadraticCurveTo(b.x, b.y, b.x + r, b.y);
        ctx.lineTo(b.x + b.w - r, b.y);
        ctx.quadraticCurveTo(b.x + b.w, b.y, b.x + b.w, b.y + r);
        ctx.lineTo(b.x + b.w, b.y + b.h);
        ctx.closePath();
        ctx.fill();

        // HbA1c tag above bar (adapt font size when bars are narrow)
        const showLabel = slotW >= 28 || i % 2 === 0 || i === bars.length - 1 || isHover;
        if (showLabel) {
          ctx.fillStyle = isHover ? '#0F172A' : '#334155';
          const lblSize = slotW < 36 ? 9.5 : 11;
          ctx.font = `700 ${lblSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText(slotW < 34 ? b.s.eHbA1c.toFixed(1) : `${b.s.eHbA1c.toFixed(1)}%`, b.cx, b.y - 5);
        }

        // X label
        ctx.fillStyle = '#64748B';
        ctx.font = '500 11px "Noto Sans JP", system-ui, sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText(b.s.shortLabel, b.cx, pad.top + plotH + 8);
      }
    }

    draw(-1);

    bindPointer(
      canvas,
      (mx, my) => {
        let hit = -1;
        for (let i = 0; i < bars.length; i++) {
          const b = bars[i];
          if (mx >= b.cx - slotW / 2 && mx <= b.cx + slotW / 2 && my >= pad.top && my <= pad.top + plotH) {
            hit = i;
            break;
          }
        }
        draw(hit);
        if (hit >= 0 && tip) {
          const s = bars[hit].s;
          tip.innerHTML = `
            <div class="tip-date">${escapeHtml(s.label)}（${Number(s.uniqueDays)}日・${Number(s.count)}回）</div>
            <div class="tip-val-row">
              <span class="tip-val" style="color:#0F766E">${s.eHbA1c.toFixed(1)}%</span>
              <span class="tip-badge">平均 ${Math.round(s.mean)} mg/dL</span>
            </div>
            ${s.reliable ? '' : '<div class="tip-meds">※記録回数が少ないため参考値</div>'}
          `;
          positionTooltip(tip, canvas, bars[hit].cx, bars[hit].y);
        } else if (tip) {
          tip.hidden = true;
        }
      },
      () => {
        draw(-1);
        if (tip) tip.hidden = true;
      }
    );
  }

  global.GlucoCharts = {
    renderTrendChart,
    renderTimeOfDayChart,
    renderMonthlyChart,
  };
})(window);
