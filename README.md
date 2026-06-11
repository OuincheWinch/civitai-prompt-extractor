# Civitai Prompt Extractor

Right-click any image on Civitai to extract embedded generation metadata (prompt, negative prompt, parameters) directly from the image bytes.

## Supported Domains

- `civitai.com`
- `civitai.red`
- `civitai.green`

## How It Works

AI-generated images embed generation parameters directly in their file metadata:
- **PNG**: `tEXt` / `iTXt` chunks (key = `parameters`)
- **JPEG**: EXIF UserComment, XMP description
- **WebP**: EXIF chunks

The extension fetches the image binary, reads the first bytes, and extracts the prompt info. No API, no DOM scraping, no external servers.

## Installation

1. Open Chrome → `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked** → select this folder

## Usage

1. Browse any Civitai page with images
2. Right-click an image
3. Select **"🎨 Extract Prompt from Image"**
4. Prompt data is copied to your clipboard
5. Click the extension icon to view the last extracted data

## Privacy

All processing is local. No data leaves your browser.
