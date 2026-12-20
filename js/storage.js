/* ==========================================================================
   storage.js — IndexedDB (+ localStorage fallback) persistence layer
   ========================================================================== */
(function (global) {
  'use strict';

  const DB_NAME = 'GlucoLogDB';
  const DB_VERSION = 1;
  const STORE_RECORDS = 'records';
  const STORE_META = 'meta';
  const LS_KEY = 'glucolog_fallback_v1';

  const DEFAULT_SETTINGS = {
    lowThreshold: 70,
    highThreshold: 140,
    veryHighThreshold: 180,
    postMealHighThreshold: 180,
    hba1cWindowDays: 90,
    hba1cMinDays: 7,
    hba1cMinCount: 21,
    hba1cAnchor: 'latest', // 'latest' | 'today'
  };

  // Canonical timing definitions matching Japanese clinical usage & MySugr tags
  const TIMING_OPTIONS = [
    { id: 'breakfast_before', label: '朝食前', short: '朝前', group: 'before', color: '#0F766E' },
    { id: 'breakfast_after',  label: '朝食後', short: '朝後', group: 'after',  color: '#0284C7' },
    { id: 'lunch_before',     label: '昼食前', short: '昼前', group: 'before', color: '#0D9488' },
    { id: 'lunch_after',      label: '昼食後', short: '昼後', group: 'after',  color: '#2563EB' },
    { id: 'dinner_before',    label: '夕食前', short: '夕前', group: 'before', color: '#047857' },
    { id: 'dinner_after',     label: '夕食後', short: '夕後', group: 'after',  color: '#4F46E5' },
    { id: 'bedtime',          label: '就寝',   short: '就寝', group: 'other',  color: '#7C3AED' },
    { id: 'snack',            label: '軽食',   short: '軽食', group: 'other',  color: '#D97706' },
    { id: 'other',            label: 'その他', short: '他',   group: 'other',  color: '#64748B' },
  ];

  const EXTRA_TAGS = ['低血糖感', '運動後', '体調不良', '外食'];

  const MED_COLORS = ['#0F766E', '#2563EB', '#7C3AED', '#DB2777', '#D97706', '#059669', '#DC2626', '#475569'];

  let dbPromise = null;
  let useLocalStorageFallback = false;

  function generateId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return 'rec_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  function openDB() {
    if (useLocalStorageFallback) return Promise.resolve(null);
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        useLocalStorageFallback = true;
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(STORE_RECORDS)) {
            const store = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
            store.createIndex('timestamp', 'timestamp', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
          }
        };
        req.onsuccess = (ev) => resolve(ev.target.result);
        req.onerror = () => {
          useLocalStorageFallback = true;
          resolve(null);
        };
      } catch (_e) {
        useLocalStorageFallback = true;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function readLS() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return { records: [], medications: [], presets: [], settings: { ...DEFAULT_SETTINGS } };
      const parsed = JSON.parse(raw);
      return {
        records: Array.isArray(parsed.records) ? parsed.records : [],
        medications: Array.isArray(parsed.medications) ? parsed.medications : [],
        presets: Array.isArray(parsed.presets) ? parsed.presets : [],
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
      };
    } catch (_e) {
      return { records: [], medications: [], presets: [], settings: { ...DEFAULT_SETTINGS } };
    }
  }

  function writeLS(data) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(data));
    } catch (err) {
      console.error('localStorage save failed:', err);
    }
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // Normalize a record object
  function normalizeRecord(rec) {
    const ts = typeof rec.timestamp === 'number' && isFinite(rec.timestamp)
      ? rec.timestamp
      : Date.now();
    const glucose = Math.round(Number(rec.glucose));
    const meds = Array.isArray(rec.medications)
      ? rec.medications
          .filter((m) => m && m.name)
          .map((m) => ({
            medId: m.medId || null,
            name: String(m.name).trim(),
            count: Number(m.count) > 0 ? Math.round(Number(m.count) * 100) / 100 : 1,
            unit: m.unit || '錠',
          }))
      : [];
    const extraTags = Array.isArray(rec.extraTags)
      ? [...new Set(rec.extraTags.map((t) => String(t).trim()).filter(Boolean))]
      : [];
    return {
      id: rec.id || generateId(),
      timestamp: ts,
      glucose: isFinite(glucose) ? glucose : 0,
      timing: rec.timing || 'other',
      extraTags,
      rawTags: rec.rawTags ? String(rec.rawTags) : '',
      medications: meds,
      note: rec.note ? String(rec.note).trim() : '',
      source: rec.source || 'manual',
    };
  }

  // Build deduplication signature (minute precision + glucose value)
  function recordSignature(rec) {
    const minuteTs = Math.floor(rec.timestamp / 60000);
    return `${minuteTs}|${Math.round(Number(rec.glucose))}`;
  }

  async function loadAll() {
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      ls.records.sort((a, b) => b.timestamp - a.timestamp);
      return ls;
    }

    const tx = db.transaction([STORE_RECORDS, STORE_META], 'readonly');
    const records = await reqToPromise(tx.objectStore(STORE_RECORDS).getAll());
    const metaAll = await reqToPromise(tx.objectStore(STORE_META).getAll());

    const metaMap = {};
    for (const item of metaAll) {
      metaMap[item.key] = item.value;
    }

    records.sort((a, b) => b.timestamp - a.timestamp);
    return {
      records,
      medications: Array.isArray(metaMap.medications) ? metaMap.medications : [],
      presets: Array.isArray(metaMap.presets) ? metaMap.presets : [],
      settings: { ...DEFAULT_SETTINGS, ...(metaMap.settings || {}) },
    };
  }

  async function saveRecord(rec) {
    const clean = normalizeRecord(rec);
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      const idx = ls.records.findIndex((r) => r.id === clean.id);
      if (idx >= 0) ls.records[idx] = clean;
      else ls.records.push(clean);
      writeLS(ls);
      return clean;
    }
    const tx = db.transaction([STORE_RECORDS], 'readwrite');
    tx.objectStore(STORE_RECORDS).put(clean);
    await txDone(tx);
    return clean;
  }

  async function saveRecordsBatch(records) {
    const cleaned = records.map(normalizeRecord);
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      const map = new Map(ls.records.map((r) => [r.id, r]));
      for (const r of cleaned) map.set(r.id, r);
      ls.records = Array.from(map.values());
      writeLS(ls);
      return cleaned.length;
    }
    const tx = db.transaction([STORE_RECORDS], 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    for (const r of cleaned) {
      store.put(r);
    }
    await txDone(tx);
    return cleaned.length;
  }

  async function deleteRecord(id) {
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      ls.records = ls.records.filter((r) => r.id !== id);
      writeLS(ls);
      return;
    }
    const tx = db.transaction([STORE_RECORDS], 'readwrite');
    tx.objectStore(STORE_RECORDS).delete(id);
    await txDone(tx);
  }

  async function clearAllRecords() {
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      ls.records = [];
      writeLS(ls);
      return;
    }
    const tx = db.transaction([STORE_RECORDS], 'readwrite');
    tx.objectStore(STORE_RECORDS).clear();
    await txDone(tx);
  }

  async function saveMeta(key, value) {
    const db = await openDB();
    if (!db) {
      const ls = readLS();
      ls[key] = value;
      writeLS(ls);
      return;
    }
    const tx = db.transaction([STORE_META], 'readwrite');
    tx.objectStore(STORE_META).put({ key, value });
    await txDone(tx);
  }

  async function replaceAllData(payload) {
    const records = (Array.isArray(payload.records) ? payload.records : []).map(normalizeRecord);
    const medications = Array.isArray(payload.medications) ? payload.medications : [];
    const presets = Array.isArray(payload.presets) ? payload.presets : [];
    const settings = { ...DEFAULT_SETTINGS, ...(payload.settings || {}) };

    const db = await openDB();
    if (!db) {
      writeLS({ records, medications, presets, settings });
      return;
    }
    const tx = db.transaction([STORE_RECORDS, STORE_META], 'readwrite');
    const recStore = tx.objectStore(STORE_RECORDS);
    const metaStore = tx.objectStore(STORE_META);
    recStore.clear();
    for (const r of records) recStore.put(r);
    metaStore.put({ key: 'medications', value: medications });
    metaStore.put({ key: 'presets', value: presets });
    metaStore.put({ key: 'settings', value: settings });
    await txDone(tx);
  }

  function getTimingMeta(timingId) {
    return TIMING_OPTIONS.find((t) => t.id === timingId) || TIMING_OPTIONS[TIMING_OPTIONS.length - 1];
  }

  // Export CSV (UTF-8 with BOM so Excel on Windows opens Japanese cleanly)
  function recordsToCSV(records) {
    const header = ['日付', '時刻', '血糖値(mg/dL)', 'タイミング', '追加タグ', '服薬', 'メモ'];
    const escape = (val) => {
      const s = String(val == null ? '' : val);
      if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const sorted = [...records].sort((a, b) => b.timestamp - a.timestamp);
    const lines = [header.map(escape).join(',')];
    for (const r of sorted) {
      const d = new Date(r.timestamp);
      const dateStr = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
      const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const timingLabel = getTimingMeta(r.timing).label;
      const tagsStr = (r.extraTags || []).join(' / ');
      const medsStr = (r.medications || []).map((m) => `${m.name} ${m.count}${m.unit || '錠'}`).join('、');
      lines.push([dateStr, timeStr, r.glucose, timingLabel, tagsStr, medsStr, r.note || ''].map(escape).join(','));
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  global.GlucoStorage = {
    DEFAULT_SETTINGS,
    TIMING_OPTIONS,
    EXTRA_TAGS,
    MED_COLORS,
    generateId,
    normalizeRecord,
    recordSignature,
    getTimingMeta,
    loadAll,
    saveRecord,
    saveRecordsBatch,
    deleteRecord,
    clearAllRecords,
    saveMeta,
    replaceAllData,
    recordsToCSV,
  };
})(window);
