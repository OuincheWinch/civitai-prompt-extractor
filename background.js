/**
 * Civitai Prompt Extractor — Background Service Worker
 *
 * Simple approach: right-click image → fetch bytes → parse
 * embedded metadata (PNG tEXt/iTXt chunks, JPEG EXIF/XMP) → clipboard.
 */

/* ──────────────── Context Menu ──────────────── */
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'extract-prompt',
    title: '🎨 Extract Prompt from Image',
    contexts: ['image'],
    documentUrlPatterns: [
      '*://civitai.com/*',
      '*://*.civitai.com/*',
      '*://civitai.red/*',
      '*://*.civitai.red/*',
      '*://civitai.green/*',
      '*://*.civitai.green/*',
      '*://x.com/*',
      '*://*.x.com/*',
      '*://twitter.com/*',
      '*://*.twitter.com/*',
      '*://facebook.com/*',
      '*://*.facebook.com/*'
    ]
  });
});

/* ──────────────── Click Handler ──────────────── */
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'extract-prompt') return;

  const imgUrl = info.srcUrl;
  if (!imgUrl) return;

  try {
    // Fetch image bytes
    const res = await fetch(imgUrl);
    if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);

    // Parse metadata from raw bytes
    const meta = await parseImageMeta(bytes);

    if (!meta || Object.keys(meta).length === 0) {
      await showNotification(tab.id, '❌ No generation data found in this image.');
      return;
    }

    // Format and copy
    const text = formatMeta(meta);
    await copyToClipboard(tab.id, text);

    // Store for popup
    await chrome.storage.local.set({ lastMeta: meta, lastTs: Date.now() });

    // Try to open the Chrome Extension Popup (Chrome 127+)
    if (chrome.action && typeof chrome.action.openPopup === 'function') {
      try {
        await chrome.action.openPopup();
      } catch (e) {
        console.warn('Failed to open extension popup programmatically:', e);
      }
    }

    // Always inject the gorgeous modal directly into the current tab page!
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: showMetadataModal,
      args: [meta]
    });

  } catch (err) {
    console.error('[PromptExtractor]', err);
    await showNotification(tab.id, '❌ ' + (err.message || 'Error extracting metadata'));
  }
});

/* ──────────────── Messages from popup ──────────────── */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'GET_LAST_META') {
    chrome.storage.local.get(['lastMeta', 'lastTs'], (data) => {
      sendResponse(data);
    });
    return true;
  }
});

/* ════════════════════════════════════════════════════════
   IMAGE METADATA PARSER
   Reads generation info from PNG tEXt/iTXt and JPEG EXIF
   ════════════════════════════════════════════════════════ */

async function parseImageMeta(bytes) {
  let meta = null;
  // PNG signature: 137 80 78 71 13 10 26 10
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
    meta = await parsePNG(bytes);
  }
  // JPEG signature: FF D8 FF
  else if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    meta = await parseJPEG(bytes);
  }
  // WebP signature: RIFF....WEBP
  else if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[4] === 0x57 && bytes[8] === 0x57) {
    meta = await parseWebP(bytes);
  }

  if (!meta) return null;

  // Post-process / Normalize structured fields
  const candidateKeys = ['parameters', 'UserComment', 'ImageDescription', 'Comment', 'Description', 'iptc_data'];
  for (const key of candidateKeys) {
    if (meta[key] && typeof meta[key] === 'string') {
      const parsed = extractA1111Style(meta[key]);
      if (parsed && (parsed.prompt || parsed.parameters)) {
        Object.assign(meta, parsed);
        break;
      }
    }
  }

  return Object.keys(meta).length > 0 ? meta : null;
}

/* ──────────────── PNG Parser ──────────────── */
async function parsePNG(bytes) {
  const meta = {};
  let offset = 8; // skip signature

  while (offset < bytes.length - 8) {
    const length = readUint32(bytes, offset);
    const type = readString(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (type === 'tEXt') {
      // Format: keyword\0text
      const data = bytes.slice(dataStart, dataEnd);
      const nullPos = data.indexOf(0);
      if (nullPos > 0) {
        const key = readString(data, 0, nullPos);
        const value = readString(data, nullPos + 1, data.length - nullPos - 1);
        meta[key] = value;
      }
    }

    if (type === 'iTXt') {
      // Format: keyword\0 compressionFlag(1) compressionMethod(1) langTag\0 translatedKeyword\0 text
      const data = bytes.slice(dataStart, dataEnd);
      const nullPos = data.indexOf(0);
      if (nullPos > 0) {
        const key = readString(data, 0, nullPos);
        const compressionFlag = data[nullPos + 1];
        // Skip compressionMethod, langTag\0, translatedKeyword\0
        let textStart = nullPos + 3; // skip \0 + comprFlag + comprMethod
        // Find next two \0 bytes (langTag and translatedKeyword)
        let nullCount = 0;
        for (let i = textStart; i < data.length; i++) {
          if (data[i] === 0) {
            nullCount++;
            if (nullCount === 2) {
              textStart = i + 1;
              break;
            }
          }
        }
        if (compressionFlag === 0) {
          const value = decodeUTF8(data.slice(textStart));
          meta[key] = value;
        } else {
          // Compressed iTXt — try decompressing (zlib)
          try {
            const compressed = data.slice(textStart);
            const value = await inflateText(compressed);
            if (value) meta[key] = value;
          } catch (e) {
            // Skip if decompression fails
          }
        }
      }
    }

    if (type === 'IEND') break;

    offset = dataEnd + 4; // skip CRC
  }

  return Object.keys(meta).length > 0 ? meta : null;
}

/* ──────────────── JPEG Parser ──────────────── */
async function parseJPEG(bytes) {
  const meta = {};
  let offset = 2; // skip SOI

  while (offset < bytes.length - 4) {
    if (bytes[offset] !== 0xFF) break;

    const marker = bytes[offset + 1];

    // SOS (Start of Scan) — image data follows, stop parsing
    if (marker === 0xDA) break;

    const segmentLength = readUint16(bytes, offset + 2);
    const segmentData = bytes.slice(offset + 4, offset + 2 + segmentLength);

    // APP1 — EXIF or XMP
    if (marker === 0xE1) {
      const header = readString(segmentData, 0, 6);

      if (header === 'Exif\0\0' || header.startsWith('Exif')) {
        const exifMeta = parseExif(segmentData);
        Object.assign(meta, exifMeta);
      }

      // XMP data
      const xmpHeader = readString(segmentData, 0, 29);
      if (xmpHeader.includes('adobe') || xmpHeader.includes('xmp') || xmpHeader.includes('XMP')) {
        const xmpText = readString(segmentData, 29, segmentData.length - 29);
        const xmpMeta = parseXMP(xmpText);
        Object.assign(meta, xmpMeta);
      }
    }

    // APP13 — IPTC (sometimes has descriptions)
    if (marker === 0xED) {
      const text = readString(segmentData, 0, segmentData.length);
      if (text.includes('parameters') || text.includes('prompt')) {
        meta['iptc_data'] = text;
      }
    }

    // COM (Comment marker 0xFE) — plain text comment
    if (marker === 0xFE) {
      const comment = readString(segmentData, 0, segmentData.length);
      if (comment.length > 5) {
        meta['Comment'] = comment;
      }
    }

    offset += 2 + segmentLength;
  }

  // Also try brute-force text search for common AI metadata patterns
  const textMeta = bruteForceSearch(bytes);
  Object.assign(meta, textMeta);

  return Object.keys(meta).length > 0 ? meta : null;
}

/* ──────────────── WebP Parser ──────────────── */
async function parseWebP(bytes) {
  // WebP can contain EXIF in a chunk with FourCC "EXIF"
  const meta = {};
  let offset = 12; // skip RIFF header + WEBP

  while (offset < bytes.length - 8) {
    const chunkId = readString(bytes, offset, 4);
    const chunkSize = readUint32LE(bytes, offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'EXIF') {
      const exifData = bytes.slice(dataStart, dataStart + chunkSize);
      const exifMeta = parseExif(exifData);
      Object.assign(meta, exifMeta);
    }

    if (chunkId === 'XMP ') {
      const xmpText = readString(bytes, dataStart, chunkSize);
      const xmpMeta = parseXMP(xmpText);
      Object.assign(meta, xmpMeta);
    }

    offset = dataStart + chunkSize + (chunkSize % 2); // padding
  }

  const textMeta = bruteForceSearch(bytes);
  Object.assign(meta, textMeta);

  return Object.keys(meta).length > 0 ? meta : null;
}

/* ──────────────── EXIF Parser ──────────────── */
function parseExif(data) {
  const meta = {};

  const header = readString(data, 0, 6);
  if (header !== 'Exif\0\0' && !header.startsWith('Exif')) {
    return meta;
  }

  let tiffStart = 6;
  if (readString(data, tiffStart, 2) !== 'II' && readString(data, tiffStart, 2) !== 'MM') {
    const idxII = data.indexOf(0x49); // 'I'
    const idxMM = data.indexOf(0x4D); // 'M'
    if (idxII >= 0 && data[idxII + 1] === 0x49) {
      tiffStart = idxII;
    } else if (idxMM >= 0 && data[idxMM + 1] === 0x4D) {
      tiffStart = idxMM;
    } else {
      return meta;
    }
  }

  const byteOrder = readString(data, tiffStart, 2);
  const isLittleEndian = (byteOrder === 'II');

  function read16(offset) {
    if (isLittleEndian) {
      return data[offset] | (data[offset + 1] << 8);
    } else {
      return (data[offset] << 8) | data[offset + 1];
    }
  }

  function read32(offset) {
    if (isLittleEndian) {
      return data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24);
    } else {
      return (data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
    }
  }

  const firstIfdOffset = tiffStart + read32(tiffStart + 4);

  function parseIFD(ifdOffset) {
    if (ifdOffset >= data.length) return;
    const numEntries = read16(ifdOffset);
    let entryOffset = ifdOffset + 2;

    for (let i = 0; i < numEntries; i++) {
      if (entryOffset + 12 > data.length) break;
      const tag = read16(entryOffset);
      const type = read16(entryOffset + 2);
      const count = read32(entryOffset + 4);
      const valueOffset = read32(entryOffset + 8);

      const typeSizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
      const size = typeSizes[type] || 1;
      const totalSize = count * size;

      let valBytes;
      if (totalSize <= 4) {
        valBytes = data.slice(entryOffset + 8, entryOffset + 8 + totalSize);
      } else {
        const absOffset = tiffStart + valueOffset;
        valBytes = data.slice(absOffset, absOffset + totalSize);
      }

      if (tag === 0x8769) {
        parseIFD(tiffStart + valueOffset);
      }

      if (tag === 0x9286) {
        if (valBytes.length > 8) {
          const charCode = readString(valBytes, 0, 8);
          const commentBytes = valBytes.slice(8);
          let comment = '';
          if (charCode.startsWith('UNICODE')) {
            comment = decodeUTF16(commentBytes);
            if (!comment) {
              comment = decodeUTF8(commentBytes);
            }
          } else {
            comment = decodeUTF8(commentBytes);
          }
          comment = comment.replace(/\0+$/, '').trim();
          if (comment) meta['UserComment'] = comment;
        }
      }

      if (tag === 0x010E) {
        const desc = decodeUTF8(valBytes).replace(/\0+$/, '').trim();
        if (desc) meta['ImageDescription'] = desc;
      }

      entryOffset += 12;
    }
  }

  try {
    parseIFD(firstIfdOffset);
  } catch (e) {
    console.error('Error parsing Exif IFD:', e);
  }

  const rawText = meta.UserComment || meta.ImageDescription;
  if (rawText) {
    const a1111 = extractA1111Style(rawText);
    if (a1111 && Object.keys(a1111).length > 0) {
      Object.assign(meta, a1111);
    } else {
      meta.prompt = rawText;
    }
  }

  return meta;
}

/* ──────────────── XMP Parser ──────────────── */
function parseXMP(xmpText) {
  const meta = {};

  const descMatch = xmpText.match(/<dc:description[^>]*>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/);
  if (descMatch) {
    const desc = descMatch[1].trim();
    if (desc.length > 10) {
      const parsed = extractA1111Style(desc);
      if (parsed && Object.keys(parsed).length > 0) {
        Object.assign(meta, parsed);
      } else {
        meta['Description'] = desc;
      }
    }
  }

  return meta;
}

/* ──────────────── Brute-Force Text Search ──────────────── */
function bruteForceSearch(bytes) {
  const searchLen = Math.min(bytes.length, 102400);
  const searchBytes = bytes.slice(0, searchLen);

  // Try UTF-8
  let text = decodeUTF8(searchBytes);
  let meta = extractA1111Style(text, true);
  if (meta && (meta.prompt || meta.parameters)) return meta;

  // Try UTF-16LE aligned
  try {
    text = new TextDecoder('utf-16le').decode(searchBytes);
    meta = extractA1111Style(text, true);
    if (meta && (meta.prompt || meta.parameters)) return meta;
  } catch (e) {}

  // Try UTF-16LE shifted by 1 byte
  try {
    text = new TextDecoder('utf-16le').decode(searchBytes.slice(1));
    meta = extractA1111Style(text, true);
    if (meta && (meta.prompt || meta.parameters)) return meta;
  } catch (e) {}

  // Try UTF-16BE aligned
  try {
    text = new TextDecoder('utf-16be').decode(searchBytes);
    meta = extractA1111Style(text, true);
    if (meta && (meta.prompt || meta.parameters)) return meta;
  } catch (e) {}

  // Try UTF-16BE shifted by 1 byte
  try {
    text = new TextDecoder('utf-16be').decode(searchBytes.slice(1));
    meta = extractA1111Style(text, true);
    if (meta && (meta.prompt || meta.parameters)) return meta;
  } catch (e) {}

  return {};
}

/* ──────────────── A1111/Forge Parameter Extraction ──────────────── */
function extractA1111Style(text, strict = false) {
  const meta = {};

  text = text.replace(/^UNICODE\0*/i, '').trim();

  const negIdx = text.indexOf('Negative prompt:');
  const stepsIdx = text.indexOf('Steps:');

  if (stepsIdx > 0) {
    const promptEnd = negIdx > 0 ? negIdx : stepsIdx;

    let promptStart = 0;
    for (let i = promptEnd - 1; i >= 0; i--) {
      const c = text.charCodeAt(i);
      if (c < 32 && c !== 10 && c !== 13 && c !== 9) {
        promptStart = i + 1;
        break;
      }
    }

    const prompt = text.slice(promptStart, promptEnd).trim();
    if (prompt.length > 5) {
      meta.prompt = prompt;
    }

    if (negIdx > 0) {
      const negText = text.slice(negIdx + 16, stepsIdx).trim();
      if (negText.length > 0) {
        meta.negativePrompt = negText;
      }
    }

    const paramsText = text.slice(stepsIdx);
    let paramsEnd = paramsText.length;
    for (let i = 0; i < paramsText.length; i++) {
      const c = paramsText.charCodeAt(i);
      if (c === 0 || (c < 32 && c !== 10 && c !== 13 && c !== 9)) {
        paramsEnd = i;
        break;
      }
    }
    const paramsLine = paramsText.slice(0, paramsEnd).trim();
    meta.parameters = paramsLine;

    const pairs = paramsLine.split(',').map(s => s.trim());
    for (const pair of pairs) {
      const colonIdx = pair.indexOf(':');
      if (colonIdx > 0) {
        const key = pair.slice(0, colonIdx).trim();
        const val = pair.slice(colonIdx + 1).trim();
        if (key && val) meta['_param_' + key] = val;
      }
    }
    return cleanJsonPrompt(meta);
  }

  if (negIdx > 0) {
    meta.prompt = text.slice(0, negIdx).trim();
    meta.negativePrompt = text.slice(negIdx + 16).trim();
    return cleanJsonPrompt(meta);
  }

  if (!strict && text.length > 5) {
    meta.prompt = text;
    return cleanJsonPrompt(meta);
  }

  return null;
}

function cleanJsonPrompt(meta) {
  if (!meta) return meta;
  if (meta.prompt && meta.prompt.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(meta.prompt);
      if (obj && typeof obj === 'object') {
        if (obj.prompt) {
          meta.prompt = obj.prompt;
        } else {
          meta.prompt = '';
        }
        if (obj.negativePrompt && !meta.negativePrompt) {
          meta.negativePrompt = obj.negativePrompt;
        }
        // Extract parameters from JSON if not present
        for (const [k, v] of Object.entries(obj)) {
          if (k !== 'prompt' && k !== 'negativePrompt' && typeof v !== 'object') {
            const paramKey = '_param_' + k;
            if (!meta[paramKey]) {
              meta[paramKey] = String(v);
            }
          }
        }
      }
    } catch (e) {}
  }
  if (meta.prompt) {
    meta.prompt = cleanPromptString(meta.prompt, meta);
  }
  return meta;
}

function cleanPromptString(promptText, meta) {
  if (!promptText) return '';
  const lines = promptText.split(/\r?\n/);
  const remainingLines = [];

  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed) continue;

    // Check if this line is just a list of metadata parameters
    const knownKeys = ['steps:', 'cfg scale:', 'seed:', 'sampler:', 'size:', 'clip skip:', 'created date:', 'civitai resources:', 'schedule type:', 'denoising strength:', 'model:', 'checkpoint:', 'vae:'];
    
    let inBracket = 0, inBrace = 0, inQuote = false;
    let parts = [];
    let currentPart = '';
    for (let i = 0; i < trimmed.length; i++) {
      const char = trimmed[i];
      if (char === '"' && trimmed[i - 1] !== '\\') inQuote = !inQuote;
      if (!inQuote) {
        if (char === '[') inBracket++;
        else if (char === ']') inBracket--;
        else if (char === '{') inBrace++;
        else if (char === '}') inBrace--;
      }
      if (char === ',' && inBracket === 0 && inBrace === 0 && !inQuote) {
        parts.push(currentPart.trim());
        currentPart = '';
      } else {
        currentPart += char;
      }
    }
    if (currentPart) parts.push(currentPart.trim());

    let paramMatches = 0;
    const extractedParams = {};

    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const key = part.slice(0, colonIdx).trim().toLowerCase();
        const val = part.slice(colonIdx + 1).trim();
        const isKnown = knownKeys.some(k => k.startsWith(key + ':') || key.startsWith(k.replace(':', '')));
        if (isKnown || ['workflow', 'priority', 'outputformat', 'ecosystem', 'aspectratio', 'hashes', 'civitai_metadata'].includes(key)) {
          extractedParams[key] = val;
          paramMatches++;
        }
      }
    }

    if (paramMatches > 0) {
      for (const [k, v] of Object.entries(extractedParams)) {
        if (meta) {
          const displayKey = k.charAt(0).toUpperCase() + k.slice(1);
          meta['_param_' + displayKey] = v;
        }
      }
    } else {
      remainingLines.push(line);
    }
  }

  return remainingLines.join('\n').trim();
}

/* ──────────────── Formatting ──────────────── */
function formatMeta(meta) {
  const parts = [];
  if (meta.prompt) {
    parts.push(meta.prompt);
  }
  if (meta.negativePrompt) {
    parts.push('Negative prompt: ' + meta.negativePrompt);
  }
  if (meta.parameters) {
    parts.push(meta.parameters);
  } else {
    const paramParts = [];
    for (const [key, val] of Object.entries(meta)) {
      if (key.startsWith('_param_')) {
        const realKey = key.slice(7);
        paramParts.push(`${realKey}: ${val}`);
      }
    }
    if (paramParts.length > 0) {
      parts.push(paramParts.join(', '));
    }
  }

  if (parts.length === 0) {
    for (const [key, val] of Object.entries(meta)) {
      if (typeof val === 'string' && val.length > 0) {
        parts.push(`${key}: ${val}`);
      }
    }
  }

  return parts.join('\n');
}

/* ──────────────── Utilities ──────────────── */
function readUint32(bytes, offset) {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
}

function readUint32LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

function readUint16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readString(bytes, offset, length) {
  let str = '';
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    str += String.fromCharCode(bytes[offset + i]);
  }
  return str;
}

function decodeUTF8(bytes) {
  try {
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return readString(bytes, 0, bytes.length);
  }
}

function decodeUTF16(bytes) {
  if (bytes.length < 2) return '';

  // Count zero bytes in even/odd positions to detect endianness
  let evenZeros = 0;
  let oddZeros = 0;
  const len = Math.min(bytes.length, 100);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) {
      if (i % 2 === 0) evenZeros++;
      else oddZeros++;
    }
  }

  let isLE = oddZeros > evenZeros;

  let text = '';
  try {
    text = new TextDecoder(isLE ? 'utf-16le' : 'utf-16be').decode(bytes);
  } catch (e) {
    return '';
  }

  // Validation: Check if the decoded text contains mostly Chinese/CJK characters or unreadable symbols.
  // Standard English text in EXIF comments shouldn't consist of CJK characters.
  // CJK range: 0x4E00 - 0x9FFF
  let cjkCount = 0;
  let asciiCount = 0;
  for (let i = 0; i < Math.min(text.length, 50); i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4E00 && code <= 0x9FFF) {
      cjkCount++;
    } else if (code >= 32 && code <= 126) {
      asciiCount++;
    }
  }

  // If we have a significant number of CJK characters and very few ASCII, we probably decoded with the wrong endianness!
  if (cjkCount > 2 && asciiCount < cjkCount) {
    try {
      const altText = new TextDecoder(isLE ? 'utf-16be' : 'utf-16le').decode(bytes);
      return altText;
    } catch (e) {}
  }

  return text;
}

async function copyToClipboard(tabId, text) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (t) => navigator.clipboard.writeText(t),
    args: [text]
  });
}

async function showNotification(tabId, message) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (msg) => {
      // Remove existing toast if any
      const existing = document.getElementById('__prompt_extractor_toast');
      if (existing) existing.remove();

      const toast = document.createElement('div');
      toast.id = '__prompt_extractor_toast';
      toast.textContent = msg;
      Object.assign(toast.style, {
        position: 'fixed', bottom: '24px', right: '24px', zIndex: '999999',
        background: '#1a1a2e', color: '#e8e8f0', padding: '12px 20px',
        borderRadius: '10px', fontSize: '14px', fontFamily: 'system-ui, sans-serif',
        border: '1px solid rgba(255,255,255,0.1)',
        boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
        transition: 'opacity 0.3s ease', opacity: '0'
      });
      document.body.appendChild(toast);
      requestAnimationFrame(() => { toast.style.opacity = '1'; });
      setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
      }, 3000);
    },
    args: [message]
  });
}

async function inflateText(compressedBytes) {
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(compressedBytes);
    writer.close();

    const response = new Response(ds.readable);
    const buf = await response.arrayBuffer();
    return new TextDecoder().decode(buf);
  } catch (e) {
    // If DecompressionStream fails on standard zlib with headers, try slicing headers (zlib header is 2 bytes, checksum is last 4 bytes)
    try {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      const rawDeflate = compressedBytes.slice(2, compressedBytes.length - 4);
      writer.write(rawDeflate);
      writer.close();

      const response = new Response(ds.readable);
      const buf = await response.arrayBuffer();
      return new TextDecoder().decode(buf);
    } catch (e2) {
      console.error('All inflation attempts failed:', e2);
      return null;
    }
  }
}

function showMetadataModal(meta) {
  // Check if a modal is already open, if so remove it
  const oldModal = document.getElementById('prompt-extractor-modal-root');
  if (oldModal) oldModal.remove();

  // Clean JSON prompt if not already cleaned
  let promptText = meta.prompt || '';
  let negPromptText = meta.negativePrompt || '';
  if (promptText.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(promptText);
      if (obj && typeof obj === 'object') {
        if (obj.prompt) promptText = obj.prompt;
        else promptText = '';
        if (obj.negativePrompt && !negPromptText) negPromptText = obj.negativePrompt;
      }
    } catch (e) {}
  }

  function cleanPromptString(txt) {
    if (!txt) return '';
    const lines = txt.split(/\r?\n/);
    const remainingLines = [];
    for (const line of lines) {
      let trimmed = line.trim();
      if (!trimmed) continue;
      const knownKeys = ['steps:', 'cfg scale:', 'seed:', 'sampler:', 'size:', 'clip skip:', 'created date:', 'civitai resources:', 'schedule type:', 'denoising strength:', 'model:', 'checkpoint:', 'vae:'];
      let inBracket = 0, inBrace = 0, inQuote = false;
      let parts = [];
      let currentPart = '';
      for (let i = 0; i < trimmed.length; i++) {
        const char = trimmed[i];
        if (char === '"' && trimmed[i - 1] !== '\\') inQuote = !inQuote;
        if (!inQuote) {
          if (char === '[') inBracket++;
          else if (char === ']') inBracket--;
          else if (char === '{') inBrace++;
          else if (char === '}') inBrace--;
        }
        if (char === ',' && inBracket === 0 && inBrace === 0 && !inQuote) {
          parts.push(currentPart.trim());
          currentPart = '';
        } else {
          currentPart += char;
        }
      }
      if (currentPart) parts.push(currentPart.trim());
      let paramMatches = 0;
      for (const part of parts) {
        const colonIdx = part.indexOf(':');
        if (colonIdx > 0) {
          const key = part.slice(0, colonIdx).trim().toLowerCase();
          const isKnown = knownKeys.some(k => k.startsWith(key + ':') || key.startsWith(k.replace(':', '')));
          if (isKnown || ['workflow', 'priority', 'outputformat', 'ecosystem', 'aspectratio', 'hashes', 'civitai_metadata'].includes(key)) {
            paramMatches++;
          }
        }
      }
      if (paramMatches === 0) {
        remainingLines.push(line);
      }
    }
    return remainingLines.join('\n').trim();
  }

  promptText = cleanPromptString(promptText);

  // Create the modal container
  const root = document.createElement('div');
  root.id = 'prompt-extractor-modal-root';
  
  // Create shadow DOM so that page styles don't conflict with our modal styles!
  const shadow = root.attachShadow({ mode: 'open' });

  // Add styles
  const style = document.createElement('style');
  style.textContent = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    
    .backdrop {
      position: fixed;
      top: 0;
      left: 0;
      width: 100vw;
      height: 100vh;
      background: rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(4px);
      z-index: 999999999;
      display: flex;
      justify-content: center;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    
    .modal {
      width: 480px;
      max-width: 90vw;
      max-height: 85vh;
      background: #0b0b0f;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 16px;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
      display: flex;
      flex-direction: column;
      color: #f3f4f6;
      animation: scaleUp 0.25s cubic-bezier(0.34, 1.56, 0.64, 1);
      overflow: hidden;
    }
    
    @keyframes scaleUp {
      from { transform: scale(0.92); opacity: 0; }
      to { transform: scale(1); opacity: 1; }
    }
    
    .header {
      padding: 14px 18px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: rgba(255, 255, 255, 0.02);
    }
    
    .title-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    
    .title-icon { font-size: 18px; }
    
    .title {
      font-size: 15px;
      font-weight: 700;
      background: linear-gradient(135deg, #3b82f6, #8b5cf6);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      letter-spacing: 0.5px;
    }
    
    .close-btn {
      background: none;
      border: none;
      color: #9ca3af;
      font-size: 20px;
      cursor: pointer;
      padding: 4px 8px;
      line-height: 1;
      border-radius: 6px;
      transition: all 0.2s;
    }
    .close-btn:hover {
      color: #f3f4f6;
      background: rgba(255, 255, 255, 0.08);
    }
    
    .content {
      padding: 16px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    
    .content::-webkit-scrollbar {
      width: 6px;
    }
    .content::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.1);
      border-radius: 3px;
    }
    
    .segment {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    
    .segment-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    
    .segment-title {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: #9ca3af;
    }
    
    .text-box {
      background: rgba(0, 0, 0, 0.25);
      border: 1px solid rgba(255, 255, 255, 0.04);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.5;
      color: #f3f4f6;
      max-height: 110px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    
    .text-box::-webkit-scrollbar {
      width: 4px;
    }
    .text-box::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.08);
      border-radius: 2px;
    }
    
    .params-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
    }
    
    .param-card {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.05);
      border-radius: 8px;
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      cursor: pointer;
      transition: all 0.2s;
    }
    
    .param-card:hover {
      background: rgba(255, 255, 255, 0.06);
      border-color: rgba(255, 255, 255, 0.1);
    }
    
    .param-label {
      font-size: 8.5px;
      text-transform: uppercase;
      color: #6b7280;
      font-weight: 600;
      letter-spacing: 0.3px;
    }
    
    .param-value {
      font-size: 11.5px;
      font-weight: 500;
      color: #f3f4f6;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    
    .resources-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    
    .resource-item {
      background: rgba(0, 0, 0, 0.2);
      border-radius: 8px;
      padding: 6px 10px;
      border-left: 3px solid #8b5cf6;
      display: flex;
      flex-direction: column;
      gap: 2px;
      cursor: pointer;
      transition: all 0.2s;
    }
    
    .resource-item:hover {
      background: rgba(255, 255, 255, 0.02);
    }
    
    .resource-item.checkpoint {
      border-left-color: #3b82f6;
    }
    
    .resource-type {
      font-size: 8.5px;
      text-transform: uppercase;
      font-weight: 700;
      color: #9ca3af;
    }
    
    .resource-name {
      font-size: 11.5px;
      font-weight: 600;
      color: #f3f4f6;
    }
    
    .copy-btn {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
      color: #9ca3af;
      border-radius: 4px;
      font-size: 10px;
      cursor: pointer;
      transition: all 0.2s;
      padding: 2px 6px;
    }
    
    .copy-btn:hover {
      background: #3b82f6;
      border-color: #3b82f6;
      color: white;
    }
    
    .copy-btn.ok {
      background: #10b981;
      border-color: #10b981;
      color: white;
    }
    
    .footer {
      padding: 14px 18px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      background: rgba(255, 255, 255, 0.01);
    }
    
    .primary-btn {
      width: 100%;
      padding: 10px;
      background: linear-gradient(135deg, #3b82f6, #8b5cf6);
      border: none;
      border-radius: 8px;
      color: white;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s;
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 6px;
    }
    
    .primary-btn:hover {
      filter: brightness(1.1);
    }
    
    .primary-btn:active {
      transform: scale(0.98);
    }
    
    .toast {
      position: fixed;
      bottom: -60px;
      left: 50%;
      transform: translateX(-50%);
      background: #0b0b0f;
      color: #10b981;
      padding: 8px 16px;
      border-radius: 50px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid rgba(16, 185, 129, 0.2);
      transition: bottom 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
      box-shadow: 0 10px 25px rgba(0, 0, 0, 0.5);
      z-index: 9999999999;
    }
    
    .toast.show {
      bottom: 24px;
    }
  `;

  // Create HTML structure inside Shadow DOM
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  
  // Close when clicking background
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) root.remove();
  });

  const modal = document.createElement('div');
  modal.className = 'modal';

  // Parse parameters from parameters text
  const params = {};
  if (meta.parameters) {
    let inBracket = 0, inBrace = 0, inQuote = false, i = 0;
    const parts = [];
    let currentPart = '';
    while (i < meta.parameters.length) {
      const char = meta.parameters[i];
      if (char === '"' && meta.parameters[i - 1] !== '\\') inQuote = !inQuote;
      if (!inQuote) {
        if (char === '[') inBracket++;
        else if (char === ']') inBracket--;
        else if (char === '{') inBrace++;
        else if (char === '}') inBrace--;
      }
      if (char === ',' && inBracket === 0 && inBrace === 0 && !inQuote) {
        parts.push(currentPart.trim());
        currentPart = '';
      } else {
        currentPart += char;
      }
      i++;
    }
    if (currentPart) parts.push(currentPart.trim());

    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const key = part.slice(0, colonIdx).trim();
        const val = part.slice(colonIdx + 1).trim();
        if (key && val) params[key] = val;
      }
    }
  }

  // Merge runtime parameters (e.g. starting with _param_)
  for (const [key, val] of Object.entries(meta)) {
    if (key.startsWith('_param_')) {
      const realKey = key.slice(7);
      if (!params[realKey]) params[realKey] = val;
    }
  }

  // Build header
  const header = document.createElement('div');
  header.className = 'header';
  header.innerHTML = `
    <div class="title-group">
      <span class="title-icon">🎨</span>
      <span class="title">Prompt Extractor</span>
    </div>
  `;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'close-btn';
  closeBtn.innerHTML = '✕';
  closeBtn.addEventListener('click', () => root.remove());
  header.appendChild(closeBtn);
  modal.appendChild(header);

  // Content area
  const content = document.createElement('div');
  content.className = 'content';

  // Helper function to create copy events
  const copyText = (txt) => {
    navigator.clipboard.writeText(txt).then(() => {
      toast.classList.add('show');
      setTimeout(() => toast.classList.remove('show'), 1500);
    });
  };

  // Add Prompt
  if (promptText) {
    const pSeg = document.createElement('div');
    pSeg.className = 'segment';
    pSeg.innerHTML = `
      <div class="segment-header">
        <span class="segment-title">Prompt</span>
        <button class="copy-btn">Copy</button>
      </div>
      <div class="text-box">${escapeHtml(promptText)}</div>
    `;
    pSeg.querySelector('.copy-btn').addEventListener('click', (e) => {
      copyText(promptText);
      const btn = e.target;
      btn.textContent = '✓';
      btn.classList.add('ok');
      setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('ok'); }, 1200);
    });
    content.appendChild(pSeg);
  }

  // Add Negative Prompt
  if (negPromptText) {
    const npSeg = document.createElement('div');
    npSeg.className = 'segment';
    npSeg.innerHTML = `
      <div class="segment-header">
        <span class="segment-title">Negative Prompt</span>
        <button class="copy-btn">Copy</button>
      </div>
      <div class="text-box">${escapeHtml(negPromptText)}</div>
    `;
    npSeg.querySelector('.copy-btn').addEventListener('click', (e) => {
      copyText(negPromptText);
      const btn = e.target;
      btn.textContent = '✓';
      btn.classList.add('ok');
      setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('ok'); }, 1200);
    });
    content.appendChild(npSeg);
  }

  // Add Generation Parameters Grid
  const gridSeg = document.createElement('div');
  gridSeg.className = 'segment';
  gridSeg.innerHTML = `<div class="segment-header"><span class="segment-title">Generation Params</span></div>`;
  const grid = document.createElement('div');
  grid.className = 'params-grid';

  const gridKeys = [
    { key: 'Steps', label: 'Steps' },
    { key: 'CFG scale', label: 'CFG Scale' },
    { key: 'Seed', label: 'Seed' },
    { key: 'Sampler', label: 'Sampler' },
    { key: 'Size', label: 'Size' },
    { key: 'Clip skip', label: 'Clip Skip' },
    { key: 'Denoising strength', label: 'Denoise' },
    { key: 'Schedule type', label: 'Scheduler' }
  ];

  let addedItems = 0;
  for (const item of gridKeys) {
    const val = params[item.key];
    if (val) {
      const card = document.createElement('div');
      card.className = 'param-card';
      card.innerHTML = `
        <div class="param-label">${escapeHtml(item.label)}</div>
        <div class="param-value" title="${escapeHtml(val)}">${escapeHtml(val)}</div>
      `;
      card.addEventListener('click', () => copyText(val));
      grid.appendChild(card);
      addedItems++;
    }
  }

  if (addedItems > 0) {
    gridSeg.appendChild(grid);
    content.appendChild(gridSeg);
  }

  // Models & Resources
  let checkpoint = '';
  const loras = [];
  let vae = '';

  const rawResources = params['Civitai resources'];
  if (rawResources) {
    try {
      const resList = JSON.parse(rawResources);
      if (Array.isArray(resList)) {
        for (const res of resList) {
          const type = (res.type || '').toLowerCase();
          const name = res.modelName || '';
          const version = res.modelVersionName || '';
          const formattedName = name + (version ? ` (${version})` : '');
          if (type === 'checkpoint') checkpoint = formattedName;
          else if (type === 'vae') vae = formattedName;
          else if (type === 'lora') {
            const w = res.weight !== undefined ? ` (weight: ${res.weight})` : '';
            loras.push(name + w);
          }
        }
      }
    } catch (e) {}
  }

  if (!checkpoint) checkpoint = params['Model'] || params['Checkpoint'] || params['Checkpoint name'] || '';
  if (!vae) vae = params['VAE'] || params['Vae'] || '';
  if (loras.length === 0 && promptText) {
    const loraRegex = /<lora:([^:]+):([^>]+)>/g;
    let match;
    while ((match = loraRegex.exec(promptText)) !== null) {
      loras.push(`${match[1]} (weight: ${match[2]})`);
    }
  }

  const resSeg = document.createElement('div');
  resSeg.className = 'segment';
  resSeg.innerHTML = `<div class="segment-header"><span class="segment-title">Models & Resources</span></div>`;
  const resBox = document.createElement('div');
  resBox.className = 'resources-box';

  let hasRes = false;
  if (checkpoint) {
    addResCard(resBox, 'Checkpoint', checkpoint, 'checkpoint', copyText);
    hasRes = true;
  }
  if (vae) {
    addResCard(resBox, 'VAE', vae, 'vae', copyText);
    hasRes = true;
  }
  for (const l of loras) {
    addResCard(resBox, 'LoRA', l, 'lora', copyText);
    hasRes = true;
  }

  if (hasRes) {
    resSeg.appendChild(resBox);
    content.appendChild(resSeg);
  }

  modal.appendChild(content);

  // Footer Actions
  const footer = document.createElement('div');
  footer.className = 'footer';
  const fullText = buildFullText(meta);
  const copyAllBtn = document.createElement('button');
  copyAllBtn.className = 'primary-btn';
  copyAllBtn.innerHTML = '<span>📋 Copy All (A1111 Format)</span>';
  copyAllBtn.addEventListener('click', () => copyText(fullText));
  footer.appendChild(copyAllBtn);
  modal.appendChild(footer);

  // Toast inside Shadow DOM
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = 'Copied to clipboard!';
  backdrop.appendChild(toast);

  backdrop.appendChild(modal);
  shadow.appendChild(style);
  shadow.appendChild(backdrop);
  document.body.appendChild(root);
}

function addResCard(container, type, name, typeClass, copyText) {
  const item = document.createElement('div');
  item.className = `resource-item ${typeClass}`;
  item.innerHTML = `
    <div class="resource-type">${escapeHtml(type)}</div>
    <div class="resource-name">${escapeHtml(name)}</div>
  `;
  item.addEventListener('click', () => copyText(name));
  container.appendChild(item);
}

function buildFullText(meta) {
  const parts = [];
  if (meta.prompt) parts.push(meta.prompt);
  if (meta.negativePrompt) parts.push('Negative prompt: ' + meta.negativePrompt);
  if (meta.parameters) parts.push(meta.parameters);
  for (const [k, v] of Object.entries(meta)) {
    if (['prompt', 'negativePrompt', 'parameters'].includes(k) || k.startsWith('_') || typeof v !== 'string') continue;
    parts.push(`${k}: ${v}`);
  }
  return parts.join('\n');
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
