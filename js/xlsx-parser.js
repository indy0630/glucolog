/* ==========================================================================
   xlsx-parser.js — Zero-dependency XLSX (ZIP+Deflate+XML) & CSV parser
   Tailored for MySugr Japanese & English exports (exact schema match)
   ========================================================================== */
(function (global) {
  'use strict';

  const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
  const MAX_DECOMPRESSED_BYTES = 30 * 1024 * 1024; // 30 MB per ZIP entry (ZIP bomb guard)
  const MAX_ZIP_ENTRIES = 500;

  // ---------- Minimal ZIP reader (Central Directory + DecompressionStream) ----------
  async function unzipEntries(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    const len = bytes.length;

    // Locate End of Central Directory (signature 0x06054b50)
    let eocdOffset = -1;
    const minSearch = Math.max(0, len - 65557);
    for (let i = len - 22; i >= minSearch; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new Error('有効なExcel (.xlsx) ファイルではありません（ZIP構造が見つかりません）。');
    }

    const totalEntries = Math.min(view.getUint16(eocdOffset + 10, true), MAX_ZIP_ENTRIES);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset > len) {
      throw new Error('破損したExcel (.xlsx) ファイルです（ディレクトリ位置が不正）。');
    }
    const decoder = new TextDecoder('utf-8');

    const entries = new Map();
    let offset = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (offset + 46 > len) break;
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);
      if (offset + 46 + nameLen > len) break;
      const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));

      entries.set(name, { method, compressedSize, localHeaderOffset });
      offset += 46 + nameLen + extraLen + commentLen;
    }

    async function readText(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      const lh = entry.localHeaderOffset;
      if (lh + 30 > len || view.getUint32(lh, true) !== 0x04034b50) {
        throw new Error(`ZIPエントリ読み込みエラー: ${name}`);
      }
      const lhNameLen = view.getUint16(lh + 26, true);
      const lhExtraLen = view.getUint16(lh + 28, true);
      const dataStart = lh + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataStart > len || dataEnd > len) {
        throw new Error(`破損したZIPエントリです: ${name}`);
      }
      const compressed = bytes.subarray(dataStart, dataEnd);

      if (entry.method === 0) {
        if (compressed.byteLength > MAX_DECOMPRESSED_BYTES) {
          throw new Error(`ファイルサイズが大きすぎます: ${name}`);
        }
        return decoder.decode(compressed);
      }
      if (entry.method === 8) {
        if (typeof DecompressionStream === 'undefined') {
          throw new Error('お使いのブラウザはDecompressionStreamに対応していません。最新のChrome/Edge/Safariをご利用ください。');
        }
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        const writePromise = writer.write(compressed).then(() => writer.close());
        const reader = ds.readable.getReader();
        const chunks = [];
        let totalRead = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalRead += value.byteLength;
          if (totalRead > MAX_DECOMPRESSED_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(`展開後のファイルサイズが上限(30MB)を超えています: ${name}`);
          }
          chunks.push(value);
        }
        await writePromise.catch(() => {});
        const merged = new Uint8Array(totalRead);
        let pos = 0;
        for (const c of chunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        return decoder.decode(merged);
      }
      throw new Error(`未対応のZIP圧縮方式 (${entry.method})`);
    }

    return { entries, readText };
  }

  function parseXmlStrict(parser, xmlText, label) {
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error(`Excel内部XML (${label}) の解析に失敗しました。ファイルが破損している可能性があります。`);
    }
    return doc;
  }

  function normalizeZipPath(target) {
    const cleaned = String(target || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const prefixed = cleaned.startsWith('xl/') ? cleaned : 'xl/' + cleaned;
    const parts = [];
    for (const seg of prefixed.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0) parts.pop();
      } else {
        parts.push(seg);
      }
    }
    return parts.join('/');
  }

  // ---------- Excel column letters -> 0-based index ----------
  function colLettersToIndex(letters) {
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
      idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
  }

  // ---------- Parse XLSX to 2D array of values ----------
  async function parseXlsxToRows(arrayBuffer) {
    const zip = await unzipEntries(arrayBuffer);
    const parser = new DOMParser();

    // 1. Parse sharedStrings.xml if present
    const sharedStrings = [];
    const ssText = await zip.readText('xl/sharedStrings.xml');
    if (ssText) {
      const ssDoc = parseXmlStrict(parser, ssText, 'sharedStrings.xml');
      const siNodes = ssDoc.getElementsByTagName('si');
      for (let i = 0; i < siNodes.length; i++) {
        const tNodes = siNodes[i].getElementsByTagName('t');
        let str = '';
        for (let j = 0; j < tNodes.length; j++) {
          str += tNodes[j].textContent || '';
        }
        sharedStrings.push(str);
      }
    }

    // 2. Find target worksheet path (prefer '日誌' or 'Logbook' or first sheet)
    let sheetPath = 'xl/worksheets/sheet1.xml';
    let sheetName = 'Sheet1';
    const wbText = await zip.readText('xl/workbook.xml');
    const relsText = await zip.readText('xl/_rels/workbook.xml.rels');

    if (wbText && relsText) {
      const wbDoc = parseXmlStrict(parser, wbText, 'workbook.xml');
      const relsDoc = parseXmlStrict(parser, relsText, 'workbook.xml.rels');
      const relMap = new Map();
      const relNodes = relsDoc.getElementsByTagName('Relationship');
      for (let i = 0; i < relNodes.length; i++) {
        relMap.set(relNodes[i].getAttribute('Id'), relNodes[i].getAttribute('Target'));
      }

      const sheets = wbDoc.getElementsByTagName('sheet');
      let chosen = null;
      for (let i = 0; i < sheets.length; i++) {
        const name = sheets[i].getAttribute('name') || '';
        if (i === 0) chosen = sheets[i];
        if (/日誌|logbook|diary|記録/i.test(name)) {
          chosen = sheets[i];
          break;
        }
      }
      if (chosen) {
        sheetName = chosen.getAttribute('name') || sheetName;
        const rId = chosen.getAttribute('r:id') || chosen.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
        const target = relMap.get(rId);
        if (target) {
          sheetPath = normalizeZipPath(target);
        }
      }
    }

    const sheetText = await zip.readText(sheetPath);
    if (!sheetText) {
      throw new Error(`ワークシート (${sheetPath}) が見つかりませんでした。`);
    }

    const sheetDoc = parseXmlStrict(parser, sheetText, sheetPath);
    const rowNodes = sheetDoc.getElementsByTagName('row');
    const rows = [];

    for (let i = 0; i < rowNodes.length; i++) {
      const rowNode = rowNodes[i];
      const cellNodes = rowNode.getElementsByTagName('c');
      const rowArr = [];
      let fallbackCol = 0;

      for (let j = 0; j < cellNodes.length; j++) {
        const c = cellNodes[j];
        const ref = c.getAttribute('r') || '';
        const match = /^([A-Z]+)/.exec(ref);
        const colIdx = match ? colLettersToIndex(match[1]) : fallbackCol;
        fallbackCol = colIdx + 1;

        const t = c.getAttribute('t') || '';
        let val = '';

        if (t === 's') {
          const vNode = c.getElementsByTagName('v')[0];
          const idx = vNode ? parseInt(vNode.textContent, 10) : -1;
          val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (t === 'inlineStr') {
          const tNodes = c.getElementsByTagName('t');
          let s = '';
          for (let k = 0; k < tNodes.length; k++) s += tNodes[k].textContent || '';
          val = s;
        } else if (t === 'str' || t === 'b' || t === 'e') {
          const vNode = c.getElementsByTagName('v')[0];
          val = vNode ? vNode.textContent : '';
        } else {
          const vNode = c.getElementsByTagName('v')[0];
          val = vNode ? vNode.textContent : '';
        }

        rowArr[colIdx] = val;
      }
      if (rowArr.length > 0) rows.push(rowArr);
    }

    return { sheetName, rows };
  }

  // ---------- Parse CSV (UTF-8 or Shift-JIS fallback) ----------
  function parseCsvText(text) {
    const clean = text.replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field);
          field = '';
        } else if (ch === '\r') {
          if (clean[i + 1] === '\n') i++;
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else if (ch === '\n') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
  }

  async function parseCsvBuffer(arrayBuffer) {
    let text = new TextDecoder('utf-8', { fatal: false }).decode(arrayBuffer);
    // If replacement characters appear, try Shift_JIS (common in Japanese Excel CSVs)
    if (text.includes('\uFFFD')) {
      try {
        text = new TextDecoder('shift-jis').decode(arrayBuffer);
      } catch (_e) {
        // Keep utf-8
      }
    }
    return { sheetName: 'CSV', rows: parseCsvText(text) };
  }

  // ---------- Excel serial / string date+time parser ----------
  function excelSerialToLocalTimestamp(serial) {
    const ms = Math.round(serial * 86400000);
    const d = new Date(EXCEL_EPOCH_UTC + ms);
    return new Date(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds()
    ).getTime();
  }

  function parseDateTime(dateRaw, timeRaw) {
    const sDate = String(dateRaw == null ? '' : dateRaw).trim();
    const sTime = String(timeRaw == null ? '' : timeRaw).trim();

    const numDate = sDate !== '' && !isNaN(Number(sDate)) ? Number(sDate) : NaN;
    const numTime = sTime !== '' && !isNaN(Number(sTime)) ? Number(sTime) : NaN;

    // Case 1: MySugr standard — A and B are both full Excel serial floats (e.g. 46318.251018518517)
    if (isFinite(numDate) && numDate > 20000) {
      const hasTimeFraction = (numDate % 1) > 0.000001;
      if (!hasTimeFraction && isFinite(numTime) && numTime >= 0 && numTime < 1) {
        return excelSerialToLocalTimestamp(Math.floor(numDate) + numTime);
      }
      if (!hasTimeFraction && isFinite(numTime) && numTime > 20000) {
        return excelSerialToLocalTimestamp(numTime);
      }
      return excelSerialToLocalTimestamp(numDate);
    }

    // Case 2: String date & optional string/numeric time
    if (sDate) {
      const normDate = sDate
        .replace(/[年.]/g, '/')
        .replace(/月/g, '/')
        .replace(/日/g, '')
        .replace(/-/g, '/')
        .trim();
      const parts = normDate.split(/\s+/);
      const datePart = parts[0];
      let timePart = parts[1] || '';

      if (!timePart) {
        if (isFinite(numTime) && numTime >= 0 && numTime < 1) {
          const totalMin = Math.round(numTime * 1440);
          const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, '0');
          const mm = String(totalMin % 60).padStart(2, '0');
          timePart = `${hh}:${mm}`;
        } else if (sTime) {
          timePart = sTime;
        }
      }

      const dMatch = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(datePart);
      if (dMatch) {
        const y = parseInt(dMatch[1], 10);
        const m = parseInt(dMatch[2], 10) - 1;
        const d = parseInt(dMatch[3], 10);
        let hh = 0, mm = 0, ss = 0;
        const tMatch = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(timePart);
        if (tMatch) {
          hh = parseInt(tMatch[1], 10);
          mm = parseInt(tMatch[2], 10);
          ss = tMatch[3] ? parseInt(tMatch[3], 10) : 0;
        }
        return new Date(y, m, d, hh, mm, ss).getTime();
      }

      const parsed = Date.parse(sDate + (timePart ? ' ' + timePart : ''));
      if (isFinite(parsed)) return parsed;
    }

    return null;
  }

  // ---------- MySugr Tag Mapper (order-independent Japanese + English) ----------
  function mapMySugrTags(tagStr, timestamp) {
    const raw = String(tagStr == null ? '' : tagStr).trim();
    if (!raw) {
      return { timing: inferTimingFromTime(timestamp), extraTags: [], rawTags: '' };
    }

    const tokens = raw
      .split(/[,、\/]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const set = new Set(tokens.map((t) => t.toLowerCase()));

    const has = (...words) => words.some((w) => set.has(w.toLowerCase()));

    const isBefore = has('食前', 'before meal', 'fasting', '空腹時');
    const isAfter = has('食後', 'after meal');
    const isBreakfast = has('朝食', 'breakfast');
    const isLunch = has('昼食', 'lunch');
    const isDinner = has('夕食', 'dinner');
    const isBedtime = has('就寝', '就寝前', 'bedtime', 'before bed');
    const isSnack = has('軽食', '間食', 'snack');

    let timing = 'other';
    if (isBreakfast && isAfter) timing = 'breakfast_after';
    else if (isBreakfast) timing = 'breakfast_before';
    else if (isLunch && isAfter) timing = 'lunch_after';
    else if (isLunch) timing = 'lunch_before';
    else if (isDinner && isAfter) timing = 'dinner_after';
    else if (isDinner) timing = 'dinner_before';
    else if (isBedtime) timing = 'bedtime';
    else if (isSnack) timing = 'snack';
    else if (isBefore || isAfter) {
      // Meal wasn't tagged, infer meal from clock hour while keeping before/after!
      const h = new Date(timestamp).getHours();
      if (h < 10) timing = isAfter ? 'breakfast_after' : 'breakfast_before';
      else if (h < 15) timing = isAfter ? 'lunch_after' : 'lunch_before';
      else if (h < 21) timing = isAfter ? 'dinner_after' : 'dinner_before';
      else timing = 'bedtime';
    } else if (has('夜', 'night')) {
      timing = 'bedtime';
    }

    const timingTokens = new Set([
      '食前', '食後', '朝食', '昼食', '夕食', '就寝', '就寝前', '軽食', '間食', '夜',
      'before meal', 'after meal', 'breakfast', 'lunch', 'dinner', 'bedtime', 'snack', 'night', 'fasting',
    ]);
    const extraTags = tokens.filter((t) => !timingTokens.has(t.toLowerCase()));

    return { timing, extraTags, rawTags: raw };
  }

  function inferTimingFromTime(timestamp) {
    const h = new Date(timestamp).getHours();
    if (h >= 4 && h < 10) return 'breakfast_before';
    if (h >= 10 && h < 14) return 'lunch_before';
    if (h >= 16 && h < 20) return 'dinner_before';
    if (h >= 20 || h < 4) return 'bedtime';
    return 'other';
  }

  // ---------- MySugr Medication Parser: "薬A (1.000000), 薬B (1.000000)" ----------
  function parseMySugrMedications(medStr) {
    const raw = String(medStr == null ? '' : medStr).trim();
    if (!raw) return [];

    // Split by comma (half-width or full-width) or Japanese pause
    const parts = raw.split(/[,、]/).map((s) => s.trim()).filter(Boolean);
    const meds = [];

    for (const part of parts) {
      // Match "Name (1.000000)" or "Name (1錠)" or "Name 1錠"
      const parenMatch = /^(.+?)\s*[（(]\s*([0-9]+(?:\.[0-9]+)?)\s*([^）)]*)[）)]$/.exec(part);
      if (parenMatch) {
        const name = parenMatch[1].trim();
        const count = Math.round(parseFloat(parenMatch[2]) * 100) / 100;
        const unit = parenMatch[3].trim() || '錠';
        if (name) meds.push({ name, count: count > 0 ? count : 1, unit });
        continue;
      }

      const spaceMatch = /^(.+?)\s+([0-9]+(?:\.[0-9]+)?)\s*(錠|包|カプセル|粒|回|mg)?$/.exec(part);
      if (spaceMatch) {
        const name = spaceMatch[1].trim();
        const count = Math.round(parseFloat(spaceMatch[2]) * 100) / 100;
        const unit = spaceMatch[3] || '錠';
        if (name) meds.push({ name, count: count > 0 ? count : 1, unit });
        continue;
      }

      meds.push({ name: part, count: 1, unit: '錠' });
    }
    return meds;
  }

  // ---------- Column auto-detection for MySugr (JP/EN) & our own CSV ----------
  function detectColumns(headerRow) {
    const headers = headerRow.map((h) => String(h == null ? '' : h).trim());
    const findIdx = (patterns) => {
      for (const re of patterns) {
        const idx = headers.findIndex((h) => re.test(h));
        if (idx >= 0) return idx;
      }
      return -1;
    };

    return {
      date: findIdx([/^日付$/i, /^date$/i, /日付|date/i]),
      time: findIdx([/^時間$/i, /^時刻$/i, /^time$/i, /時間|時刻|time/i]),
      tags: findIdx([/^タグ$/i, /^タイミング$/i, /^tags?$/i, /タグ|タイミング/i]),
      extraTags: findIdx([/^追加タグ$/i]),
      glucose: findIdx([/血糖測定値/, /血糖値/, /blood\s*sugar/i, /glucose/i]),
      meds: findIdx([/^投薬$/i, /^服薬$/i, /^medication/i, /投薬|服薬|薬/i]),
      note: findIdx([/^備考$/i, /^メモ$/i, /^notes?$/i, /備考|メモ/i]),
      bp: findIdx([/^血圧$/i, /blood\s*pressure/i]),
      weight: findIdx([/体重/, /weight/i]),
      headers,
    };
  }

  // ---------- Main entry: Parse File (.xlsx or .csv) and prepare import plan ----------
  async function parseImportFile(file, existingRecords, existingMeds) {
    const fileName = file.name || '';
    const lower = fileName.toLowerCase();
    const buffer = await file.arrayBuffer();

    let parsed;
    if (lower.endsWith('.xlsx')) {
      parsed = await parseXlsxToRows(buffer);
    } else if (lower.endsWith('.csv') || lower.endsWith('.txt')) {
      parsed = await parseCsvBuffer(buffer);
    } else {
      // Try XLSX first, then CSV
      try {
        parsed = await parseXlsxToRows(buffer);
      } catch (_e) {
        parsed = await parseCsvBuffer(buffer);
      }
    }

    if (!parsed.rows || parsed.rows.length < 2) {
      throw new Error('取り込み可能なデータ行が見つかりませんでした。');
    }

    // Find header row (usually row 0, scan first 5 rows just in case)
    let headerRowIdx = 0;
    let cols = detectColumns(parsed.rows[0]);
    if (cols.glucose < 0 || cols.date < 0) {
      for (let i = 1; i < Math.min(5, parsed.rows.length); i++) {
        const candidate = detectColumns(parsed.rows[i]);
        if (candidate.glucose >= 0 && candidate.date >= 0) {
          headerRowIdx = i;
          cols = candidate;
          break;
        }
      }
    }

    if (cols.date < 0 || cols.glucose < 0) {
      throw new Error('「日付」または「血糖測定値」の列を検出できませんでした。MySugrからエクスポートしたExcelファイルかご確認ください。');
    }

    const existingSigs = new Set((existingRecords || []).map((r) => global.GlucoStorage.recordSignature(r)));
    const existingMedNames = new Set((existingMeds || []).map((m) => m.name.trim()));

    const newRecords = [];
    const seenInFile = new Set();
    let skippedNoGlucose = 0;
    let skippedDuplicate = 0;
    const medStats = new Map(); // name -> { name, counts: Map<count, freq>, unit }

    for (let i = headerRowIdx + 1; i < parsed.rows.length; i++) {
      const row = parsed.rows[i];
      if (!row || row.length === 0) continue;

      const rawGlucose = row[cols.glucose];
      if (rawGlucose == null || String(rawGlucose).trim() === '') {
        skippedNoGlucose++;
        continue;
      }
      const glucoseNum = parseFloat(String(rawGlucose).replace(/[^\d.]/g, ''));
      if (!isFinite(glucoseNum) || glucoseNum <= 0 || glucoseNum > 1000) {
        skippedNoGlucose++;
        continue;
      }

      const ts = parseDateTime(row[cols.date], cols.time >= 0 ? row[cols.time] : '');
      if (!ts || !isFinite(ts)) continue;

      const tagRaw = cols.tags >= 0 ? row[cols.tags] : '';
      const mappedTag = mapMySugrTags(tagRaw, ts);
      if (cols.extraTags >= 0 && row[cols.extraTags]) {
        const extras = String(row[cols.extraTags]).split(/[\/,、]/).map((s) => s.trim()).filter(Boolean);
        mappedTag.extraTags = [...new Set([...mappedTag.extraTags, ...extras])];
      }

      const meds = cols.meds >= 0 ? parseMySugrMedications(row[cols.meds]) : [];
      for (const m of meds) {
        if (!medStats.has(m.name)) {
          medStats.set(m.name, { name: m.name, unit: m.unit || '錠', counts: new Map(), total: 0 });
        }
        const st = medStats.get(m.name);
        st.total++;
        st.counts.set(m.count, (st.counts.get(m.count) || 0) + 1);
      }

      const noteParts = [];
      if (cols.note >= 0 && row[cols.note]) noteParts.push(String(row[cols.note]).trim());
      if (cols.bp >= 0 && row[cols.bp]) noteParts.push(`血圧: ${String(row[cols.bp]).trim()}`);
      if (cols.weight >= 0 && row[cols.weight]) noteParts.push(`体重: ${String(row[cols.weight]).trim()}kg`);

      const rec = global.GlucoStorage.normalizeRecord({
        timestamp: ts,
        glucose: Math.round(glucoseNum),
        timing: mappedTag.timing,
        extraTags: mappedTag.extraTags,
        rawTags: mappedTag.rawTags,
        medications: meds,
        note: noteParts.join(' / '),
        source: 'mysugr',
      });

      const sig = global.GlucoStorage.recordSignature(rec);
      if (existingSigs.has(sig) || seenInFile.has(sig)) {
        skippedDuplicate++;
        continue;
      }
      seenInFile.add(sig);
      newRecords.push(rec);
    }

    // Sort newest first
    newRecords.sort((a, b) => b.timestamp - a.timestamp);

    // Build discovered medications list (with most frequent count as default)
    const discoveredMeds = [];
    for (const st of medStats.values()) {
      let bestCount = 1;
      let bestFreq = -1;
      for (const [cnt, freq] of st.counts.entries()) {
        if (freq > bestFreq) {
          bestFreq = freq;
          bestCount = cnt;
        }
      }
      discoveredMeds.push({
        name: st.name,
        defaultCount: bestCount,
        unit: st.unit,
        occurrences: st.total,
        isNew: !existingMedNames.has(st.name),
      });
    }
    discoveredMeds.sort((a, b) => b.occurrences - a.occurrences);

    let minDate = null;
    let maxDate = null;
    if (newRecords.length > 0) {
      maxDate = new Date(newRecords[0].timestamp);
      minDate = new Date(newRecords[newRecords.length - 1].timestamp);
    }

    return {
      fileName,
      sheetName: parsed.sheetName,
      totalRows: parsed.rows.length - headerRowIdx - 1,
      newRecords,
      skippedDuplicate,
      skippedNoGlucose,
      discoveredMeds,
      minDate,
      maxDate,
      detectedColumns: cols,
    };
  }

  global.GlucoImporter = {
    parseImportFile,
    parseXlsxToRows,
    parseDateTime,
    mapMySugrTags,
    parseMySugrMedications,
  };
})(window);
