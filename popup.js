document.addEventListener('DOMContentLoaded', async () => {
  const data = await chrome.runtime.sendMessage({ type: 'GET_LAST_META' });
  if (!data || !data.lastMeta || Object.keys(data.lastMeta).length === 0) {
    // Keep empty state visible
    return;
  }

  const meta = data.lastMeta;

  // Toggle sections visibility
  document.getElementById('empty').style.display = 'none';
  document.getElementById('content').style.display = 'flex';
  document.getElementById('footer').style.display = 'block';

  // Render Prompt
  let prompt = meta.prompt || '';
  let negPrompt = meta.negativePrompt || '';

  if (prompt.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(prompt);
      if (obj && typeof obj === 'object') {
        if (obj.prompt) prompt = obj.prompt;
        else prompt = '';
        if (obj.negativePrompt && !negPrompt) negPrompt = obj.negativePrompt;
      }
    } catch (e) {}
  }

  prompt = cleanPromptString(prompt);

  document.getElementById('promptText').textContent = prompt;
  setupCopyButton('copyPrompt', prompt);

  // Render Negative Prompt
  if (negPrompt) {
    document.getElementById('negSegment').style.display = 'flex';
    document.getElementById('negText').textContent = negPrompt;
    setupCopyButton('copyNeg', negPrompt);
  }

  // Parse structured parameters
  const params = parseParameters(meta.parameters);

  // Add keys parsed by background.js (like `_param_...`) if not already present
  for (const [key, val] of Object.entries(meta)) {
    if (key.startsWith('_param_')) {
      const realKey = key.slice(7);
      if (!params[realKey]) {
        params[realKey] = val;
      }
    }
  }

  // Generate Params Grid
  const grid = document.getElementById('paramsGrid');
  grid.innerHTML = '';

  // Order of key params to show in grid
  const gridKeysOrder = [
    { key: 'Steps', label: 'Steps' },
    { key: 'CFG scale', label: 'CFG Scale' },
    { key: 'Seed', label: 'Seed' },
    { key: 'Sampler', label: 'Sampler' },
    { key: 'Size', label: 'Size' },
    { key: 'Clip skip', label: 'Clip Skip' },
    { key: 'Denoising strength', label: 'Denoise' },
    { key: 'Schedule type', label: 'Scheduler' }
  ];

  let addedGridItems = 0;
  for (const item of gridKeysOrder) {
    const val = params[item.key];
    if (val) {
      addGridItem(grid, item.label, val);
      addedGridItems++;
    }
  }

  // Show other random metadata fields in grid (like Schedule, VAE, etc. if not standard)
  const excludeKeys = [
    'Steps', 'CFG scale', 'Seed', 'Sampler', 'Size', 'Clip skip', 'Denoising strength', 
    'Schedule type', 'Model', 'Checkpoint', 'Checkpoint name', 'Civitai resources', 
    'Lora hashes', 'VAE', 'Vae', 'Civitai Metadata', 'Civitai metadata', 'civitai_metadata', 'Hashes', 'hashes'
  ];
  for (const [key, val] of Object.entries(params)) {
    if (excludeKeys.includes(key) || typeof val !== 'string' || val.length === 0) continue;
    if (addedGridItems < 8) {
      addGridItem(grid, key, val);
      addedGridItems++;
    }
  }

  // Render Models & Resources
  let checkpoint = '';
  const loras = [];
  let vae = '';

  // 1. Try parsing JSON from Civitai resources if present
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

          if (type === 'checkpoint') {
            checkpoint = formattedName;
          } else if (type === 'vae') {
            vae = formattedName;
          } else if (type === 'lora') {
            const weightStr = res.weight !== undefined ? ` (weight: ${res.weight})` : '';
            loras.push(name + weightStr);
          }
        }
      }
    } catch (e) {
      console.error('Failed to parse Civitai resources JSON:', e);
    }
  }

  // 2. Fallbacks from standard parameter values
  if (!checkpoint) {
    checkpoint = params['Model'] || params['Checkpoint'] || params['Checkpoint name'] || '';
  }
  if (!vae) {
    vae = params['VAE'] || params['Vae'] || '';
  }
  // Try finding loras in prompt via `<lora:name:weight>`
  if (loras.length === 0 && prompt) {
    const loraRegex = /<lora:([^:]+):([^>]+)>/g;
    let match;
    while ((match = loraRegex.exec(prompt)) !== null) {
      loras.push(`${match[1]} (weight: ${match[2]})`);
    }
  }

  // Render the Models segment if we have any data
  const resourcesList = document.getElementById('resourcesList');
  resourcesList.innerHTML = '';
  let hasResources = false;

  if (checkpoint) {
    addResourceItem(resourcesList, 'Checkpoint', checkpoint, 'checkpoint');
    hasResources = true;
  }
  if (vae) {
    addResourceItem(resourcesList, 'VAE', vae, 'vae');
    hasResources = true;
  }
  for (const lora of loras) {
    addResourceItem(resourcesList, 'LoRA', lora, 'lora');
    hasResources = true;
  }

  if (hasResources) {
    document.getElementById('resourcesSegment').style.display = 'block';
  }

  // Copy All button click handler
  document.getElementById('copyAll').addEventListener('click', () => {
    const text = buildFullText(meta);
    copy(text);
  });
});

// JSON-aware parameter parsing to support Civitai resources Array JSON cleanly
function parseParameters(paramsText) {
  const params = {};
  if (!paramsText) return params;

  let inBracket = 0;
  let inBrace = 0;
  let inQuote = false;
  let i = 0;

  const parts = [];
  let currentPart = '';

  while (i < paramsText.length) {
    const char = paramsText[i];
    if (char === '"' && paramsText[i - 1] !== '\\') {
      inQuote = !inQuote;
    }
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
  if (currentPart) {
    parts.push(currentPart.trim());
  }

  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.slice(0, colonIdx).trim();
      const val = part.slice(colonIdx + 1).trim();
      if (key && val) {
        params[key] = val;
      }
    }
  }

  return params;
}

function setupCopyButton(btnId, text) {
  const btn = document.getElementById(btnId);
  btn.addEventListener('click', () => {
    copy(text);
    btn.textContent = '✓';
    btn.classList.add('ok');
    setTimeout(() => {
      btn.textContent = 'Copy';
      btn.classList.remove('ok');
    }, 1200);
  });
}

function addGridItem(container, label, value) {
  const card = document.createElement('div');
  card.className = 'param-card';
  card.innerHTML = `
    <div class="param-label">${esc(label)}</div>
    <div class="param-value" title="${esc(value)}">${esc(value)}</div>
  `;
  card.addEventListener('click', () => {
    copy(value);
  });
  container.appendChild(card);
}

function addResourceItem(container, type, name, typeClass) {
  const item = document.createElement('div');
  item.className = `resource-item ${typeClass}`;
  item.innerHTML = `
    <div class="resource-type">${esc(type)}</div>
    <div class="resource-name">${esc(name)}</div>
  `;
  item.addEventListener('click', () => {
    copy(name);
  });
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

function copy(text) {
  navigator.clipboard.writeText(text).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  });

  const toast = document.getElementById('toast');
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 1500);
}

function esc(s) {
  if (s === undefined || s === null) return '';
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function cleanPromptString(promptText) {
  if (!promptText) return '';
  const lines = promptText.split(/\r?\n/);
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
