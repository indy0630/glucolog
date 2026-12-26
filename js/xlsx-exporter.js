/* ==========================================================================
   xlsx-exporter.js — Zero-dependency pure-JS .xlsx (OOXML ZIP) exporter
   Generates a genuine Excel workbook matching the exact MySugr Japanese schema
   (Sheet: "日誌", 28 columns A..AB, Excel serial dates, exact tag/med formats)
   ========================================================================== */
(function (global) {
  'use strict';

  const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

  const MYSUGR_HEADERS = [
    '日付',
    '時間',
    'タグ',
    '血糖測定値（mg/dL）',
    'インスリン注射単位（インスリンペン）',
    '基本注射単位',
    'インスリン注射単位（ポンプ）',
    'インスリン（食事）',
    'インスリン（補正）',
    '一時的な基本パーセンテージ',
    '一時的な基本持続時間',
    '食事中の糖質（グラム、比率1）',
    '食事の内容',
    '活動持続時間',
    '活動の強度（1：緩やか、2：普通、3：激しい）',
    '活動の内容',
    'ステップ',
    '備考',
    '場所',
    '血圧',
    '体重（kg）',
    'HbA1c (パーセント)',
    'ケトン',
    '食品種別',
    '投薬',
    'タイムゾーン',
    '緯度',
    '経度',
  ];

  const TIMING_TO_MYSUGR_TAG = {
    breakfast_before: '食前, 朝食',
    breakfast_after: '食後, 朝食',
    lunch_before: '昼食, 食前',
    lunch_after: '昼食, 食後',
    dinner_before: '食前, 夕食',
    dinner_after: '食後, 夕食',
    bedtime: '就寝',
    snack: '軽食',
    other: '',
  };

  // ---------- IEEE 802.3 CRC-32 ----------
  const CRC_TABLE = (function () {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // ---------- Minimal ZIP Builder (DEFLATE via CompressionStream, STORED fallback) ----------
  async function compressRawDeflate(bytes) {
    if (typeof CompressionStream === 'undefined') {
      return { method: 0, data: bytes };
    }
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return { method: 8, data: new Uint8Array(buf) };
    } catch (_e) {
      return { method: 0, data: bytes };
    }
  }

  function dosDateTime(date) {
    const d = date || new Date();
    const year = Math.max(1980, d.getFullYear()) - 1980;
    const dosDate = (year << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    return { dosDate, dosTime };
  }

  async function buildZip(files) {
    const encoder = new TextEncoder();
    const nowDos = dosDateTime(new Date());
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const file of files) {
      const nameBytes = encoder.encode(file.name);
      const rawBytes = typeof file.content === 'string' ? encoder.encode(file.content) : file.content;
      const checksum = crc32(rawBytes);
      const compressed = await compressRawDeflate(rawBytes);
      const compBytes = compressed.data;
      const method = compressed.method;

      // Local File Header (30 bytes + filename)
      const lh = new ArrayBuffer(30 + nameBytes.length);
      const lhv = new DataView(lh);
      lhv.setUint32(0, 0x04034b50, true);
      lhv.setUint16(4, 20, true); // version needed
      lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lhv.setUint16(8, method, true);
      lhv.setUint16(10, nowDos.dosTime, true);
      lhv.setUint16(12, nowDos.dosDate, true);
      lhv.setUint32(14, checksum, true);
      lhv.setUint32(18, compBytes.length, true);
      lhv.setUint32(22, rawBytes.length, true);
      lhv.setUint16(26, nameBytes.length, true);
      lhv.setUint16(28, 0, true);
      new Uint8Array(lh, 30).set(nameBytes);

      localParts.push(new Uint8Array(lh), compBytes);

      // Central Directory Header (46 bytes + filename)
      const cd = new ArrayBuffer(46 + nameBytes.length);
      const cdv = new DataView(cd);
      cdv.setUint32(0, 0x02014b50, true);
      cdv.setUint16(4, 20, true); // version made by
      cdv.setUint16(6, 20, true); // version needed
      cdv.setUint16(8, 0x0800, true); // UTF-8 flag
      cdv.setUint16(10, method, true);
      cdv.setUint16(12, nowDos.dosTime, true);
      cdv.setUint16(14, nowDos.dosDate, true);
      cdv.setUint32(16, checksum, true);
      cdv.setUint32(20, compBytes.length, true);
      cdv.setUint32(24, rawBytes.length, true);
      cdv.setUint16(28, nameBytes.length, true);
      cdv.setUint16(30, 0, true);
      cdv.setUint16(32, 0, true);
      cdv.setUint16(34, 0, true);
      cdv.setUint16(36, 0, true);
      cdv.setUint32(38, 0, true);
      cdv.setUint32(42, offset, true);
      new Uint8Array(cd, 46).set(nameBytes);

      centralParts.push(new Uint8Array(cd));
      offset += 30 + nameBytes.length + compBytes.length;
    }

    let cdSize = 0;
    for (const part of centralParts) cdSize += part.length;

    // End of Central Directory (22 bytes)
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }

  // ---------- XML & Excel Cell Helpers ----------
  function xmlEscape(str) {
    return String(str == null ? '' : str)
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function colIndexToLetters(idx) {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function localTimestampToExcelSerial(ts) {
    const d = new Date(ts);
    const utcWall = Date.UTC(
      d.getFullYear(),
      d.getMonth(),
      d.getDate(),
      d.getHours(),
      d.getMinutes(),
      d.getSeconds()
    );
    return (utcWall - EXCEL_EPOCH_UTC) / 86400000;
  }

  function formatTimezoneGMT(ts) {
    const offsetMin = -new Date(ts).getTimezoneOffset(); // JST => +540
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return `GMT${sign}${hh}:${mm}`;
  }

  function formatRecordTags(rec) {
    const parts = [];
    const base = TIMING_TO_MYSUGR_TAG[rec.timing] || '';
    const baseTokens = new Set(
      base ? base.split(',').map((s) => s.trim()).filter(Boolean) : []
    );
    if (base) parts.push(base);
    if (Array.isArray(rec.extraTags) && rec.extraTags.length > 0) {
      for (const t of rec.extraTags) {
        const clean = String(t || '').trim();
        if (clean && !baseTokens.has(clean)) {
          parts.push(clean);
          baseTokens.add(clean);
        }
      }
    }
    return parts.join(', ');
  }

  function formatRecordMeds(rec) {
    if (!Array.isArray(rec.medications) || rec.medications.length === 0) return '';
    return rec.medications
      .filter((m) => m && m.name)
      .map((m) => {
        const cnt = isFinite(Number(m.count)) && Number(m.count) > 0 ? Number(m.count) : 1;
        return `${m.name} (${cnt.toFixed(6)})`;
      })
      .join(', ');
  }

  // ---------- Build OOXML Parts ----------
  async function exportMySugrXlsxBlob(records) {
    const sorted = [...(records || [])].sort((a, b) => b.timestamp - a.timestamp);

    // Shared Strings Table (deduplicated for smaller file & fast Excel loading)
    const ssMap = new Map();
    const ssList = [];
    function getSharedStringIdx(str) {
      const s = String(str);
      if (ssMap.has(s)) return ssMap.get(s);
      const idx = ssList.length;
      ssMap.set(s, idx);
      ssList.push(s);
      return idx;
    }

    // Pre-register headers
    const headerRowCells = MYSUGR_HEADERS.map((h, colIdx) => {
      const ref = `${colIndexToLetters(colIdx)}1`;
      const sIdx = getSharedStringIdx(h);
      return `<c r="${ref}" t="s" s="4"><v>${sIdx}</v></c>`;
    }).join('');

    const rowXmlParts = [`<row r="1">${headerRowCells}</row>`];

    for (let i = 0; i < sorted.length; i++) {
      const rec = sorted[i];
      const rNum = i + 2;
      const serial = localTimestampToExcelSerial(rec.timestamp);
      const serialStr = serial.toFixed(12);
      const tagsStr = formatRecordTags(rec);
      const medsStr = formatRecordMeds(rec);
      const noteStr = rec.note ? String(rec.note).trim() : '';
      const tzStr = formatTimezoneGMT(rec.timestamp);

      const cells = [];
      // A: 日付 (style 1 = yyyy/mm/dd)
      cells.push(`<c r="A${rNum}" s="1"><v>${serialStr}</v></c>`);
      // B: 時間 (style 2 = hh:mm:ss)
      cells.push(`<c r="B${rNum}" s="2"><v>${serialStr}</v></c>`);
      // C: タグ
      if (tagsStr) {
        cells.push(`<c r="C${rNum}" t="s"><v>${getSharedStringIdx(tagsStr)}</v></c>`);
      }
      // D: 血糖測定値（mg/dL）(style 3 = integer 0)
      if (isFinite(rec.glucose) && rec.glucose > 0) {
        cells.push(`<c r="D${rNum}" s="3"><v>${Math.round(rec.glucose)}</v></c>`);
      }
      // R: 備考
      if (noteStr) {
        cells.push(`<c r="R${rNum}" t="s"><v>${getSharedStringIdx(noteStr)}</v></c>`);
      }
      // Y: 投薬
      if (medsStr) {
        cells.push(`<c r="Y${rNum}" t="s"><v>${getSharedStringIdx(medsStr)}</v></c>`);
      }
      // Z: タイムゾーン
      cells.push(`<c r="Z${rNum}" t="s"><v>${getSharedStringIdx(tzStr)}</v></c>`);

      rowXmlParts.push(`<row r="${rNum}">${cells.join('')}</row>`);
    }

    const lastRow = sorted.length + 1;

    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;

    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="日誌" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

    const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;

    // Styles:
    // s=0: Default General
    // s=1: Date (custom numFmtId 164 = yyyy/mm/dd)
    // s=2: Time (built-in numFmtId 21 = hh:mm:ss)
    // s=3: Integer (built-in numFmtId 1 = 0)
    // s=4: Header (bold + light teal fill)
    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy/mm/dd"/>
  </numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Yu Gothic"/></font>
    <font><b/><sz val="11"/><name val="Yu Gothic"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE6F4F1"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="21" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`;

    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${ssList.length}" uniqueCount="${ssList.length}">${ssList.map((s) => `<si><t>${xmlEscape(s)}</t></si>`).join('')}</sst>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:AB${lastRow}"/>
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <cols>
    <col min="1" max="1" width="13" customWidth="1"/>
    <col min="2" max="2" width="11" customWidth="1"/>
    <col min="3" max="3" width="18" customWidth="1"/>
    <col min="4" max="4" width="18" customWidth="1"/>
    <col min="18" max="18" width="24" customWidth="1"/>
    <col min="25" max="25" width="38" customWidth="1"/>
    <col min="26" max="26" width="13" customWidth="1"/>
  </cols>
  <sheetData>${rowXmlParts.join('')}</sheetData>
</worksheet>`;

    return buildZip([
      { name: '[Content_Types].xml', content: contentTypesXml },
      { name: '_rels/.rels', content: rootRelsXml },
      { name: 'xl/workbook.xml', content: workbookXml },
      { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
      { name: 'xl/styles.xml', content: stylesXml },
      { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
      { name: 'xl/worksheets/sheet1.xml', content: sheetXml },
    ]);
  }

  global.GlucoExporter = {
    MYSUGR_HEADERS,
    exportMySugrXlsxBlob,
    localTimestampToExcelSerial,
    formatRecordTags,
    formatRecordMeds,
  };
})(window);
