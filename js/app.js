/* ==========================================================================
   app.js — Main application controller for 血糖ログ (GlucoLog)
   ========================================================================== */
(function () {
  'use strict';

  const Storage = window.GlucoStorage;
  const Analytics = window.GlucoAnalytics;
  const Importer = window.GlucoImporter;
  const Exporter = window.GlucoExporter;
  const Charts = window.GlucoCharts;

  // ---------- Application State ----------
  const state = {
    view: 'home',
    records: [],
    medications: [],
    presets: [],
    reminders: [],
    settings: { ...Storage.DEFAULT_SETTINGS },

    // Quick Entry state
    entryTiming: 'breakfast_before',
    entryTimingManual: false,
    entryDateTimeManual: false,
    lastHiddenAt: 0,
    entrySelectedMeds: new Map(), // medId -> { medId, name, count, unit }
    entryExtraTags: new Set(),

    // Home mini chart
    homeChartDays: 14,

    // Analytics view state
    analyticsDays: 30,
    analyticsTiming: 'all',
    hba1cDetailWindow: 90,

    // Table view state
    tableSearch: '',
    tablePeriod: 'all',
    tableTiming: 'all',
    tableZone: 'all',
    tableMed: 'all',
    tableSort: 'date_desc',
    tablePage: 1,
    tablePageSize: 50,

    // Edit modal state
    editSelectedMeds: new Map(),
    editExtraTags: new Set(),

    // Import modal state
    pendingImport: null,
  };

  let toastTimer = null;

  // ---------- Helpers ----------
  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function toDateInputValue(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function toTimeInputValue(date) {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }

  function formatDateSlash(date) {
    return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
  }

  function formatDateTimeShort(ts) {
    const d = new Date(ts);
    const now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    const prefix = sameYear
      ? `${d.getMonth() + 1}/${d.getDate()}`
      : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    return `${prefix} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDateTimeFull(ts) {
    const d = new Date(ts);
    const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}(${weekdays[d.getDay()]}) ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatCount(n) {
    const v = Math.round(Number(n) * 100) / 100;
    return Number.isInteger(v) ? String(v) : String(v);
  }

  function stepMedCount(current, dir) {
    const hasQuarter = Math.round(current * 100) % 50 !== 0;
    let step = 1;
    if (hasQuarter) step = 0.25;
    else if (dir > 0 ? current < 1 : current <= 1) step = 0.5;
    else if (!Number.isInteger(current)) step = 0.5;
    return Math.round((current + dir * step) * 100) / 100;
  }

  function safeColor(color) {
    return Storage.safeHexColor(color, '#0F766E');
  }

  function suggestTimingByHour(hour) {
    if (hour >= 4 && hour < 10) return 'breakfast_before';
    if (hour >= 10 && hour < 11) return 'breakfast_after';
    if (hour >= 11 && hour < 13) return 'lunch_before';
    if (hour >= 13 && hour < 16) return 'lunch_after';
    if (hour >= 16 && hour < 20) return 'dinner_before';
    if (hour >= 20 && hour < 21) return 'dinner_after';
    return 'bedtime';
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3000);
  }

  function filterByPeriod(records, days) {
    if (days === 'all' || !days) return records;
    const numDays = Number(days);
    if (!isFinite(numDays) || numDays <= 0 || records.length === 0) return records;
    // Anchor on latest record (or today if records are recent) so historical imports still display meaningfully!
    const latestTs = records[0].timestamp;
    const anchor = Date.now() - latestTs > 7 * 86400000 ? latestTs : Date.now();
    const cutoff = anchor - numDays * 86400000;
    return records.filter((r) => r.timestamp >= cutoff);
  }

  // ---------- View Navigation ----------
  function switchView(viewName) {
    state.view = viewName;
    document.querySelectorAll('.view-section').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${viewName}`);
    });
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    if (viewName === 'home') {
      syncEntryNowIfAuto();
      renderHomeSummary();
      requestAnimationFrame(() => renderHomeChart());
    } else if (viewName === 'charts') {
      renderAnalytics();
    } else if (viewName === 'table') {
      renderTable();
    } else if (viewName === 'settings') {
      renderSettingsView();
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // ---------- Quick Entry Form ----------
  function updateNowBtnVisual() {
    const btn = $('setNowBtn');
    if (!btn) return;
    btn.classList.toggle('is-manual', state.entryDateTimeManual);
    btn.title = state.entryDateTimeManual ? '手動変更中（押すと現在時刻に戻ります）' : '現在時刻に合わせる';
  }

  function setEntryToNow() {
    const now = new Date();
    state.entryDateTimeManual = false;
    $('entryDate').value = toDateInputValue(now);
    $('entryTime').value = toTimeInputValue(now);
    if (!state.entryTimingManual) {
      state.entryTiming = suggestTimingByHour(now.getHours());
      renderEntryTimingChips();
    }
    updateNowBtnVisual();
  }

  function syncEntryNowIfAuto(forceOnLongIdle) {
    // Don't overwrite while user is actively picking a date/time
    const active = document.activeElement;
    if (active === $('entryDate') || active === $('entryTime')) return;

    // If app was in background for >3 hours and glucose input is still blank, reset stale manual time too
    if (forceOnLongIdle && state.entryDateTimeManual && !$('entryGlucose').value.trim()) {
      state.entryDateTimeManual = false;
      state.entryTimingManual = false;
    }

    if (state.entryDateTimeManual) return;
    const now = new Date();
    const dateVal = toDateInputValue(now);
    const timeVal = toTimeInputValue(now);
    if ($('entryDate').value !== dateVal) $('entryDate').value = dateVal;
    if ($('entryTime').value !== timeVal) $('entryTime').value = timeVal;

    if (!state.entryTimingManual) {
      const suggested = suggestTimingByHour(now.getHours());
      if (state.entryTiming !== suggested) {
        state.entryTiming = suggested;
        renderEntryTimingChips();
      }
    }
    updateNowBtnVisual();
  }

  function updateLiveGlucoseStatus() {
    const wrap = $('glucoseInputWrap');
    const statusEl = $('glucoseLiveStatus');
    const raw = $('entryGlucose').value.trim();

    wrap.classList.remove('zone-low', 'zone-normal', 'zone-elevated', 'zone-high');

    if (!raw) {
      statusEl.innerHTML = `<span class="status-dot"></span><span class="status-text">数値を入力</span>`;
      return;
    }

    const val = Number(raw);
    if (!isFinite(val) || val < 20 || val > 600) {
      statusEl.innerHTML = `<span class="status-dot" style="background:#94A3B8"></span><span class="status-text">20〜600</span>`;
      return;
    }

    const zone = Analytics.getGlucoseZone(val, state.settings);
    wrap.classList.add(`zone-${zone.id}`);
    let label = zone.label;
    if (val < 54) {
      label = '著しい低血糖（症状があれば補食・受診）';
    } else if (val >= 250) {
      label = '著しい高血糖（体調に注意・必要時受診）';
    }
    statusEl.innerHTML = `<span class="status-dot" style="background:${safeColor(zone.color)}"></span><span class="status-text" style="color:${safeColor(zone.color)}">${escapeHtml(label)}</span>`;
  }

  function renderEntryTimingChips() {
    const container = $('entryTimingChips');
    const displayTimings = Storage.TIMING_OPTIONS.filter((t) => t.id !== 'other');
    container.innerHTML = displayTimings
      .map(
        (t) => `<button type="button" class="timing-chip ${state.entryTiming === t.id ? 'selected' : ''}" data-timing="${t.id}" role="radio" aria-checked="${state.entryTiming === t.id}">${t.label}</button>`
      )
      .join('');

    $('timingAutoHint').textContent = state.entryTimingManual ? '選択済み' : '時刻から自動選択中';
  }

  function renderEntryMedChips() {
    const presetRow = $('entryPresetRow');
    const container = $('entryMedChips');

    if (state.presets.length > 0) {
      presetRow.hidden = false;
      presetRow.innerHTML = state.presets
        .map((p) => `<button type="button" class="preset-pill" data-preset-id="${escapeHtml(p.id)}">⚡ ${escapeHtml(p.name)}</button>`)
        .join('');
    } else {
      presetRow.hidden = true;
      presetRow.innerHTML = '';
    }

    if (state.medications.length === 0) {
      container.innerHTML = `
        <div class="med-empty-hint">
          <span>お薬を登録すると、ここから1タップで記録できます</span>
          <button type="button" class="btn btn-outline btn-sm" id="inlineGoMedsBtn">薬を登録</button>
        </div>
      `;
      const btn = $('inlineGoMedsBtn');
      if (btn) btn.addEventListener('click', () => switchView('settings'));
      return;
    }

    container.innerHTML = state.medications
      .map((med) => {
        const sel = state.entrySelectedMeds.get(med.id);
        const isSel = Boolean(sel);
        const countVal = isSel ? sel.count : med.defaultCount;
        return `
          <div class="med-chip ${isSel ? 'selected' : ''}" data-med-id="${escapeHtml(med.id)}">
            <button type="button" class="med-chip-toggle" data-action="toggle-med" data-med-id="${escapeHtml(med.id)}">
              <span class="med-dot" style="background:${safeColor(med.color)}"></span>
              <span>${escapeHtml(med.name)}</span>
              ${!isSel ? `<span style="color:var(--text-muted);font-size:12px;">${formatCount(med.defaultCount)}${escapeHtml(med.unit || '錠')}</span>` : ''}
            </button>
            ${
              isSel
                ? `<div class="med-stepper">
                    <button type="button" class="step-btn" data-action="dec-med" data-med-id="${escapeHtml(med.id)}" aria-label="減らす">−</button>
                    <span class="med-count-label">${formatCount(countVal)}${escapeHtml(med.unit || '錠')}</span>
                    <button type="button" class="step-btn" data-action="inc-med" data-med-id="${escapeHtml(med.id)}" aria-label="増やす">＋</button>
                  </div>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  function renderEntryExtraTags() {
    const container = $('entryExtraTags');
    container.innerHTML = Storage.EXTRA_TAGS.map(
      (tag) => `<button type="button" class="extra-tag-chip ${state.entryExtraTags.has(tag) ? 'selected' : ''}" data-extra-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`
    ).join('');
  }

  function applyMedicationPreset(presetId) {
    const preset = state.presets.find((p) => p.id === presetId);
    if (!preset) return;
    for (const item of preset.items || []) {
      const med = state.medications.find((m) => m.id === item.medId);
      if (med) {
        state.entrySelectedMeds.set(med.id, {
          medId: med.id,
          name: med.name,
          count: item.count || med.defaultCount || 1,
          unit: med.unit || '錠',
        });
      }
    }
    renderEntryMedChips();
    showToast(`「${preset.name}」を選択しました`);
  }

  async function handleQuickEntrySubmit(ev) {
    ev.preventDefault();
    const glucoseVal = Math.round(Number($('entryGlucose').value));
    if (!isFinite(glucoseVal) || glucoseVal < 20 || glucoseVal > 600) {
      showToast('血糖値は20〜600の範囲で入力してください');
      $('entryGlucose').focus();
      return;
    }

    let ts;
    if (!state.entryDateTimeManual) {
      // Always capture fresh current time when user did not manually backdate
      const now = new Date();
      ts = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        now.getHours(),
        now.getMinutes(),
        0
      ).getTime();
    } else {
      const dateStr = $('entryDate').value;
      const timeStr = $('entryTime').value || '00:00';
      const [y, m, d] = dateStr.split('-').map(Number);
      const [hh, mm] = timeStr.split(':').map(Number);
      ts = new Date(y, m - 1, d, hh, mm, 0).getTime();
      if (!isFinite(ts) || !y || !m || !d) {
        showToast('日付または時刻が正しくありません');
        return;
      }
    }

    const meds = Array.from(state.entrySelectedMeds.values());
    const extraTags = Array.from(state.entryExtraTags);
    const note = $('entryNote').value.trim();

    let rec;
    try {
      rec = await Storage.saveRecord({
        timestamp: ts,
        glucose: glucoseVal,
        timing: state.entryTiming,
        extraTags,
        medications: meds,
        note,
        source: 'manual',
      });
    } catch (err) {
      showToast(err.message || '記録の保存に失敗しました');
      return;
    }

    state.records.push(rec);
    state.records.sort((a, b) => b.timestamp - a.timestamp);

    // Reset entry form cleanly for next measurement
    $('entryGlucose').value = '';
    $('entryNote').value = '';
    state.entrySelectedMeds.clear();
    state.entryExtraTags.clear();
    state.entryTimingManual = false;
    const disc = $('entryExtrasDisclosure');
    if (disc) disc.open = false;
    setEntryToNow();
    updateLiveGlucoseStatus();
    renderEntryMedChips();
    renderEntryExtraTags();

    renderAllAfterDataChange();

    // Schedule / clear post-meal reminders (1h & 2h after before-meal records)
    const remResult = await handleRemindersAfterSave(rec);
    if (remResult === 'scheduled_ntfy') {
      showToast(`${glucoseVal} mg/dL（1h・2h後に強通知予約中…）`);
    } else if (remResult === 'scheduled') {
      showToast(`${glucoseVal} mg/dL（1h・2h後にセット）`);
      if (state.settings.postMealAlarmPrompt && state.settings.postMealClockMode !== 'ntfy') {
        openAlarmModal(state.reminders);
      }
    } else if (remResult === 'completed') {
      showToast(`${glucoseVal} mg/dL（食後通知を完了）`);
    } else {
      showToast(`${glucoseVal} mg/dL を記録しました`);
    }
  }

  // ---------- Post-Meal Reminders (1h & 2h after before-meal entry) ----------
  const MEAL_BEFORE_TO_AFTER = {
    breakfast_before: 'breakfast_after',
    lunch_before: 'lunch_after',
    dinner_before: 'dinner_after',
  };

  function getActiveReminders() {
    const now = Date.now();
    // Auto-expire reminders older than 6 hours past due so stale bars don't linger forever
    return (state.reminders || []).filter((r) => !r.dismissed && now - r.dueTs < 6 * 3600000);
  }

  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
    return `${pad2(m)}:${pad2(s)}`;
  }

  async function saveReminders() {
    state.reminders = getActiveReminders();
    await Storage.saveMeta('reminders', state.reminders).catch(() => {});
  }

  function isNtfyReady() {
    const s = state.settings;
    return Boolean(
      s.ntfyEnabled &&
      s.ntfyWorkerUrl &&
      /^https:\/\//.test(s.ntfyWorkerUrl) &&
      /^[A-Za-z0-9_-]{12,64}$/.test(s.ntfyTopic || '')
    );
  }

  function generateRandomTopic() {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let out = 'gluco_';
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const buf = new Uint8Array(20);
      crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length; i++) out += chars[buf[i] % chars.length];
    } else {
      for (let i = 0; i < 20; i++) out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
  }

  function buildNtfyHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (state.settings.ntfyAuthKey) {
      headers['X-Auth-Key'] = state.settings.ntfyAuthKey;
    }
    return headers;
  }

  async function postNtfySchedule(item) {
    const base = state.settings.ntfyWorkerUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/schedule`, {
      method: 'POST',
      headers: buildNtfyHeaders(),
      body: JSON.stringify({
        topic: state.settings.ntfyTopic,
        title: item.title,
        message: item.message,
        delaySec: item.delaySec,
        priority: Number(state.settings.ntfyPriority) || 5,
        click: item.click,
        sequenceId: item.sequenceId,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data.id || item.sequenceId || null;
  }

  async function cancelNtfyReminders(list) {
    if (!isNtfyReady()) return;
    const base = state.settings.ntfyWorkerUrl.replace(/\/+$/, '');
    for (const r of list || []) {
      if (!r || !r.ntfyMsgId) continue;
      fetch(`${base}/cancel`, {
        method: 'POST',
        headers: buildNtfyHeaders(),
        body: JSON.stringify({
          topic: state.settings.ntfyTopic,
          id: r.ntfyMsgId,
        }),
      }).catch(() => {});
    }
  }

  async function scheduleNtfyForReminders(reminders) {
    if (!isNtfyReady() || !Array.isArray(reminders) || reminders.length === 0) return;
    const baseUrl = `${location.origin}${location.pathname}`;
    let okCount = 0;
    let failCount = 0;

    for (const r of reminders) {
      const delaySec = Math.round((r.dueTs - Date.now()) / 1000);
      if (delaySec < 10 || delaySec > 86400) continue;
      const targetLabel = Storage.getTimingMeta(r.targetTiming).label;
      const seqId = `gl_${String(r.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}`;
      try {
        const msgId = await postNtfySchedule({
          title: `血糖測定（${targetLabel} ${r.offsetHours}時間後）`,
          message: `食後${r.offsetHours}時間の測定時刻です。タップして「${targetLabel}」を記録しましょう。`,
          delaySec,
          click: `${baseUrl}?timing=${encodeURIComponent(r.targetTiming)}`,
          sequenceId: seqId,
        });
        r.ntfyMsgId = msgId;
        okCount++;
      } catch (err) {
        failCount++;
        console.warn('ntfy schedule failed:', err);
      }
    }

    if (okCount > 0) {
      await saveReminders();
      renderReminderBar();
      showToast(failCount === 0
        ? `自動強通知を${okCount}件セットしました ✓`
        : `強通知を${okCount}件セット（${failCount}件失敗）`);
    } else if (failCount > 0) {
      showToast('強通知の予約に失敗しました（ネット接続やWorker設定を確認）');
    }
  }

  async function handleRemindersAfterSave(rec) {
    const now = Date.now();

    // 1. Before-meal record -> schedule 1h and 2h post-meal reminders
    if (MEAL_BEFORE_TO_AFTER[rec.timing]) {
      if (!state.settings.postMealReminderEnabled) return 'none';
      const targetTiming = MEAL_BEFORE_TO_AFTER[rec.timing];
      const previous = getActiveReminders();
      const next = [];
      for (const offsetHours of [1, 2]) {
        const dueTs = rec.timestamp + offsetHours * 3600000;
        if (dueTs > now) {
          next.push({
            id: Storage.generateId(),
            mealTiming: rec.timing,
            targetTiming,
            offsetHours,
            baseTs: rec.timestamp,
            dueTs,
            notified: false,
            dismissed: false,
            ntfyMsgId: null,
          });
        }
      }
      if (next.length === 0) return 'none';
      if (previous.length > 0) cancelNtfyReminders(previous);
      state.reminders = next;
      await saveReminders();
      renderReminderBar();

      if (isNtfyReady() && state.settings.postMealClockMode === 'ntfy') {
        scheduleNtfyForReminders(state.reminders);
        return 'scheduled_ntfy';
      }
      return 'scheduled';
    }

    // 2. Post-meal record -> auto-complete matching reminder(s) & cancel scheduled ntfy
    const active = getActiveReminders();
    if (active.length > 0 && (rec.timing === 'breakfast_after' || rec.timing === 'lunch_after' || rec.timing === 'dinner_after')) {
      const toCancel = [];
      let changed = false;
      for (const rem of active) {
        if (rem.targetTiming !== rec.timing) continue;
        const elapsedMin = (rec.timestamp - rem.baseTs) / 60000;
        if (elapsedMin >= -10 && elapsedMin <= 240) {
          if (rem.offsetHours === 1 || elapsedMin >= 90) {
            rem.dismissed = true;
            toCancel.push(rem);
            changed = true;
          }
        }
      }
      if (changed) {
        if (toCancel.length > 0) cancelNtfyReminders(toCancel);
        await saveReminders();
        renderReminderBar();
        return 'completed';
      }
    }

    return 'none';
  }

  function playReminderChime() {
    if (!state.settings.postMealReminderSound) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const notes = [880, 1174.66];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t = ctx.currentTime + idx * 0.16;
        gain.gain.setValueAtTime(0.001, t);
        gain.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.3);
      });
      setTimeout(() => ctx.close().catch(() => {}), 800);
    } catch (_e) {
      // ignore audio autoplay blocks
    }
  }

  async function fireBrowserNotification(title, body, targetTiming, tag) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
    try {
      if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, {
            body,
            icon: 'assets/icon-192.png',
            badge: 'assets/icon-192.png',
            tag: tag || 'glucolog-postmeal',
            renotify: true,
            vibrate: [200, 100, 200],
            data: { targetTiming: targetTiming || '' },
          });
          return true;
        }
      }
      new Notification(title, { body, icon: 'assets/icon-192.png', tag: tag || 'glucolog-postmeal' });
      return true;
    } catch (_e) {
      return false;
    }
  }

  async function checkDueReminders() {
    const active = getActiveReminders();
    if (active.length !== state.reminders.length) {
      await saveReminders();
    }
    const now = Date.now();
    let changed = false;

    for (const rem of active) {
      if (!rem.notified && now >= rem.dueTs) {
        rem.notified = true;
        changed = true;
        const targetLabel = Storage.getTimingMeta(rem.targetTiming).label;
        const title = `食後${rem.offsetHours}時間の測定時刻です`;
        const body = `「${targetLabel}」の血糖値を記録しましょう`;

        fireBrowserNotification(title, body, rem.targetTiming, `postmeal-${rem.id}`);
        if (navigator.vibrate) {
          try { navigator.vibrate([200, 100, 200]); } catch (_e) {}
        }
        playReminderChime();
        showToast(`⏰ ${title}（${targetLabel}）`);
      }
    }

    if (changed) {
      await saveReminders();
    }
    renderReminderBar();
  }

  function formatIcsDateUtc(ts) {
    const d = new Date(ts);
    return (
      `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
      `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
    );
  }

  function escapeIcsText(str) {
    return String(str == null ? '' : str)
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
  }

  function buildGoogleCalendarUrl(dueTs, title, details) {
    // 5-minute event ending shortly after the due time (no health values included)
    const startUtc = formatIcsDateUtc(dueTs);
    const endUtc = formatIcsDateUtc(dueTs + 5 * 60000);
    const params = new URLSearchParams({
      action: 'TEMPLATE',
      text: title,
      dates: `${startUtc}/${endUtc}`,
      details: details || '血糖ログからの食後測定リマインダー',
    });
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

  function buildPostMealIcsContent(reminders) {
    const nowStamp = formatIcsDateUtc(Date.now());
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//GlucoLog//PostMealReminder//JA',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ];
    for (const r of reminders) {
      const targetLabel = Storage.getTimingMeta(r.targetTiming).label;
      const summary = `血糖測定（${targetLabel} ${r.offsetHours}時間後）`;
      const desc = `血糖ログの食後測定リマインダーです。「${targetLabel}」で記録しましょう。`;
      const uid = `glucolog-${r.id}@local`;
      lines.push(
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${nowStamp}`,
        `DTSTART:${formatIcsDateUtc(r.dueTs)}`,
        `DTEND:${formatIcsDateUtc(r.dueTs + 5 * 60000)}`,
        `SUMMARY:${escapeIcsText(summary)}`,
        `DESCRIPTION:${escapeIcsText(desc)}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeIcsText(summary)}`,
        'TRIGGER:PT0S',
        'END:VALARM',
        'END:VEVENT'
      );
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  }

  function downloadPostMealIcs() {
    const list = getActiveReminders()
      .filter((r) => !r.dismissed && r.dueTs > Date.now() - 60000)
      .sort((a, b) => a.dueTs - b.dueTs);
    if (list.length === 0) {
      showToast('有効な食後リマインダーがありません');
      return;
    }
    const ics = buildPostMealIcsContent(list);
    downloadBlob(ics, `血糖測定リマインダー_${toDateInputValue(new Date())}.ics`, 'text/calendar;charset=utf-8');
    showToast(`${list.length}件の通知付きカレンダー(.ics)を出力しました`);
  }

  function buildAndroidAlarmIntentUrl(dueTs, label) {
    const d = new Date(dueTs);
    const hour = d.getHours();
    const minutes = d.getMinutes();
    const msg = encodeURIComponent(String(label || '食後血糖測定'));
    return `intent:#Intent;action=android.intent.action.SET_ALARM;package=com.google.android.deskclock;i.android.intent.extra.alarm.HOUR=${hour};i.android.intent.extra.alarm.MINUTES=${minutes};S.android.intent.extra.alarm.MESSAGE=${msg};B.android.intent.extra.alarm.SKIP_UI=false;end`;
  }

  function buildAndroidTimerIntentUrl(dueTs, label) {
    // Android AlarmClock.ACTION_SET_TIMER uses the extra.alarm.* constant names
    const lengthSec = Math.max(60, Math.min(86400, Math.round((dueTs - Date.now()) / 1000)));
    const msg = encodeURIComponent(String(label || '食後血糖測定'));
    return `intent:#Intent;action=android.intent.action.SET_TIMER;package=com.google.android.deskclock;i.android.intent.extra.alarm.LENGTH=${lengthSec};S.android.intent.extra.alarm.MESSAGE=${msg};B.android.intent.extra.alarm.SKIP_UI=false;end`;
  }

  function openAlarmModal(reminders) {
    const list = (reminders || getActiveReminders())
      .filter((r) => !r.dismissed && r.dueTs > Date.now() - 60000)
      .sort((a, b) => a.dueTs - b.dueTs);
    if (list.length === 0) return;

    const targetLabel = Storage.getTimingMeta(list[0].targetTiming).label;
    const mode = state.settings.postMealClockMode || 'calendar';
    const isAndroid = /Android/i.test(navigator.userAgent || '');

    if (mode === 'calendar') {
      $('alarmModalTitle').textContent = '📅 食後カレンダー通知を追加';
      $('alarmModalLead').textContent = `「${targetLabel}」の予定をカレンダーに追加すると、画面オフでも確実に通知され、過去の予定も自動で整理されます。`;

      const timesPreview = list
        .map((r) => {
          const d = new Date(r.dueTs);
          return `${r.offsetHours}h後 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        })
        .join(' / ');

      const gcalLinks = list
        .map((r) => {
          const d = new Date(r.dueTs);
          const clockStr = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          const msgText = `血糖測定（${targetLabel} ${r.offsetHours}時間後）`;
          const href = buildGoogleCalendarUrl(r.dueTs, msgText, `血糖ログのリマインダーです。「${targetLabel}」で記録しましょう。`);
          return `
            <a class="alarm-link-btn is-secondary" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" data-alarm-link="1">
              <span class="alarm-link-main">
                <span class="alarm-link-title">${r.offsetHours}時間後（${clockStr}）を追加</span>
                <span class="alarm-link-sub">Googleカレンダーで直接開く</span>
              </span>
              <span class="alarm-link-badge">開く</span>
            </a>
          `;
        })
        .join('');

      $('alarmBtnList').innerHTML = `
        <button type="button" class="alarm-link-btn" id="downloadIcsBtn" style="width:100%;text-align:left;">
          <span class="alarm-link-main">
            <span class="alarm-link-title">📅 ${list.length}件まとめて追加（.ics）</span>
            <span class="alarm-link-sub">${escapeHtml(timesPreview)}・開始時刻ちょうど通知付き</span>
          </span>
          <span class="alarm-link-badge">おすすめ</span>
        </button>
        <div class="alarm-or-divider">または Googleカレンダーを直接開く</div>
        ${gcalLinks}
      `;

      const icsBtn = $('downloadIcsBtn');
      if (icsBtn) {
        icsBtn.addEventListener('click', () => {
          downloadPostMealIcs();
          icsBtn.classList.add('is-opened');
          const badge = icsBtn.querySelector('.alarm-link-badge');
          if (badge) badge.textContent = '出力済み';
        });
      }

      $('alarmHint').textContent = '※Googleカレンダーの直接リンクを使う場合、カレンダー設定の「デフォルトの通知」を「開始時刻（0分前）」にしておくと時間ちょうどに鳴ります。';
      $('alarmModal').hidden = false;
      return;
    }

    const isTimer = mode === 'timer';
    $('alarmModalTitle').textContent = isTimer ? '⏱ 食後タイマーをセット' : '⏰ 食後アラームをセット';
    $('alarmModalLead').textContent = isTimer
      ? `Androidの「時計」タイマーに「${targetLabel}」をセットします（機種によってブロックされる場合があります）。`
      : `Androidの「時計」アラームに「${targetLabel}」を登録します（機種によってブロックされる場合があります）。`;

    $('alarmBtnList').innerHTML = list
      .map((r) => {
        const d = new Date(r.dueTs);
        const clockStr = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        const remainMin = Math.max(1, Math.round((r.dueTs - Date.now()) / 60000));
        const msgText = `血糖測定（${targetLabel} ${r.offsetHours}時間後）`;
        const href = isTimer
          ? buildAndroidTimerIntentUrl(r.dueTs, msgText)
          : buildAndroidAlarmIntentUrl(r.dueTs, msgText);
        const titleText = isTimer
          ? `⏱ ${r.offsetHours}時間後（${remainMin}分 / ${clockStr}頃）`
          : `⏰ ${r.offsetHours}時間後（${clockStr}）`;
        const badgeText = isTimer ? '時計を開く' : '時計でセット';
        return `
          <a class="alarm-link-btn" href="${escapeHtml(href)}" data-alarm-link="1">
            <span class="alarm-link-main">
              <span class="alarm-link-title">${escapeHtml(titleText)}</span>
              <span class="alarm-link-sub">ラベル: ${escapeHtml(msgText)}</span>
            </span>
            <span class="alarm-link-badge">${escapeHtml(badgeText)}</span>
          </a>
        `;
      })
      .join('');

    $('alarmHint').textContent = isAndroid
      ? '※時計アプリが反応しない場合は「薬・設定」で「カレンダー連携（確実・推奨）」へ切り替えてください。'
      : '※このボタンはAndroidの「時計」アプリ連携用です。PC・iPhoneでは「カレンダー連携」をお使いください。';

    $('alarmModal').hidden = false;
  }

  function renderReminderBar() {
    const bar = $('reminderBar');
    if (!bar) return;
    const active = getActiveReminders().sort((a, b) => a.dueTs - b.dueTs);

    if (active.length === 0) {
      bar.hidden = true;
      bar.innerHTML = '';
      bar.classList.remove('is-due');
      return;
    }

    const now = Date.now();
    const anyDue = active.some((r) => now >= r.dueTs);
    const anyFuture = active.some((r) => now < r.dueTs);
    bar.hidden = false;
    bar.classList.toggle('is-due', anyDue);

    const pillsHtml = active
      .map((r) => {
        const diff = r.dueTs - now;
        const isDue = diff <= 0;
        const dueDate = new Date(r.dueTs);
        const clockStr = `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`;
        const timeText = isDue
          ? `測定時刻 (${clockStr})`
          : `あと${formatCountdown(diff)}`;
        return `<span class="rem-pill ${isDue ? 'is-due' : ''}">${isDue ? '⏰' : '⏱'} ${r.offsetHours}h後 <span class="rem-pill-time">${escapeHtml(timeText)}</span></span>`;
      })
      .join('');

    const primaryTarget = active[0].targetTiming;

    const mode = state.settings.postMealClockMode || 'calendar';
    const isAutoNtfy = mode === 'ntfy' && isNtfyReady();
    const clockBtnLabel = mode === 'alarm' ? 'アラーム' : (mode === 'timer' ? 'タイマー' : 'カレンダー');
    bar.innerHTML = `
      <div class="reminder-chips">${pillsHtml}</div>
      <div class="reminder-actions">
        ${anyDue ? `<button type="button" class="rem-action-btn" data-rem-record="${escapeHtml(primaryTarget)}">記録する</button>` : ''}
        ${anyFuture && !isAutoNtfy ? `<button type="button" class="rem-action-btn is-ghost" data-rem-alarm="1">${clockBtnLabel}</button>` : ''}
        <button type="button" class="rem-close-btn" data-rem-clear="1" aria-label="リマインダーを消す" title="リマインダーを消す">×</button>
      </div>
    `;
  }

  function updateNotifPermUI() {
    const statusEl = $('notifPermStatus');
    const reqBtn = $('requestNotifPermBtn');
    const testBtn = $('testNotifBtn');
    if (!statusEl) return;

    if (typeof Notification === 'undefined') {
      statusEl.textContent = 'ブラウザ通知：この環境は未対応です（アプリ内表示のみ）';
      if (reqBtn) reqBtn.disabled = true;
      if (testBtn) testBtn.disabled = true;
      return;
    }

    const p = Notification.permission;
    if (p === 'granted') {
      statusEl.textContent = 'ブラウザ通知：許可済み（有効）';
      if (reqBtn) { reqBtn.disabled = true; reqBtn.textContent = '許可済み'; }
      if (testBtn) testBtn.disabled = false;
    } else if (p === 'denied') {
      statusEl.textContent = 'ブラウザ通知：ブロックされています（Chromeのサイト設定で許可してください）';
      if (reqBtn) { reqBtn.disabled = true; reqBtn.textContent = 'ブロック中'; }
      if (testBtn) testBtn.disabled = true;
    } else {
      statusEl.textContent = 'ブラウザ通知：未設定（「通知を許可する」を押すと通知できます）';
      if (reqBtn) { reqBtn.disabled = false; reqBtn.textContent = '通知を許可する'; }
      if (testBtn) testBtn.disabled = false;
    }
  }

  async function requestBrowserNotificationPermission() {
    if (typeof Notification === 'undefined') {
      showToast('このブラウザは通知に対応していません');
      return;
    }
    try {
      const result = await Notification.requestPermission();
      updateNotifPermUI();
      renderReminderBar();
      if (result === 'granted') {
        showToast('ブラウザ通知を有効にしました');
      } else if (result === 'denied') {
        showToast('通知がブロックされています（設定から変更できます）');
      }
    } catch (_e) {
      showToast('通知許可のリクエストに失敗しました');
    }
  }

  function jumpToPostMealEntry(targetTiming) {
    switchView('home');
    state.entryDateTimeManual = false;
    setEntryToNow();
    if (targetTiming && Storage.TIMING_OPTIONS.some((t) => t.id === targetTiming)) {
      state.entryTiming = targetTiming;
      state.entryTimingManual = true;
      renderEntryTimingChips();
    }
    const input = $('entryGlucose');
    if (input) input.focus();
  }

  // ---------- Header & Home HbA1c Rendering ----------
  function renderHbA1cHtml(res, detailed) {
    if (!res.ready) {
      const daysPct = Math.round(res.daysProgress * 100);
      const countPct = Math.round(res.countProgress * 100);
      const needs = [];
      if (res.missingDays > 0) needs.push(`あと${res.missingDays}日`);
      if (res.missingCount > 0) needs.push(`あと${res.missingCount}回`);
      const needText = needs.length > 0 ? needs.join('・') : 'あと少し';

      return `
        <div class="hba1c-progress-box">
          <p class="hba1c-progress-msg">情報が集まると自動で計算されます（${needText}）</p>
          <div class="progress-row">
            <span>測定日数</span>
            <div class="progress-track"><div class="progress-fill" style="width:${daysPct}%"></div></div>
            <span style="text-align:right;font-variant-numeric:tabular-nums;">${res.uniqueDays} / ${res.minDays}日</span>
          </div>
          <div class="progress-row">
            <span>測定回数</span>
            <div class="progress-track"><div class="progress-fill" style="width:${countPct}%"></div></div>
            <span style="text-align:right;font-variant-numeric:tabular-nums;">${res.count} / ${res.minCount}回</span>
          </div>
          <p class="medical-note">直近${res.windowDays}日間で${res.minDays}日以上・${res.minCount}回以上の記録が集まると推定HbA1cを算出します。MySugrのExcelを取り込むとすぐに表示できます。</p>
        </div>
      `;
    }

    const statusToneClass =
      res.status.tone === 'good' || res.status.tone === 'normal'
        ? 'badge-good'
        : res.status.tone === 'warn'
        ? 'badge-warn'
        : 'badge-high';

    const extraRows = detailed
      ? `
        <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:grid;grid-template-columns:repeat(2,1fr);gap:10px;font-size:13px;">
          <div><span class="hm-label">GMI指標（CGM近似）</span><div class="hm-val">${res.gmi.toFixed(1)}%</div></div>
          <div><span class="hm-label">変動係数 (CV)</span><div class="hm-val">${res.cv.toFixed(1)}% <span style="font-size:11px;font-weight:500;color:var(--text-muted);">${res.cv <= 36 ? '安定' : '変動大'}</span></div></div>
          <div><span class="hm-label">対象期間</span><div class="hm-val" style="font-size:13px;">${formatDateSlash(res.startDate)} 〜 ${formatDateSlash(res.endDate)}</div></div>
          <div><span class="hm-label">算出根拠</span><div class="hm-val" style="font-size:13px;">${res.uniqueDays}日間・${res.count}回測定</div></div>
        </div>
      `
      : '';

    return `
      <div class="hba1c-hero">
        <div>
          <div class="hba1c-main-num">
            <span class="hba1c-value">${res.eHbA1c.toFixed(1)}</span>
            <span class="hba1c-pct">%</span>
          </div>
          <div style="margin-top:5px;">
            <span class="badge ${statusToneClass}">${res.status.label}</span>
          </div>
        </div>
        <div class="hba1c-metrics">
          <div class="hm-item">
            <span class="hm-label">平均血糖値</span>
            <span class="hm-val">${Math.round(res.mean)} mg/dL</span>
          </div>
          <div class="hm-item">
            <span class="hm-label">目標内率</span>
            <span class="hm-val">${Math.round(res.tir.inRangePct)}%</span>
          </div>
          <div class="hm-item">
            <span class="hm-label">測定数</span>
            <span class="hm-val">${res.count}回/${res.uniqueDays}日</span>
          </div>
        </div>
      </div>
      ${extraRows}
      ${res.biasNote ? `<p class="medical-note" style="color:#92400E;background:#FFFBEB;padding:6px 9px;border-radius:7px;margin-top:8px;">⚠ ${escapeHtml(res.biasNote)}</p>` : ''}
      <p class="medical-note">※ADAG式 (平均血糖+46.7)÷28.7 による参考推定値です（GMIはCGM向けの近似式のため数値に差が出ることがあります）。診断や治療の判断は医療機関の検査値をご確認ください。</p>
    `;
  }

  function renderHomeSummary() {
    const hba1c = Analytics.computeHbA1c(state.records, state.settings);

    // Header pill
    $('headerHba1cVal').textContent = hba1c.ready ? `${hba1c.eHbA1c.toFixed(1)}%` : `${hba1c.count}/${hba1c.minCount}回`;

    // Home HbA1c Card
    const rangeText = hba1c.ready
      ? `${formatDateSlash(hba1c.startDate)} 〜 ${formatDateSlash(hba1c.endDate)}（${hba1c.windowDays}日間）`
      : `直近${hba1c.windowDays}日間の記録から算出`;
    $('homeHba1cRange').textContent = rangeText;

    const confBadge = $('homeHba1cConfidence');
    if (hba1c.ready) {
      confBadge.textContent = hba1c.confidence.label;
      confBadge.className = 'badge ' + (hba1c.confidence.level === 'high' ? 'badge-good' : hba1c.confidence.level === 'medium' ? 'badge' : 'badge-warn');
    } else {
      confBadge.textContent = 'データ収集中';
      confBadge.className = 'badge';
    }
    $('homeHba1cBody').innerHTML = renderHbA1cHtml(hba1c, false);

    // Recent Records (latest 8)
    const recentList = $('homeRecentList');
    const recent = state.records.slice(0, 8);
    $('homeRecentSub').textContent = state.records.length > 0 ? `全${state.records.length.toLocaleString()}件中 最新${recent.length}件` : 'まだ記録がありません';

    if (recent.length === 0) {
      recentList.innerHTML = `<div class="empty-box">左のフォームから記録するか、右上の「MySugr取込」から過去のExcelデータを取り込めます。</div>`;
      return;
    }

    recentList.innerHTML = recent
      .map((r) => {
        const zone = Analytics.getGlucoseZone(r.glucose, state.settings);
        const timing = Storage.getTimingMeta(r.timing).label;
        const medsText = (r.medications || []).map((m) => `${m.name} ${formatCount(m.count)}${m.unit || '錠'}`).join('・');
        const subParts = [];
        if (medsText) subParts.push(`💊 ${medsText}`);
        if (r.extraTags && r.extraTags.length) subParts.push(r.extraTags.join('・'));
        if (r.note) subParts.push(r.note);
        return `
          <div class="recent-item" data-edit-id="${escapeHtml(r.id)}" title="クリックして編集">
            <div class="recent-left">
              <div class="val-pill zone-${zone.id}">${r.glucose}</div>
              <div class="recent-meta">
                <div class="recent-top">
                  <span class="recent-dt">${formatDateTimeShort(r.timestamp)}</span>
                  <span class="timing-tag">${escapeHtml(timing)}</span>
                </div>
                ${subParts.length > 0 ? `<div class="recent-sub">${escapeHtml(subParts.join(' / '))}</div>` : ''}
              </div>
            </div>
            <span style="color:var(--text-muted);font-size:13px;">›</span>
          </div>
        `;
      })
      .join('');
  }

  function renderHomeChart() {
    const canvas = $('homeTrendCanvas');
    if (!canvas || state.view !== 'home') return;
    const subset = filterByPeriod(state.records, state.homeChartDays);
    if (subset.length > 0) {
      const oldest = new Date(subset[subset.length - 1].timestamp);
      const newest = new Date(subset[0].timestamp);
      $('homeChartSub').textContent = `${formatDateSlash(oldest)} 〜 ${formatDateSlash(newest)}（${subset.length}件）`;
    } else {
      $('homeChartSub').textContent = `直近${state.homeChartDays}日間`;
    }
    Charts.renderTrendChart(canvas, subset, state.settings, { compact: true });
  }

  // ---------- Analytics View ----------
  function getFilteredAnalyticsRecords() {
    let list = filterByPeriod(state.records, state.analyticsDays);
    const tf = state.analyticsTiming;
    if (tf === 'before') {
      list = list.filter((r) => Storage.getTimingMeta(r.timing).group === 'before');
    } else if (tf === 'after') {
      list = list.filter((r) => Storage.getTimingMeta(r.timing).group === 'after');
    } else if (tf !== 'all') {
      list = list.filter((r) => r.timing === tf);
    }
    return list;
  }

  function renderAnalytics() {
    if (state.view !== 'charts') return;
    const filtered = getFilteredAnalyticsRecords();
    const stats = Analytics.computeBasicStats(filtered, state.settings);

    // KPI Cards
    const kpiGrid = $('analyticsKpiGrid');
    if (stats.count === 0) {
      kpiGrid.innerHTML = `
        <div class="kpi-card"><div class="kpi-label">平均血糖値</div><div class="kpi-val">--</div></div>
        <div class="kpi-card"><div class="kpi-label">目標範囲内 (TIR)</div><div class="kpi-val">--</div></div>
        <div class="kpi-card"><div class="kpi-label">最高 / 最低</div><div class="kpi-val">--</div></div>
        <div class="kpi-card"><div class="kpi-label">標準偏差 / CV</div><div class="kpi-val">--</div></div>
      `;
    } else {
      kpiGrid.innerHTML = `
        <div class="kpi-card">
          <div class="kpi-label">平均血糖値（${stats.count}回・${stats.uniqueDays}日）</div>
          <div class="kpi-val" style="color:var(--accent)">${Math.round(stats.mean)}<span class="kpi-unit">mg/dL</span></div>
          <div class="kpi-sub">参考eHbA1c: ${Analytics.calcAdagHbA1c(stats.mean).toFixed(1)}%</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">目標範囲内率（TIR）</div>
          <div class="kpi-val">${Math.round(stats.tir.inRangePct)}<span class="kpi-unit">%</span></div>
          <div class="kpi-sub">${stats.tir.inRange} / ${stats.count}回が目標内</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">最高 / 最低</div>
          <div class="kpi-val">${stats.max}<span class="kpi-unit">/ ${stats.min}</span></div>
          <div class="kpi-sub">幅: ${stats.max - stats.min} mg/dL</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">ばらつき（SD / CV）</div>
          <div class="kpi-val">±${Math.round(stats.sd)}<span class="kpi-unit">(${stats.cv.toFixed(0)}%)</span></div>
          <div class="kpi-sub">${stats.cv <= 36 ? '安定した推移です' : 'やや変動が大きめです'}</div>
        </div>
      `;
    }

    // TIR Bar
    $('tirRangeLabel').textContent = `目標範囲: ${state.settings.lowThreshold}〜${state.settings.highThreshold} mg/dL`;
    const tirWrap = $('tirBarWrap');
    if (stats.count === 0) {
      tirWrap.innerHTML = `<div class="empty-box" style="padding:10px;">対象期間のデータがありません</div>`;
    } else {
      const t = stats.tir;
      tirWrap.innerHTML = `
        <div class="tir-stacked">
          <div class="tir-seg" style="width:${t.lowPct}%;background:var(--low);" title="低血糖 ${t.low}回"></div>
          <div class="tir-seg" style="width:${t.inRangePct}%;background:var(--normal);" title="目標内 ${t.inRange}回"></div>
          <div class="tir-seg" style="width:${t.elevatedPct}%;background:var(--elevated);" title="やや高め ${t.elevated}回"></div>
          <div class="tir-seg" style="width:${t.highPct}%;background:var(--high);" title="高め ${t.high}回"></div>
        </div>
        <div class="tir-legend">
          <span class="leg-item"><i class="leg-dot" style="background:var(--low)"></i>低血糖 (&lt;${state.settings.lowThreshold}): <strong>${t.lowPct.toFixed(1)}%</strong> (${t.low}回)</span>
          <span class="leg-item"><i class="leg-dot" style="background:var(--normal)"></i>目標内: <strong>${t.inRangePct.toFixed(1)}%</strong> (${t.inRange}回)</span>
          <span class="leg-item"><i class="leg-dot" style="background:var(--elevated)"></i>やや高め: <strong>${t.elevatedPct.toFixed(1)}%</strong> (${t.elevated}回)</span>
          <span class="leg-item"><i class="leg-dot" style="background:var(--high)"></i>高め (&gt;${state.settings.veryHighThreshold}): <strong>${t.highPct.toFixed(1)}%</strong> (${t.high}回)</span>
        </div>
      `;
    }

    // Timing Breakdown
    const breakdown = Analytics.computeTimingBreakdown(filtered, state.settings);
    const tbEl = $('timingBreakdownList');
    if (breakdown.length === 0) {
      tbEl.innerHTML = `<div class="empty-box">表示できるデータがありません</div>`;
    } else {
      const maxMean = Math.max(...breakdown.map((b) => b.mean), 180);
      tbEl.innerHTML = breakdown
        .map((b) => {
          const pct = Math.min(100, (b.mean / maxMean) * 100);
          return `
            <div class="tb-row">
              <div class="tb-label">${escapeHtml(b.label)}</div>
              <div class="tb-bar-track">
                <div class="tb-bar-fill" style="width:${pct}%;background:${b.zone.color};"></div>
              </div>
              <div class="tb-nums">
                <strong style="color:${b.zone.color}">${Math.round(b.mean)}</strong>
                <span style="color:var(--text-muted);font-size:11.5px;"> (${b.count}回)</span>
              </div>
            </div>
          `;
        })
        .join('');
    }

    // Detailed HbA1c panel
    const hba1cDetail = Analytics.computeHbA1c(state.records, state.settings, state.hba1cDetailWindow);
    $('analyticsHba1cDetail').innerHTML = renderHbA1cHtml(hba1cDetail, true);

    // Draw Canvas charts on next frame so layout widths are final
    requestAnimationFrame(() => {
      Charts.renderTrendChart($('mainTrendCanvas'), filtered, state.settings, { compact: false });
      Charts.renderTimeOfDayChart($('timeOfDayCanvas'), filtered, state.settings);
      Charts.renderMonthlyChart($('monthlyCanvas'), Analytics.computeMonthlySeries(state.records));
    });
  }

  // ---------- Records Table View ----------
  function populateTableMedFilter() {
    const sel = $('tableMedFilter');
    const prev = sel.value;
    const medNames = new Set(state.medications.map((m) => m.name));
    for (const r of state.records) {
      for (const m of r.medications || []) medNames.add(m.name);
    }
    const sorted = Array.from(medNames).sort();
    sel.innerHTML =
      `<option value="all">服薬：すべて</option><option value="with_meds">服薬ありのみ</option>` +
      sorted.map((name) => `<option value="med:${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
    if (Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    } else {
      sel.value = 'all';
      state.tableMed = 'all';
    }
  }

  function getFilteredTableRecords() {
    let list = filterByPeriod(state.records, state.tablePeriod);

    if (state.tableTiming !== 'all') {
      list = list.filter((r) => r.timing === state.tableTiming);
    }
    if (state.tableZone !== 'all') {
      list = list.filter((r) => Analytics.getGlucoseZone(r.glucose, state.settings).id === state.tableZone);
    }
    if (state.tableMed === 'with_meds') {
      list = list.filter((r) => r.medications && r.medications.length > 0);
    } else if (state.tableMed.startsWith('med:')) {
      const targetName = state.tableMed.slice(4);
      list = list.filter((r) => (r.medications || []).some((m) => m.name === targetName));
    }

    const q = state.tableSearch.trim().toLowerCase();
    if (q) {
      list = list.filter((r) => {
        const hay = [
          formatDateTimeFull(r.timestamp),
          String(r.glucose),
          Storage.getTimingMeta(r.timing).label,
          ...(r.extraTags || []),
          ...(r.medications || []).map((m) => m.name),
          r.note || '',
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }

    const sorted = [...list];
    if (state.tableSort === 'date_desc') sorted.sort((a, b) => b.timestamp - a.timestamp);
    else if (state.tableSort === 'date_asc') sorted.sort((a, b) => a.timestamp - b.timestamp);
    else if (state.tableSort === 'glucose_desc') sorted.sort((a, b) => b.glucose - a.glucose);
    else if (state.tableSort === 'glucose_asc') sorted.sort((a, b) => a.glucose - b.glucose);
    return sorted;
  }

  function renderTable() {
    populateTableMedFilter();
    const list = getFilteredTableRecords();
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / state.tablePageSize));
    if (state.tablePage > totalPages) state.tablePage = totalPages;

    const start = (state.tablePage - 1) * state.tablePageSize;
    const pageRows = list.slice(start, start + state.tablePageSize);

    const avgText =
      total > 0
        ? `（平均 ${Math.round(list.reduce((s, r) => s + r.glucose, 0) / total)} mg/dL）`
        : '';
    $('tableCountInfo').textContent = `${total.toLocaleString()}件 ${avgText}`;

    const tbody = $('recordsTableBody');
    if (pageRows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-box">条件に一致する記録がありません</td></tr>`;
    } else {
      tbody.innerHTML = pageRows
        .map((r) => {
          const zone = Analytics.getGlucoseZone(r.glucose, state.settings);
          const timing = Storage.getTimingMeta(r.timing).label;
          const medsHtml = (r.medications || [])
            .map((m) => `<span class="table-med-pill">${escapeHtml(m.name)} ${formatCount(m.count)}${escapeHtml(m.unit || '錠')}</span>`)
            .join('');
          const tagsHtml = (r.extraTags || []).map((t) => `<span class="table-extra-tag">${escapeHtml(t)}</span>`).join('');
          const noteHtml = r.note ? `<span>${escapeHtml(r.note)}</span>` : '';

          return `
            <tr>
              <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${formatDateTimeFull(r.timestamp)}</td>
              <td class="num-col"><span class="val-pill zone-${zone.id}" style="display:inline-block;min-width:52px;font-size:14px;padding:3px 7px;">${r.glucose}</span></td>
              <td><span class="timing-tag">${escapeHtml(timing)}</span></td>
              <td>${medsHtml || '<span style="color:var(--text-muted)">—</span>'}</td>
              <td>${tagsHtml}${noteHtml || (!tagsHtml ? '<span style="color:var(--text-muted)">—</span>' : '')}</td>
              <td class="act-col">
                <button type="button" class="btn-ghost-xs" data-edit-id="${escapeHtml(r.id)}">編集</button>
              </td>
            </tr>
          `;
        })
        .join('');
    }

    const pag = $('tablePagination');
    if (total <= state.tablePageSize) {
      pag.innerHTML = `<span>全 ${total.toLocaleString()} 件を表示</span><div></div>`;
    } else {
      pag.innerHTML = `
        <span>${start + 1}〜${Math.min(start + state.tablePageSize, total)}件 / 全${total.toLocaleString()}件（${state.tablePage}/${totalPages}ページ）</span>
        <div class="page-btns">
          <button type="button" class="btn btn-outline btn-sm" id="prevPageBtn" ${state.tablePage <= 1 ? 'disabled' : ''}>前へ</button>
          <button type="button" class="btn btn-outline btn-sm" id="nextPageBtn" ${state.tablePage >= totalPages ? 'disabled' : ''}>次へ</button>
        </div>
      `;
      const prevBtn = $('prevPageBtn');
      const nextBtn = $('nextPageBtn');
      if (prevBtn) prevBtn.addEventListener('click', () => { state.tablePage--; renderTable(); });
      if (nextBtn) nextBtn.addEventListener('click', () => { state.tablePage++; renderTable(); });
    }
  }

  // ---------- Settings & Medication Manager ----------
  function renderSettingsView() {
    // Medication Master List
    const listEl = $('medMasterList');
    if (state.medications.length === 0) {
      listEl.innerHTML = `<div class="empty-box">まだお薬が登録されていません。上のフォームから追加するか、MySugrのExcelを取り込むと自動登録されます。</div>`;
    } else {
      listEl.innerHTML = state.medications
        .map(
          (m, idx) => `
          <div class="med-master-row">
            <div class="med-master-info">
              <span class="med-dot" style="background:${safeColor(m.color)}"></span>
              <span class="med-master-name">${escapeHtml(m.name)}</span>
              <span class="med-master-default">標準: ${formatCount(m.defaultCount)}${escapeHtml(m.unit || '錠')}</span>
            </div>
            <div class="med-master-actions">
              <button type="button" class="btn-ghost-xs" data-med-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="上へ">↑</button>
              <button type="button" class="btn-ghost-xs" data-med-move="down" data-idx="${idx}" ${idx === state.medications.length - 1 ? 'disabled' : ''} title="下へ">↓</button>
              <button type="button" class="btn-ghost-xs" style="color:var(--low);" data-med-del="${escapeHtml(m.id)}">削除</button>
            </div>
          </div>
        `
        )
        .join('');
    }

    // Presets List
    const presetEl = $('presetMasterList');
    if (state.presets.length === 0) {
      presetEl.innerHTML = `<div class="empty-box" style="padding:14px;">セットは未登録です（例：「朝の薬」を作ると複数のお薬を1タップで選択できます）</div>`;
    } else {
      presetEl.innerHTML = state.presets
        .map((p) => {
          const names = (p.items || [])
            .map((it) => {
              const med = state.medications.find((m) => m.id === it.medId);
              return med ? `${med.name} ${formatCount(it.count || med.defaultCount)}${med.unit || '錠'}` : null;
            })
            .filter(Boolean)
            .join('、');
          return `
            <div class="med-master-row">
              <div>
                <div class="med-master-name">⚡ ${escapeHtml(p.name)}</div>
                <div class="card-sub">${escapeHtml(names || '薬が削除されています')}</div>
              </div>
              <button type="button" class="btn-ghost-xs" style="color:var(--low);" data-preset-del="${escapeHtml(p.id)}">削除</button>
            </div>
          `;
        })
        .join('');
    }

    // Settings Form
    $('setLow').value = state.settings.lowThreshold;
    $('setHigh').value = state.settings.highThreshold;
    $('setVeryHigh').value = state.settings.veryHighThreshold;
    $('setHba1cAnchor').value = state.settings.hba1cAnchor || 'latest';
    if ($('setReminderEnabled')) $('setReminderEnabled').checked = Boolean(state.settings.postMealReminderEnabled);
    if ($('setAlarmPrompt')) $('setAlarmPrompt').checked = Boolean(state.settings.postMealAlarmPrompt);
    if ($('setClockMode')) $('setClockMode').value = ['ntfy', 'calendar', 'alarm', 'timer'].includes(state.settings.postMealClockMode) ? state.settings.postMealClockMode : 'calendar';
    if ($('setReminderSound')) $('setReminderSound').checked = Boolean(state.settings.postMealReminderSound);
    if ($('setNtfyEnabled')) $('setNtfyEnabled').checked = Boolean(state.settings.ntfyEnabled);
    if ($('setNtfyWorkerUrl')) $('setNtfyWorkerUrl').value = state.settings.ntfyWorkerUrl || '';
    if ($('setNtfyTopic')) $('setNtfyTopic').value = state.settings.ntfyTopic || '';
    if ($('setNtfyAuthKey')) $('setNtfyAuthKey').value = state.settings.ntfyAuthKey || '';
    if ($('setNtfyPriority')) $('setNtfyPriority').value = String(state.settings.ntfyPriority || 5);
    if ($('ntfyConfigBox')) {
      $('ntfyConfigBox').hidden = state.settings.postMealClockMode !== 'ntfy' && !state.settings.ntfyEnabled;
    }
    updateNotifPermUI();
  }

  async function handleAddMedication(ev) {
    ev.preventDefault();
    const name = $('newMedName').value.trim();
    const count = Math.round(Number($('newMedCount').value) * 100) / 100;
    const unit = $('newMedUnit').value || '錠';
    if (!name) return;

    if (state.medications.some((m) => m.name === name)) {
      showToast(`「${name}」はすでに登録されています`);
      return;
    }

    const color = Storage.MED_COLORS[state.medications.length % Storage.MED_COLORS.length];
    state.medications.push({
      id: Storage.generateId(),
      name,
      defaultCount: count > 0 ? count : 1,
      unit,
      color,
    });

    await Storage.saveMeta('medications', state.medications);
    $('newMedName').value = '';
    $('newMedCount').value = '1';
    renderSettingsView();
    renderEntryMedChips();
    showToast(`「${name} ${formatCount(count)}${unit}」を登録しました`);
  }

  // ---------- Edit Record Modal ----------
  function openEditModal(recId) {
    const rec = state.records.find((r) => r.id === recId);
    if (!rec) return;

    $('editRecId').value = rec.id;
    const d = new Date(rec.timestamp);
    $('editDate').value = toDateInputValue(d);
    $('editTime').value = toTimeInputValue(d);
    $('editGlucose').value = rec.glucose;

    const timingSel = $('editTiming');
    timingSel.innerHTML = Storage.TIMING_OPTIONS.map(
      (t) => `<option value="${t.id}" ${t.id === rec.timing ? 'selected' : ''}>${t.label}</option>`
    ).join('');

    $('editNote').value = rec.note || '';

    state.editSelectedMeds = new Map();
    for (const m of rec.medications || []) {
      const master = state.medications.find((x) => x.id === m.medId || x.name === m.name);
      const key = master ? master.id : `ad_hoc_${m.name}`;
      state.editSelectedMeds.set(key, {
        medId: master ? master.id : null,
        name: m.name,
        count: m.count || 1,
        unit: m.unit || (master ? master.unit : '錠'),
      });
    }

    state.editExtraTags = new Set(rec.extraTags || []);
    renderEditMedChips();
    renderEditExtraTags();
    $('editModal').hidden = false;
  }

  function renderEditMedChips() {
    const container = $('editMedChips');
    const items = [...state.medications];
    // Include any historical meds recorded on this entry that aren't in master list
    for (const [k, v] of state.editSelectedMeds.entries()) {
      if (k.startsWith('ad_hoc_')) {
        items.push({ id: k, name: v.name, defaultCount: v.count, unit: v.unit, color: '#64748B' });
      }
    }

    if (items.length === 0) {
      container.innerHTML = `<span class="card-sub">登録されているお薬はありません</span>`;
      return;
    }

    container.innerHTML = items
      .map((med) => {
        const sel = state.editSelectedMeds.get(med.id);
        const isSel = Boolean(sel);
        const countVal = isSel ? sel.count : med.defaultCount;
        return `
          <div class="med-chip ${isSel ? 'selected' : ''}">
            <button type="button" class="med-chip-toggle" data-edit-med-action="toggle" data-med-id="${escapeHtml(med.id)}">
              <span class="med-dot" style="background:${safeColor(med.color)}"></span>
              <span>${escapeHtml(med.name)}</span>
            </button>
            ${
              isSel
                ? `<div class="med-stepper">
                    <button type="button" class="step-btn" data-edit-med-action="dec" data-med-id="${escapeHtml(med.id)}">−</button>
                    <span class="med-count-label">${formatCount(countVal)}${escapeHtml(med.unit || '錠')}</span>
                    <button type="button" class="step-btn" data-edit-med-action="inc" data-med-id="${escapeHtml(med.id)}">＋</button>
                  </div>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  function renderEditExtraTags() {
    const allTags = [...new Set([...Storage.EXTRA_TAGS, ...Array.from(state.editExtraTags)])];
    $('editExtraTags').innerHTML = allTags
      .map(
        (tag) => `<button type="button" class="extra-tag-chip ${state.editExtraTags.has(tag) ? 'selected' : ''}" data-edit-extra-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`
      )
      .join('');
  }

  async function handleEditSave(ev) {
    ev.preventDefault();
    const id = $('editRecId').value;
    const existing = state.records.find((r) => r.id === id);
    if (!existing) return;

    const [y, m, d] = $('editDate').value.split('-').map(Number);
    const [hh, mm] = $('editTime').value.split(':').map(Number);
    const ts = new Date(y, m - 1, d, hh, mm, 0).getTime();
    const glucose = Math.round(Number($('editGlucose').value));

    if (!isFinite(ts) || !y || !m || !d) {
      showToast('日付または時刻が正しくありません');
      return;
    }
    if (!isFinite(glucose) || glucose < 20 || glucose > 600) {
      showToast('血糖値は20〜600の範囲で入力してください');
      $('editGlucose').focus();
      return;
    }

    let updated;
    try {
      updated = await Storage.saveRecord({
        ...existing,
        timestamp: ts,
        glucose,
        timing: $('editTiming').value,
        medications: Array.from(state.editSelectedMeds.values()),
        extraTags: Array.from(state.editExtraTags),
        note: $('editNote').value.trim(),
      });
    } catch (err) {
      showToast(err.message || '記録の更新に失敗しました');
      return;
    }

    const idx = state.records.findIndex((r) => r.id === id);
    if (idx >= 0) state.records[idx] = updated;
    state.records.sort((a, b) => b.timestamp - a.timestamp);

    $('editModal').hidden = true;
    renderAllAfterDataChange();
    showToast('記録を更新しました');
  }

  async function handleEditDelete() {
    const id = $('editRecId').value;
    if (!confirm('この記録を削除してもよろしいですか？')) return;
    await Storage.deleteRecord(id);
    state.records = state.records.filter((r) => r.id !== id);
    $('editModal').hidden = true;
    renderAllAfterDataChange();
    showToast('記録を削除しました');
  }

  // ---------- Preset Modal ----------
  function openPresetModal() {
    if (state.medications.length === 0) {
      showToast('先に「お薬の事前登録」から薬を1つ以上登録してください');
      return;
    }
    $('presetName').value = '';
    $('presetMedPicker').innerHTML = state.medications
      .map(
        (m) => `
        <label class="preset-pick-row">
          <span style="display:flex;align-items:center;gap:8px;font-weight:600;">
            <input type="checkbox" class="preset-med-chk" value="${escapeHtml(m.id)}">
            <span class="med-dot" style="background:${safeColor(m.color)}"></span>
            <span>${escapeHtml(m.name)}</span>
          </span>
          <span style="font-size:13px;color:var(--text-secondary);">${formatCount(m.defaultCount)}${escapeHtml(m.unit || '錠')}</span>
        </label>
      `
      )
      .join('');
    $('presetModal').hidden = false;
  }

  async function handleSavePreset(ev) {
    ev.preventDefault();
    const name = $('presetName').value.trim();
    const checkedIds = Array.from(document.querySelectorAll('.preset-med-chk:checked')).map((el) => el.value);
    if (!name || checkedIds.length === 0) {
      showToast('セット名と1つ以上のお薬を選択してください');
      return;
    }
    const items = checkedIds.map((id) => {
      const m = state.medications.find((x) => x.id === id);
      return { medId: id, count: m ? m.defaultCount : 1 };
    });
    state.presets.push({ id: Storage.generateId(), name, items });
    await Storage.saveMeta('presets', state.presets);
    $('presetModal').hidden = true;
    renderSettingsView();
    renderEntryMedChips();
    showToast(`定番セット「${name}」を保存しました`);
  }

  // ---------- MySugr Excel Import Workflow ----------
  function openImportModal() {
    state.pendingImport = null;
    $('importError').hidden = true;
    $('importPreview').hidden = true;
    $('confirmImportBtn').disabled = true;
    $('importFileInput').value = '';
    $('importModal').hidden = false;
  }

  async function handleImportFileSelected(file) {
    if (!file) return;
    $('importError').hidden = true;
    $('importPreview').hidden = true;
    $('confirmImportBtn').disabled = true;

    try {
      const plan = await Importer.parseImportFile(file, state.records, state.medications);
      state.pendingImport = plan;

      const dateRange =
        plan.minDate && plan.maxDate
          ? `${formatDateSlash(plan.minDate)} 〜 ${formatDateSlash(plan.maxDate)}`
          : '—';

      $('importSummaryGrid').innerHTML = `
        <div class="imp-stat">
          <div class="imp-stat-label">新規取り込み</div>
          <div class="imp-stat-val" style="color:var(--accent)">${plan.newRecords.length.toLocaleString()}件</div>
        </div>
        <div class="imp-stat">
          <div class="imp-stat-label">重複スキップ</div>
          <div class="imp-stat-val">${plan.skippedDuplicate.toLocaleString()}件</div>
        </div>
        <div class="imp-stat">
          <div class="imp-stat-label">対象期間</div>
          <div class="imp-stat-val" style="font-size:13px;line-height:1.4;margin-top:4px;">${dateRange}</div>
        </div>
      `;

      const newMeds = plan.discoveredMeds.filter((m) => m.isNew);
      if (newMeds.length > 0) {
        $('importMedsBox').hidden = false;
        $('autoRegisterMedsChk').checked = true;
        $('discoveredMedsChips').innerHTML = newMeds
          .map(
            (m) => `<span class="table-med-pill">💊 ${escapeHtml(m.name)}（標準 ${formatCount(m.defaultCount)}${escapeHtml(m.unit)}・${m.occurrences}回）</span>`
          )
          .join('');
      } else {
        $('importMedsBox').hidden = true;
      }

      const sample = plan.newRecords.slice(0, 5);
      $('importPreviewBody').innerHTML =
        sample.length === 0
          ? `<tr><td colspan="5" class="empty-box">新規に取り込むデータはありません（すべて取り込み済みです）</td></tr>`
          : sample
              .map((r) => {
                const timing = Storage.getTimingMeta(r.timing).label;
                const meds = (r.medications || []).map((m) => `${m.name} ${formatCount(m.count)}${m.unit}`).join('・') || '—';
                const extra = [...(r.extraTags || []), r.note].filter(Boolean).join(' / ') || '—';
                return `
                  <tr>
                    <td style="white-space:nowrap;">${formatDateTimeShort(r.timestamp)}</td>
                    <td class="num-col"><strong>${r.glucose}</strong></td>
                    <td>${escapeHtml(timing)}</td>
                    <td>${escapeHtml(meds)}</td>
                    <td>${escapeHtml(extra)}</td>
                  </tr>
                `;
              })
              .join('');

      $('importPreview').hidden = false;
      $('confirmImportBtn').disabled = plan.newRecords.length === 0;
    } catch (err) {
      $('importError').textContent = err.message || 'ファイルの読み込みに失敗しました。';
      $('importError').hidden = false;
    }
  }

  async function executePendingImport() {
    const plan = state.pendingImport;
    if (!plan || plan.newRecords.length === 0) return;

    const btn = $('confirmImportBtn');
    btn.disabled = true;
    btn.textContent = '取り込み中...';

    try {
      // Auto-register newly discovered medications
      let addedMedsCount = 0;
      if ($('autoRegisterMedsChk').checked) {
        for (const dm of plan.discoveredMeds) {
          if (dm.isNew && !state.medications.some((m) => m.name === dm.name)) {
            const color = Storage.MED_COLORS[state.medications.length % Storage.MED_COLORS.length];
            state.medications.push({
              id: Storage.generateId(),
              name: dm.name,
              defaultCount: dm.defaultCount,
              unit: dm.unit || '錠',
              color,
            });
            addedMedsCount++;
          }
        }
        if (addedMedsCount > 0) {
          await Storage.saveMeta('medications', state.medications);
        }
      }

      // Attach medId links where medication names match master
      const medNameToId = new Map(state.medications.map((m) => [m.name, m.id]));
      for (const rec of plan.newRecords) {
        for (const m of rec.medications || []) {
          if (!m.medId && medNameToId.has(m.name)) {
            m.medId = medNameToId.get(m.name);
          }
        }
      }

      await Storage.saveRecordsBatch(plan.newRecords);
      state.records = state.records.concat(plan.newRecords);
      state.records.sort((a, b) => b.timestamp - a.timestamp);

      $('importModal').hidden = true;
      renderEntryMedChips();
      renderAllAfterDataChange();

      const medMsg = addedMedsCount > 0 ? `（お薬${addedMedsCount}種も自動登録）` : '';
      showToast(`${plan.newRecords.length.toLocaleString()}件を取り込みました${medMsg}`);
    } catch (err) {
      $('importError').textContent = '保存中にエラーが発生しました: ' + err.message;
      $('importError').hidden = false;
    } finally {
      btn.textContent = '取り込む';
      btn.disabled = false;
    }
  }

  // ---------- Export & Backup ----------
  function downloadBlob(content, filename, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function formatExportTimestamp(date) {
    const d = date || new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
  }

  async function exportMySugrXlsx(recordsList) {
    const list = recordsList || state.records;
    if (!list || list.length === 0) {
      showToast('出力する記録がありません');
      return;
    }
    try {
      const blob = await Exporter.exportMySugrXlsxBlob(list);
      const filename = `mySugr_エクスポート_${formatExportTimestamp(new Date())}.xlsx`;
      downloadBlob(blob, filename);
      showToast(`${list.length.toLocaleString()}件をMySugr形式Excel (.xlsx) で出力しました`);
    } catch (err) {
      console.error('XLSX export failed:', err);
      showToast('Excel出力に失敗しました: ' + (err.message || err));
    }
  }

  function exportFilteredCsv() {
    const list = getFilteredTableRecords();
    if (list.length === 0) {
      showToast('出力する記録がありません');
      return;
    }
    const csv = Storage.recordsToCSV(list);
    const stamp = toDateInputValue(new Date());
    downloadBlob(csv, `血糖ログ_${stamp}.csv`, 'text/csv;charset=utf-8');
    showToast(`${list.length.toLocaleString()}件をCSV出力しました`);
  }

  function exportJsonBackup() {
    const safeSettings = { ...state.settings, ntfyAuthKey: '' };
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      records: state.records,
      medications: state.medications,
      presets: state.presets,
      settings: safeSettings,
    };
    const stamp = toDateInputValue(new Date());
    downloadBlob(JSON.stringify(payload, null, 2), `血糖ログ_バックアップ_${stamp}.json`, 'application/json');
    showToast('バックアップファイルを保存しました');
  }

  async function handleJsonRestore(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!Array.isArray(data.records)) {
        throw new Error('バックアップファイルの形式が正しくありません。');
      }
      if (!confirm(`現在のデータを上書きして ${data.records.length.toLocaleString()}件の記録を復元しますか？`)) {
        return;
      }
      await Storage.replaceAllData(data);
      const reloaded = await Storage.loadAll();
      state.records = reloaded.records;
      state.medications = reloaded.medications;
      state.presets = reloaded.presets;
      state.settings = reloaded.settings;
      renderEntryMedChips();
      renderAllAfterDataChange();
      showToast(`${state.records.length.toLocaleString()}件のデータを復元しました`);
    } catch (err) {
      showToast('復元に失敗しました: ' + err.message);
    }
  }

  // ---------- Refresh current view ----------
  function renderAllAfterDataChange() {
    renderHomeSummary();
    if (state.view === 'home') {
      requestAnimationFrame(() => renderHomeChart());
    } else if (state.view === 'charts') {
      renderAnalytics();
    } else if (state.view === 'table') {
      renderTable();
    } else if (state.view === 'settings') {
      renderSettingsView();
    }
  }

  // ---------- Event Binding ----------
  function bindEvents() {
    // View navigation
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.goto));
    });
    $('headerHba1cPill').addEventListener('click', () => switchView('charts'));

    // Quick Entry form
    $('setNowBtn').addEventListener('click', () => {
      state.entryTimingManual = false;
      state.entryDateTimeManual = false;
      setEntryToNow();
    });
    const markDateTimeManual = () => {
      state.entryDateTimeManual = true;
      updateNowBtnVisual();
      if (!state.entryTimingManual) {
        const hh = parseInt(($('entryTime').value || '0').split(':')[0], 10);
        if (isFinite(hh)) {
          state.entryTiming = suggestTimingByHour(hh);
          renderEntryTimingChips();
        }
      }
    };
    $('entryDate').addEventListener('change', markDateTimeManual);
    $('entryDate').addEventListener('input', markDateTimeManual);
    $('entryTime').addEventListener('change', markDateTimeManual);
    $('entryTime').addEventListener('input', markDateTimeManual);
    $('entryGlucose').addEventListener('focus', () => syncEntryNowIfAuto(false));
    $('entryGlucose').addEventListener('input', updateLiveGlucoseStatus);
    $('quickEntryForm').addEventListener('submit', handleQuickEntrySubmit);

    // Keep date/time fresh & check due post-meal reminders on resume
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        state.lastHiddenAt = Date.now();
      } else if (document.visibilityState === 'visible') {
        const hiddenMs = state.lastHiddenAt ? Date.now() - state.lastHiddenAt : 0;
        syncEntryNowIfAuto(hiddenMs > 3 * 3600000);
        checkDueReminders();
      }
    });
    window.addEventListener('focus', () => {
      syncEntryNowIfAuto(false);
      checkDueReminders();
    });
    window.addEventListener('pageshow', () => {
      syncEntryNowIfAuto(false);
      checkDueReminders();
    });
    setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncEntryNowIfAuto(false);
        checkDueReminders();
      }
    }, 15000);
    // Live 1-second countdown refresh when any reminder bar is active & visible
    setInterval(() => {
      if (document.visibilityState === 'visible' && getActiveReminders().length > 0) {
        renderReminderBar();
      }
    }, 1000);

    // Reminder bar click delegation
    const remBar = $('reminderBar');
    if (remBar) {
      remBar.addEventListener('click', async (ev) => {
        const recordBtn = ev.target.closest('[data-rem-record]');
        if (recordBtn) {
          jumpToPostMealEntry(recordBtn.dataset.remRecord);
          return;
        }
        if (ev.target.closest('[data-rem-alarm]')) {
          openAlarmModal(getActiveReminders());
          return;
        }
        if (ev.target.closest('[data-rem-perm]')) {
          await requestBrowserNotificationPermission();
          return;
        }
        if (ev.target.closest('[data-rem-clear]')) {
          cancelNtfyReminders(state.reminders);
          state.reminders = [];
          await saveReminders();
          renderReminderBar();
          showToast('食後リマインダーを解除しました');
        }
      });
    }

    // Mark alarm button visually after user taps it
    const alarmBtnList = $('alarmBtnList');
    if (alarmBtnList) {
      alarmBtnList.addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-alarm-link]');
        if (!link) return;
        link.classList.add('is-opened');
        const badge = link.querySelector('.alarm-link-badge');
        if (badge) badge.textContent = '✓ 開きました';
      });
    }

    // Reminder settings controls
    const remEnabled = $('setReminderEnabled');
    if (remEnabled) {
      remEnabled.addEventListener('change', async () => {
        state.settings.postMealReminderEnabled = remEnabled.checked;
        await Storage.saveMeta('settings', state.settings).catch(() => {});
        showToast(remEnabled.checked ? '食後リマインダーを有効にしました' : '食後リマインダーを無効にしました');
      });
    }
    const alarmPromptChk = $('setAlarmPrompt');
    if (alarmPromptChk) {
      alarmPromptChk.addEventListener('change', async () => {
        state.settings.postMealAlarmPrompt = alarmPromptChk.checked;
        await Storage.saveMeta('settings', state.settings).catch(() => {});
      });
    }
    const clockModeSel = $('setClockMode');
    if (clockModeSel) {
      clockModeSel.addEventListener('change', async () => {
        const val = ['ntfy', 'calendar', 'alarm', 'timer'].includes(clockModeSel.value) ? clockModeSel.value : 'calendar';
        state.settings.postMealClockMode = val;
        await Storage.saveMeta('settings', state.settings).catch(() => {});
        if ($('ntfyConfigBox')) {
          $('ntfyConfigBox').hidden = val !== 'ntfy' && !state.settings.ntfyEnabled;
        }
        renderReminderBar();
        const label = val === 'ntfy' ? '自動プッシュ通知（ntfy）' : (val === 'calendar' ? 'カレンダー連携' : (val === 'alarm' ? 'アラーム方式' : 'タイマー方式'));
        showToast(`${label}に変更しました`);
      });
    }
    const genTopicBtn = $('genNtfyTopicBtn');
    if (genTopicBtn) {
      genTopicBtn.addEventListener('click', () => {
        $('setNtfyTopic').value = generateRandomTopic();
        showToast('ランダムなトピック名を生成しました');
      });
    }
    const copyTopicBtn = $('copyNtfyTopicBtn');
    if (copyTopicBtn) {
      copyTopicBtn.addEventListener('click', async () => {
        const t = $('setNtfyTopic').value.trim();
        if (!t) {
          showToast('先に「自動生成」かトピック名を入力してください');
          return;
        }
        try {
          await navigator.clipboard.writeText(t);
          showToast('トピック名をコピーしました');
        } catch (_e) {
          $('setNtfyTopic').select();
          showToast('テキストを選択しました（長押しでコピー）');
        }
      });
    }
    const saveNtfyBtn = $('saveNtfySettingsBtn');
    if (saveNtfyBtn) {
      saveNtfyBtn.addEventListener('click', async () => {
        const enabled = $('setNtfyEnabled').checked;
        const workerUrl = $('setNtfyWorkerUrl').value.trim().replace(/\/+$/, '');
        const topic = $('setNtfyTopic').value.trim();
        const authKey = $('setNtfyAuthKey').value.trim();
        const priority = Number($('setNtfyPriority').value) || 5;

        if (enabled) {
          if (!/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/.test(workerUrl)) {
            showToast('中継Worker URLは https:// から始まる正しいURLを入力してください');
            return;
          }
          if (!/^[A-Za-z0-9_-]{12,64}$/.test(topic)) {
            showToast('トピック名は英数字・ハイフン・アンダースコア12〜64文字で入力してください');
            return;
          }
        }

        state.settings = Storage.normalizeSettings({
          ...state.settings,
          ntfyEnabled: enabled,
          ntfyWorkerUrl: workerUrl,
          ntfyTopic: topic,
          ntfyAuthKey: authKey,
          ntfyPriority: priority,
          postMealClockMode: enabled ? 'ntfy' : state.settings.postMealClockMode,
        });
        await Storage.saveMeta('settings', state.settings).catch(() => {});
        renderSettingsView();
        renderReminderBar();
        showToast(enabled ? 'ntfy 自動強通知を保存して有効化しました' : 'ntfy設定を保存しました');
      });
    }
    const testNtfyBtn = $('testNtfyBtn');
    if (testNtfyBtn) {
      testNtfyBtn.addEventListener('click', async () => {
        const workerUrl = $('setNtfyWorkerUrl').value.trim().replace(/\/+$/, '');
        const topic = $('setNtfyTopic').value.trim();
        const authKey = $('setNtfyAuthKey').value.trim();
        const priority = Number($('setNtfyPriority').value) || 5;
        if (!/^https:\/\//.test(workerUrl) || !/^[A-Za-z0-9_-]{12,64}$/.test(topic)) {
          showToast('先に中継Worker URLとトピック名を入力してください');
          return;
        }
        testNtfyBtn.disabled = true;
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (authKey) headers['X-Auth-Key'] = authKey;
          const res = await fetch(`${workerUrl}/schedule`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              topic,
              title: 'テスト通知（血糖ログ）',
              message: '画面オフのまま10秒後に届けば設定完了です！',
              delaySec: 10,
              priority,
              click: `${location.origin}${location.pathname}?timing=lunch_after`,
              sequenceId: `gl_test_${Date.now().toString(36)}`,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            throw new Error(data.error || `HTTP ${res.status}`);
          }
          showToast('10秒後にテスト通知を予約しました！画面をロックしてお待ちください');
        } catch (err) {
          showToast('送信失敗: ' + (err.message || err));
        } finally {
          testNtfyBtn.disabled = false;
        }
      });
    }
    const remSound = $('setReminderSound');
    if (remSound) {
      remSound.addEventListener('change', async () => {
        state.settings.postMealReminderSound = remSound.checked;
        await Storage.saveMeta('settings', state.settings).catch(() => {});
      });
    }
    const reqPermBtn = $('requestNotifPermBtn');
    if (reqPermBtn) reqPermBtn.addEventListener('click', requestBrowserNotificationPermission);
    const testNotifBtn = $('testNotifBtn');
    if (testNotifBtn) {
      testNotifBtn.addEventListener('click', async () => {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          await requestBrowserNotificationPermission();
        }
        playReminderChime();
        const sent = await fireBrowserNotification('テスト通知（血糖ログ）', '食後リマインダーの通知はこのように表示されます', 'lunch_after', 'glucolog-test');
        showToast(sent ? 'テスト通知を送信しました' : 'アプリ内表示でお知らせします（通知は未許可）');
      });
    }

    // Timing chips
    $('entryTimingChips').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-timing]');
      if (!btn) return;
      state.entryTiming = btn.dataset.timing;
      state.entryTimingManual = true;
      renderEntryTimingChips();
    });

    // Entry Medication chips & steppers
    $('entryMedChips').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const medId = btn.dataset.medId;
      const med = state.medications.find((m) => m.id === medId);
      if (!med) return;

      if (action === 'toggle-med') {
        if (state.entrySelectedMeds.has(medId)) {
          state.entrySelectedMeds.delete(medId);
        } else {
          state.entrySelectedMeds.set(medId, {
            medId: med.id,
            name: med.name,
            count: med.defaultCount || 1,
            unit: med.unit || '錠',
          });
        }
        renderEntryMedChips();
      } else if (action === 'inc-med') {
        const sel = state.entrySelectedMeds.get(medId);
        if (sel) {
          sel.count = Math.min(20, stepMedCount(sel.count, +1));
          renderEntryMedChips();
        }
      } else if (action === 'dec-med') {
        const sel = state.entrySelectedMeds.get(medId);
        if (sel) {
          const next = stepMedCount(sel.count, -1);
          if (next <= 0) state.entrySelectedMeds.delete(medId);
          else sel.count = next;
          renderEntryMedChips();
        }
      }
    });

    // Medication Preset buttons on entry form
    $('entryPresetRow').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-preset-id]');
      if (!btn) return;
      applyMedicationPreset(btn.dataset.presetId);
    });

    $('quickAddMedBtn').addEventListener('click', () => switchView('settings'));

    // Entry Extra Tags
    $('entryExtraTags').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-extra-tag]');
      if (!btn) return;
      const tag = btn.dataset.extraTag;
      if (state.entryExtraTags.has(tag)) state.entryExtraTags.delete(tag);
      else state.entryExtraTags.add(tag);
      renderEntryExtraTags();
    });

    // Home chart period switcher
    $('homeChartPeriod').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-days]');
      if (!btn) return;
      state.homeChartDays = Number(btn.dataset.days);
      $('homeChartPeriod').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderHomeChart();
    });

    // Recent list & Table edit click delegation
    $('homeRecentList').addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-edit-id]');
      if (item) openEditModal(item.dataset.editId);
    });
    $('recordsTableBody').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-edit-id]');
      if (btn) openEditModal(btn.dataset.editId);
    });

    // Analytics filters
    $('analyticsPeriodSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-days]');
      if (!btn) return;
      state.analyticsDays = btn.dataset.days === 'all' ? 'all' : Number(btn.dataset.days);
      $('analyticsPeriodSeg').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderAnalytics();
    });
    $('analyticsTimingFilter').addEventListener('change', (ev) => {
      state.analyticsTiming = ev.target.value;
      renderAnalytics();
    });
    $('hba1cWindowSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-w]');
      if (!btn) return;
      state.hba1cDetailWindow = Number(btn.dataset.w);
      $('hba1cWindowSeg').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const detail = Analytics.computeHbA1c(state.records, state.settings, state.hba1cDetailWindow);
      $('analyticsHba1cDetail').innerHTML = renderHbA1cHtml(detail, true);
    });

    // Table filters
    $('tableSearch').addEventListener('input', (ev) => {
      state.tableSearch = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('tablePeriodFilter').addEventListener('change', (ev) => {
      state.tablePeriod = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('tableTimingFilter').addEventListener('change', (ev) => {
      state.tableTiming = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('tableZoneFilter').addEventListener('change', (ev) => {
      state.tableZone = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('tableMedFilter').addEventListener('change', (ev) => {
      state.tableMed = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('tableSortSelect').addEventListener('change', (ev) => {
      state.tableSort = ev.target.value;
      state.tablePage = 1;
      renderTable();
    });
    $('exportXlsxBtn').addEventListener('click', () => exportMySugrXlsx(getFilteredTableRecords()));
    $('exportCsvBtn').addEventListener('click', exportFilteredCsv);

    // Settings & Medication manager
    $('addMedForm').addEventListener('submit', handleAddMedication);
    $('medMasterList').addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-med-del]');
      if (delBtn) {
        const id = delBtn.dataset.medDel;
        state.medications = state.medications.filter((m) => m.id !== id);
        // Keep preset sets consistent by removing deleted medId references
        state.presets = state.presets
          .map((p) => ({ ...p, items: (p.items || []).filter((it) => it.medId !== id) }))
          .filter((p) => p.items.length > 0);
        await Storage.saveMeta('medications', state.medications);
        await Storage.saveMeta('presets', state.presets);
        renderSettingsView();
        renderEntryMedChips();
        showToast('お薬を削除しました');
        return;
      }
      const moveBtn = ev.target.closest('[data-med-move]');
      if (moveBtn) {
        const idx = Number(moveBtn.dataset.idx);
        const dir = moveBtn.dataset.medMove === 'up' ? -1 : 1;
        const nextIdx = idx + dir;
        if (nextIdx >= 0 && nextIdx < state.medications.length) {
          const tmp = state.medications[idx];
          state.medications[idx] = state.medications[nextIdx];
          state.medications[nextIdx] = tmp;
          await Storage.saveMeta('medications', state.medications);
          renderSettingsView();
          renderEntryMedChips();
        }
      }
    });

    $('openPresetModalBtn').addEventListener('click', openPresetModal);
    $('presetForm').addEventListener('submit', handleSavePreset);
    $('presetMasterList').addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-preset-del]');
      if (!delBtn) return;
      state.presets = state.presets.filter((p) => p.id !== delBtn.dataset.presetDel);
      await Storage.saveMeta('presets', state.presets);
      renderSettingsView();
      renderEntryMedChips();
      showToast('セットを削除しました');
    });

    $('settingsForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const low = Number($('setLow').value);
      const high = Number($('setHigh').value);
      const veryHigh = Number($('setVeryHigh').value);
      if (!(low < high && high <= veryHigh)) {
        showToast('低血糖 < 目標上限 <= 高めライン になるよう設定してください');
        return;
      }
      state.settings = {
        ...state.settings,
        lowThreshold: low,
        highThreshold: high,
        veryHighThreshold: veryHigh,
        hba1cAnchor: $('setHba1cAnchor').value,
      };
      await Storage.saveMeta('settings', state.settings);
      updateLiveGlucoseStatus();
      renderAllAfterDataChange();
      showToast('設定を保存しました');
    });

    // Data management
    $('openImportBtn').addEventListener('click', openImportModal);
    $('settingsImportBtn').addEventListener('click', openImportModal);
    $('settingsExportXlsxBtn').addEventListener('click', () => exportMySugrXlsx(state.records));
    $('backupJsonBtn').addEventListener('click', exportJsonBackup);
    $('restoreJsonInput').addEventListener('change', (ev) => {
      handleJsonRestore(ev.target.files[0]);
      ev.target.value = '';
    });
    $('clearAllDataBtn').addEventListener('click', async () => {
      if (state.records.length === 0) return;
      if (!confirm(`全${state.records.length.toLocaleString()}件の血糖値記録を削除します。よろしいですか？（お薬リストは残ります）`)) return;
      await Storage.clearAllRecords();
      state.records = [];
      renderAllAfterDataChange();
      showToast('すべての記録を削除しました');
    });

    // Import modal dropzone & file picker
    const dropzone = $('importDropzone');
    const fileInput = $('importFileInput');
    $('importPickBtn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      fileInput.click();
    });
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (ev) => {
      ev.preventDefault();
      dropzone.classList.remove('dragover');
      if (ev.dataTransfer.files && ev.dataTransfer.files[0]) {
        handleImportFileSelected(ev.dataTransfer.files[0]);
      }
    });
    fileInput.addEventListener('change', (ev) => {
      if (ev.target.files && ev.target.files[0]) {
        handleImportFileSelected(ev.target.files[0]);
      }
    });
    $('confirmImportBtn').addEventListener('click', executePendingImport);

    // Edit modal events
    $('editRecordForm').addEventListener('submit', handleEditSave);
    $('editDeleteBtn').addEventListener('click', handleEditDelete);
    $('editMedChips').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-edit-med-action]');
      if (!btn) return;
      const action = btn.dataset.editMedAction;
      const medId = btn.dataset.medId;
      const master = state.medications.find((m) => m.id === medId);

      if (action === 'toggle') {
        if (state.editSelectedMeds.has(medId)) {
          state.editSelectedMeds.delete(medId);
        } else if (master) {
          state.editSelectedMeds.set(medId, {
            medId: master.id,
            name: master.name,
            count: master.defaultCount || 1,
            unit: master.unit || '錠',
          });
        }
        renderEditMedChips();
      } else if (action === 'inc') {
        const sel = state.editSelectedMeds.get(medId);
        if (sel) {
          sel.count = Math.min(20, stepMedCount(sel.count, +1));
          renderEditMedChips();
        }
      } else if (action === 'dec') {
        const sel = state.editSelectedMeds.get(medId);
        if (sel) {
          const next = stepMedCount(sel.count, -1);
          if (next <= 0) state.editSelectedMeds.delete(medId);
          else sel.count = next;
          renderEditMedChips();
        }
      }
    });
    $('editExtraTags').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-edit-extra-tag]');
      if (!btn) return;
      const tag = btn.dataset.editExtraTag;
      if (state.editExtraTags.has(tag)) state.editExtraTags.delete(tag);
      else state.editExtraTags.add(tag);
      renderEditExtraTags();
    });

    // Close modals
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $(btn.dataset.closeModal).hidden = true;
      });
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (ev) => {
        if (ev.target === backdrop) backdrop.hidden = true;
      });
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop').forEach((m) => (m.hidden = true));
      }
    });

    // Redraw responsive canvases on window resize
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.view === 'home') renderHomeChart();
        else if (state.view === 'charts') renderAnalytics();
      }, 120);
    });
  }

  // ---------- Init ----------
  async function init() {
    const loaded = await Storage.loadAll();
    state.records = loaded.records;
    state.medications = loaded.medications;
    state.presets = loaded.presets;
    state.reminders = loaded.reminders || [];
    state.settings = loaded.settings;

    bindEvents();
    setEntryToNow();
    updateLiveGlucoseStatus();
    renderEntryTimingChips();
    renderEntryMedChips();
    renderEntryExtraTags();
    renderHomeSummary();
    await checkDueReminders();
    requestAnimationFrame(() => renderHomeChart());

    // Handle timing deep-link from notification click
    const params = new URLSearchParams(location.search);
    const notifTiming = params.get('timing');
    if (notifTiming && Storage.TIMING_OPTIONS.some((t) => t.id === notifTiming)) {
      jumpToPostMealEntry(notifTiming);
    }

    // Ask browser to protect IndexedDB data from automatic eviction
    Storage.requestPersistentStorage();

    // Register Service Worker when served over HTTP(S) for PWA offline installability
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
      navigator.serviceWorker.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'REMINDER_CLICK') {
          jumpToPostMealEntry(ev.data.targetTiming);
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
