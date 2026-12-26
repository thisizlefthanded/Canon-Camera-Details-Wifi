/*
 * Reads standard Exif tags from JPEG, TIFF, CR2 and CR3 files, entirely in memory.
 *
 * JPEG/TIFF/Exif parsing follows the public standards. The CR3 container layout and
 * the CR2 signature are community-documented, not published by Canon. From Canon's
 * MakerNote only the firmware text is read; for shutter counts see shutterParsers.
 */
(function (root) {
  'use strict';

  const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';
  const MAX_STEPS = 10000; // ceiling on boxes/segments, so crafted files cannot stall the page
  const MAX_TEXT = 512;
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 129: 1 };

  const IFD0_TAGS = [
    [0x010f, 'Make', asText],
    [0x0110, 'Model', asText],
    [0x0131, 'Software', asText]
  ];
  // CameraOwnerName (0xA430) is skipped on purpose: it is personal data.
  const EXIF_TAGS = [
    [0x9003, 'Date taken', asText],
    [0xa431, 'Body serial number', asText],
    [0xa434, 'Lens model', asText],
    [0x829a, 'Exposure time', asExposure],
    [0x829d, 'Aperture', (e) => asRational(e, (v) => 'f/' + trimNumber(v, 1))],
    [0x8827, 'ISO', asIso],
    [0x920a, 'Focal length', (e) => asRational(e, (v) => trimNumber(v, 1) + ' mm')]
  ];

  // Documented by ExifTool (Canon tag 0x0007) and confirmed on an EOS 760D JPEG.
  const CANON_TAGS = [[0x0007, 'Canon firmware', (e) => (asText(e) || '').replace(/^Firmware Version\s*/i, '') || null]];

  /*
   * Hook for shutter-count parsers. Every entry is a TODO stub returning null.
   * To implement one: cite a public source for the tag, check it against a body with
   * a known count, then return a non-negative integer from parse(context), where
   * context = { format, fields, bytes: Uint8Array, makerNote: {start, end} | null }.
   */
  const shutterParsers = [
    {
      id: 'shutter-makernote-exif', label: 'Shutter count from Canon MakerNote (JPEG / CR2)', status: 'todo',
      note: 'TODO: no tag location has been verified for this project.', parse: () => null
    },
    {
      id: 'shutter-makernote-cr3', label: 'Shutter count from Canon MakerNote (CR3 CMT3)', status: 'todo',
      note: 'TODO: no tag location has been verified for this project.', parse: () => null
    }
  ];

  const PARSERS = [
    { id: 'exif', label: 'Exif tags in JPEG and TIFF', status: 'implemented', note: 'Standard Exif tags only.' },
    { id: 'cr2', label: 'Exif tags in CR2', status: 'implemented', note: 'Read as TIFF. The CR2 signature is community-documented.' },
    { id: 'cr3', label: 'Exif tags in CR3', status: 'implemented', note: 'Container layout is community-documented; tested with synthetic files only.' },
    { id: 'makernote', label: 'Canon MakerNote contents', status: 'todo', note: 'Only the firmware version is read; the rest is not decoded.' },
    { id: 'other', label: 'HEIF/HIF, CRW and video files', status: 'unsupported', note: 'Not read by this app.' }
  ];

  function inspect(arrayBuffer, fileName) {
    const result = {
      format: 'unknown',
      fields: [],
      makerNote: { present: false, bytes: null },
      shutter: {
        state: 'todo',
        message: 'Reading a shutter count from files is not implemented. No tag location has been verified, and image file numbers are not a shutter count.'
      },
      parsers: PARSERS.concat(shutterParsers).map(({ id, label, status, note }) => ({ id, label, status, note })),
      warnings: []
    };
    const warn = (message) => {
      if (!result.warnings.includes(message)) result.warnings.push(message);
    };
    try {
      const bytes = toBytes(arrayBuffer);
      if (!bytes || bytes.length === 0) {
        warn('The file is empty or could not be read.');
        return result;
      }
      const ctx = {
        bytes,
        view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        result,
        warn,
        makerNote: null
      };
      readFile(ctx, fileName);
      if (ctx.makerNote) result.makerNote = { present: true, bytes: ctx.makerNote.end - ctx.makerNote.start };
      runShutterParsers(ctx);
    } catch (e) {
      // Reads are bounds-checked; this is the last line of defence for the "never throws" promise.
      warn('The file could not be fully parsed.');
    }
    return result;
  }

  function toBytes(input) {
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    // Tag check instead of instanceof: buffers can come from another realm.
    return Object.prototype.toString.call(input) === '[object ArrayBuffer]' ? new Uint8Array(input) : null;
  }

  function readFile(ctx, fileName) {
    const { bytes, result, warn } = ctx;
    const end = bytes.length;
    if (end >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      result.format = 'JPEG';
      readJpeg(ctx);
    } else if (isTiff(ctx, 0, end)) {
      result.format = end >= 11 && bytes[8] === 0x43 && bytes[9] === 0x52 && bytes[10] === 2 ? 'CR2' : 'TIFF';
      readTiff(ctx, 0, end, 'IFD0');
    } else if (end >= 12 && fourcc(bytes, 4) === 'ftyp' && fourcc(bytes, 8) === 'crx ') {
      result.format = 'CR3';
      readCr3(ctx);
    } else {
      warn((fileName ? '"' + String(fileName).slice(0, 120) + '" is' : 'This is') + ' not a JPEG, TIFF, CR2 or CR3 file this app can read.');
      return;
    }
    if (result.fields.length === 0) warn('No supported metadata was found in this file.');
  }

  function runShutterParsers(ctx) {
    const { result, warn, bytes, makerNote } = ctx;
    for (const parser of shutterParsers) {
      let value = null;
      try {
        value = parser.parse({ format: result.format, fields: result.fields, bytes, makerNote });
      } catch (e) {
        warn('Shutter parser "' + parser.id + '" failed.');
      }
      if (Number.isSafeInteger(value) && value >= 0) {
        result.shutter = { state: 'candidate', value, parser: parser.id, message: value + ' (unverified, from ' + parser.label + ').' };
        return;
      }
    }
  }

  // --- JPEG -------------------------------------------------------------------

  function readJpeg(ctx) {
    const { bytes, view, warn } = ctx;
    let pos = 2;
    for (let step = 0; step < MAX_STEPS; step++) {
      if (pos + 2 > bytes.length) return warn('The JPEG ends before its image data.');
      if (bytes[pos] !== 0xff) return warn('The JPEG segment structure is damaged.');
      const marker = bytes[pos + 1];
      if (marker === 0xff) { pos += 1; continue; } // fill byte
      if (marker === 0xda || marker === 0xd9) return; // image data or end: no more headers
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // no payload
      if (pos + 4 > bytes.length) return warn('The JPEG ends before its image data.');
      const length = view.getUint16(pos + 2);
      if (length < 2) return warn('The JPEG segment structure is damaged.');
      const start = pos + 4;
      const declaredEnd = pos + 2 + length;
      const end = Math.min(declaredEnd, bytes.length);
      if (marker === 0xe1 && end - start >= 6 && fourcc(bytes, start) === 'Exif' && bytes[start + 4] === 0 && bytes[start + 5] === 0) {
        if (declaredEnd > bytes.length) warn('The Exif segment is truncated.');
        if (isTiff(ctx, start + 6, end)) readTiff(ctx, start + 6, end, 'IFD0');
        else warn('The Exif segment is damaged.');
        return;
      }
      pos = declaredEnd;
    }
    warn('Stopped reading: the JPEG has too many segments.');
  }

  // --- CR3 (ISO base media file format) ---------------------------------------

  function readCr3(ctx) {
    const { bytes, warn } = ctx;
    const budget = { left: MAX_STEPS };
    const moov = findBoxes(ctx, 0, bytes.length, budget, (b) => b.type === 'moov')[0];
    if (!moov) return warn('The CR3 metadata box (moov) was not found.');
    const canon = findBoxes(ctx, moov.start, moov.end, budget, (b) =>
      b.type === 'uuid' && b.end - b.start >= 16 && hex(bytes, b.start, 16) === CANON_UUID)[0];
    if (!canon) return warn('The Canon metadata box was not found in this CR3.');

    const blocks = findBoxes(ctx, canon.start + 16, canon.end, budget, (b) => /^CMT[123]$/.test(b.type));
    const block = (type) => blocks.find((b) => b.type === type);
    const readBlock = (type, ifdName) => {
      const box = block(type);
      if (!box) return;
      if (isTiff(ctx, box.start, box.end)) readTiff(ctx, box.start, box.end, ifdName, type + ' ');
      else warn('The ' + type + ' block is damaged.');
    };
    readBlock('CMT1', 'IFD0');
    readBlock('CMT2', 'Exif');
    const makerNote = block('CMT3');
    if (makerNote && makerNote.end > makerNote.start) {
      ctx.makerNote = { start: makerNote.start, end: makerNote.end };
      if (isTiff(ctx, makerNote.start, makerNote.end)) {
        const le = ctx.view.getUint16(makerNote.start) === 0x4949;
        addCanon({ ctx, start: makerNote.start, end: makerNote.end, le }, ctx.view.getUint32(makerNote.start + 4, le), 'CMT3 ');
      }
    }
  }

  // Walks sibling boxes and returns those matching; start/end delimit the payload.
  function findBoxes(ctx, from, to, budget, matches) {
    const { bytes, view, warn } = ctx;
    const found = [];
    let pos = from;
    while (pos + 8 <= to) {
      if (budget.left-- <= 0) {
        warn('Stopped reading: the CR3 has too many boxes.');
        break;
      }
      const type = fourcc(bytes, pos + 4);
      let size = view.getUint32(pos);
      let header = 8;
      if (size === 1) {
        if (pos + 16 > to) { warn('The CR3 box structure is truncated.'); break; }
        size = view.getUint32(pos + 8) * 4294967296 + view.getUint32(pos + 12);
        header = 16;
      } else if (size === 0) {
        size = to - pos; // "extends to the end"
      }
      if (size < header) { warn('The CR3 box structure is damaged.'); break; }
      const box = { type, start: pos + header, end: Math.min(pos + size, to) };
      if (matches(box)) {
        if (pos + size > to) warn('The CR3 metadata is truncated.');
        found.push(box);
      }
      pos += size;
    }
    return found;
  }

  // --- TIFF / Exif ------------------------------------------------------------

  function isTiff(ctx, start, end) {
    if (end - start < 8) return false;
    const order = ctx.view.getUint16(start);
    if (order !== 0x4949 && order !== 0x4d4d) return false;
    return ctx.view.getUint16(start + 2, order === 0x4949) === 42;
  }

  // Offsets inside a TIFF block are relative to `start` and may not leave [start, end).
  function readTiff(ctx, start, end, ifdName, prefix) {
    const tiff = { ctx, start, end, le: ctx.view.getUint16(start) === 0x4949 };
    const entries = readIfd(tiff, ctx.view.getUint32(start + 4, tiff.le));
    if (ifdName === 'Exif') return addExif(tiff, entries, prefix);
    addFields(tiff, entries, IFD0_TAGS, (prefix || '') + 'IFD0');
    const pointer = entries.get(0x8769);
    if (pointer) {
      const offset = unsigned(pointer);
      if (offset === null) ctx.warn('The Exif block pointer is damaged.');
      else addExif(tiff, readIfd(tiff, offset), prefix);
    }
  }

  function addExif(tiff, entries, prefix) {
    addFields(tiff, entries, EXIF_TAGS, (prefix || '') + 'Exif');
    const note = entries.get(0x927c);
    if (note && note.at !== null && note.size > 0) {
      tiff.ctx.makerNote = { start: note.at, end: note.at + note.size };
      addCanon(tiff, note.at - tiff.start, prefix);
    }
  }

  // In JPEG and CR2 the Canon MakerNote is a plain directory whose offsets count from the TIFF header.
  function addCanon(tiff, offset, prefix) {
    const make = tiff.ctx.result.fields.find((field) => field.label === 'Make');
    if (!make || !/^canon$/i.test(make.value)) return;
    // Private data may be laid out differently on other bodies; that is not worth a warning.
    const quiet = Object.assign({}, tiff, { ctx: Object.assign({}, tiff.ctx, { warn() {} }) });
    addFields(quiet, readIfd(quiet, offset), CANON_TAGS, (prefix || '') + 'MakerNote');
  }

  function readIfd(tiff, offset) {
    const { ctx, start, end, le } = tiff;
    const entries = new Map();
    const at = start + offset;
    if (offset < 8 || at + 2 > end) {
      ctx.warn('A metadata directory points outside the file.');
      return entries;
    }
    const total = ctx.view.getUint16(at, le);
    for (let i = 0; i < total; i++) {
      const pos = at + 2 + i * 12;
      if (pos + 12 > end) {
        ctx.warn('A metadata directory is truncated.');
        break;
      }
      const tag = ctx.view.getUint16(pos, le);
      const type = ctx.view.getUint16(pos + 2, le);
      const count = ctx.view.getUint32(pos + 4, le);
      const size = (TYPE_SIZE[type] || 0) * count;
      let valueAt = null;
      if (size > 0) {
        valueAt = size <= 4 ? pos + 8 : start + ctx.view.getUint32(pos + 8, le);
        if (valueAt + size > end) valueAt = null;
      }
      if (!entries.has(tag)) entries.set(tag, { tag, type, count, size, at: valueAt, tiff });
    }
    return entries;
  }

  function addFields(tiff, entries, tags, source) {
    for (const [tag, label, format] of tags) {
      const entry = entries.get(tag);
      if (!entry) continue;
      if (entry.at === null) {
        if (entry.count > 0) tiff.ctx.warn(label + ' could not be read (damaged or truncated).');
        continue;
      }
      const value = format(entry, entries);
      if (value) {
        tiff.ctx.result.fields.push({ label, value, source: source + ' 0x' + tag.toString(16).toUpperCase().padStart(4, '0') });
      }
    }
  }

  // --- Value formatting: each returns null for a wrong type or meaningless value -

  function asText(entry) {
    if (entry.type !== 2 && entry.type !== 129) return null; // ASCII, or UTF-8 (Exif 3.0)
    const raw = entry.tiff.ctx.bytes.subarray(entry.at, entry.at + Math.min(entry.size, MAX_TEXT));
    const nul = raw.indexOf(0);
    const decoded = new TextDecoder('utf-8').decode(nul === -1 ? raw : raw.subarray(0, nul));
    return decoded.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() || null;
  }

  function unsigned(entry) {
    if (!entry || entry.at === null) return null;
    const { ctx, le } = entry.tiff;
    if (entry.type === 3) return ctx.view.getUint16(entry.at, le);
    return entry.type === 4 || entry.type === 13 ? ctx.view.getUint32(entry.at, le) : null;
  }

  function asRational(entry, format) {
    if (entry.type !== 5) return null;
    const { ctx, le } = entry.tiff;
    const denominator = ctx.view.getUint32(entry.at + 4, le);
    const value = ctx.view.getUint32(entry.at, le) / denominator;
    return denominator > 0 && value > 0 ? format(value) : null; // 0 means "unknown" for these tags
  }

  function asExposure(entry) {
    return asRational(entry, (seconds) => {
      const inverse = 1 / seconds;
      const rounded = Math.round(inverse);
      // 1/125 reads better than 0.008, but 0.3 s must not become "1/3".
      if (rounded > 1 && Math.abs(inverse - rounded) / inverse < 0.02) return '1/' + rounded + ' s';
      return trimNumber(seconds, 2) + ' s';
    });
  }

  function asIso(entry, entries) {
    const iso = unsigned(entry);
    if (!iso) return null;
    if (iso < 65535) return String(iso);
    // The tag is 16-bit; Exif stores larger values in RecommendedExposureIndex.
    const extended = unsigned(entries.get(0x8832));
    return extended ? String(extended) : '65535 or higher';
  }

  function trimNumber(value, digits) {
    return String(Number(value.toFixed(digits)));
  }

  function fourcc(bytes, at) {
    return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  }

  function hex(bytes, at, length) {
    let out = '';
    for (let i = at; i < at + length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  const api = { inspect, shutterParsers };
  root.CCD = root.CCD || {};
  root.CCD.fileMetadata = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
