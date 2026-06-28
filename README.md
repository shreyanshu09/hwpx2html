# hwpx2html — HWPX to HTML Conversion Engine

> Read **HWPX** (Hangul Word Processor XML) documents and convert them to clean, Pandoc-friendly **HTML**, plain text, or structured metadata — pure JavaScript, no native binaries, no Java.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![ESM](https://img.shields.io/badge/module-ESM-blue)](https://nodejs.org/api/esm.html)

---

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [Installation](#installation)
- [CLI Usage](#cli-usage)
- [Programmatic Usage](#programmatic-usage)
- [Supported Content](#supported-content)
- [How It Works](#how-it-works)
- [Dependencies](#dependencies)
- [Limitations](#limitations)
- [License](#license)

---

## Overview

**HWPX** is the open [OWPML](https://en.wikipedia.org/wiki/Hancom_Office) (Open Word-Processor Markup Language) format used by **Hancom Office**, the standard office suite in South Korea. An `.hwpx` file is a **ZIP container of XML parts** — structurally similar to OOXML (`.docx`) or EPUB.

**hwpx2html** reads those archives entirely in JavaScript and emits:

- **HTML** — styled, semantic, Pandoc-friendly markup with embedded images, tables, footnotes/endnotes, lists, drawing shapes, and text boxes.
- **Plain text** — flattened paragraph text.
- **Document metadata** — title, creator, OWPML version, and a manifest/spine summary.

The HTML output is tuned for **fidelity and round-tripping**: whitespace is preserved, tables are rendered in document order, table cell/row sizes and background colors are kept, and semantic tags (`<strong>`, `<sup>`, `<thead>`, `role="doc-noteref"`, …) are chosen so tools like [Pandoc](https://pandoc.org) re-import the result correctly.

It also ships two secondary capabilities: a minimal **HWPX writer** (plain text → `.hwpx`) and a **stub legacy `.hwp` reader** (see [Limitations](#limitations)).

---

## Features

- 📄 **HWPX → HTML** with embedded base64 images, styled tables, lists, footnotes, and absolutely-positioned drawing shapes.
- 📝 **HWPX → plain text** for indexing, search, or downstream processing.
- 🔍 **Metadata inspection** — title, creator, version, manifest, and spine.
- 🧩 **Template rendering** — substitute `{{key}}` / `{{a.b.c}}` placeholders from a JSON data file.
- 📦 **Batch conversion** — convert an entire folder of `.hwpx` files in one command.
- ✍️ **HWPX writer** — build a minimal valid `.hwpx` from plain text.
- 🚫 **No native dependencies** — pure JavaScript (JSZip + fast-xml-parser), portable across Node.js and the browser.
- 🔐 **Encryption-aware** — encrypted documents are detected and rejected with a typed error rather than producing garbage.

---

## Installation

Requires **Node.js ≥ 18**. The package is published as an ES Module.

### From source

```bash
git clone <repo-url>
cd hwpx2html
npm install
npm run build      # compiles TypeScript into dist/
```

### As a global CLI

Install once and use the `hwpx` command anywhere:

```bash
npm install -g .
hwpx html document.hwpx > output.html
```

### As a library

```bash
npm install hwpx2html
```

---

## CLI Usage

The CLI is exposed as both `hwpx` and `hwpxjs`. Run it via `node dist/cli.js`, the global command, or an npm script.

### Convert to HTML

```bash
node dist/cli.js html document.hwpx > output.html
```

### Extract plain text

```bash
node dist/cli.js txt document.hwpx
```

### Inspect document metadata

```bash
node dist/cli.js inspect document.hwpx
```

### Batch convert a folder to HTML

```bash
node dist/cli.js batch inFolder/ outFolder/
```

### Template rendering

Replace `{{key}}` placeholders with values from a JSON file:

```bash
node dist/cli.js html:tpl document.hwpx data.json > output.html
node dist/cli.js batch:tpl inFolder/ dataFolder/ outFolder/
```

For `batch:tpl`, each `<name>.hwpx` looks for a matching `<name>.json` in the data folder, falling back to `default.json`.

### Write plain text into a new HWPX file

```bash
node dist/cli.js write:txt input.txt output.hwpx
```

### Legacy HWP commands (experimental — see [Limitations](#limitations))

```bash
node dist/cli.js hwp:txt document.hwp          # extract text from legacy HWP
node dist/cli.js convert:hwp in.hwp out.hwpx   # convert legacy HWP → HWPX
```

### Full command reference

| Command | Action |
|---|---|
| `inspect <file.hwpx>` | Print metadata + package summary as JSON |
| `txt <file.hwpx>` | Extract plain text |
| `html <file.hwpx>` | Convert to HTML (images embedded) |
| `html:tpl <file.hwpx> <data.json>` | Template-substituted HTML |
| `batch <inFolder> <outFolder>` | Convert every `.hwpx` in a folder to `.html` |
| `batch:tpl <inFolder> <dataFolder> <outFolder>` | Batch convert with per-file template data |
| `write:txt <textfile> <out.hwpx>` | Build an HWPX from plain text |
| `hwp:txt <file.hwp>` | Extract text from legacy HWP *(stub)* |
| `convert:hwp <in.hwp> <out.hwpx>` | Convert legacy HWP → HWPX *(stub)* |

### Shorter commands via npm script

Add to `package.json`:

```json
"scripts": {
  "hwpx": "node dist/cli.js"
}
```

Then:

```bash
npm run hwpx -- html document.hwpx > output.html
```

---

## Programmatic Usage

```js
import { readFile } from "node:fs/promises";
import { HwpxReader } from "hwpx2html";

const reader = new HwpxReader();

const buf = await readFile("document.hwpx");
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
await reader.loadFromArrayBuffer(ab);

// → HTML with inlined images and a header row from the first table row
const html = await reader.extractHtml({
  embedImages: true,         // inline images as data: URIs
  tableHeaderFirstRow: true, // first table row → <thead>
  paragraphTag: "p",         // paragraph wrapper tag
  // renderImages / renderTables / renderStyles — feature toggles (default true)
});

// → plain text (paragraphs joined with "\n" by default)
const text = await reader.extractText({ joinParagraphs: "\n" });

// → { metadata, summary }
const info = await reader.getDocumentInfo();

// → list of embedded image paths (BinData/*)
const images = await reader.listImages();
```

### Writing an HWPX file

```js
import { writeFile } from "node:fs/promises";
import { HwpxWriter } from "hwpx2html";

const writer = new HwpxWriter();
const bytes = await writer.createFromPlainText("Line one\nLine two", {
  title: "My Document",
  creator: "hwpx2html",
});
await writeFile("output.hwpx", bytes);
```

### Public API surface

| Export | Key methods |
|---|---|
| `HwpxReader` | `loadFromArrayBuffer`, `extractHtml`, `extractText`, `getDocumentInfo`, `listImages`, `applyTemplateToText` |
| `HwpxWriter` | `createFromPlainText` |
| `HwpConverter` | `convertHwpToHwpx`, `convertHwpToText`, `isAvailable`, `getInfo` *(stub)* |
| Errors | `HwpxNotLoadedError`, `HwpxEncryptedDocumentError`, `InvalidHwpxFormatError` |

---

## Supported Content

| Feature | Status | Notes |
|---|---|---|
| Paragraphs & alignment | ✅ | Indents, spacing, borders, and fills mapped to inline CSS |
| Bold / italic / underline / strikethrough | ✅ | `<strong>` / `<em>` / `<u>` / `<s>` |
| Superscript / subscript | ✅ | `<sup>` / `<sub>` (subscript is heuristic) |
| Font size / color / highlight | ✅ | Inline `<span style>` and `<mark>` |
| Outline text | ✅ | CSS `-webkit-text-stroke` |
| Hyperlinks | ✅ | Reconstructed from `fieldBegin`/`fieldEnd` run pairs |
| Bullet lists | ✅ | Real Unicode glyphs (Wingdings PUA codepoints remapped) |
| Numbered lists | ✅ | Digit, Hangul, Latin, Roman, and circled variants |
| Tables | ✅ | Document-order embedding, `colspan`/`rowspan`, cell/row sizes, per-cell borders, background colors, `<thead>` split |
| Images | ✅ | PNG/JPEG/GIF/BMP/WebP/SVG/TIFF inlined as base64; others become placeholders |
| Drawing shapes & text boxes | ✅ | `rect`, `ellipse`, `roundRect`, `polygon`, `arc`, `connector`, `line`, `curve` with absolute positioning |
| Footnotes / endnotes | ✅ | Pandoc-style `<section class="footnotes">` with `role="doc-noteref"` |
| Tables of contents | ✅ | Tab leaders (`·`, `-`, `_`, `=`) reconstructed |
| Document metadata | ✅ | Title, creator, OWPML version, manifest, spine |
| Equations / charts / OLE / video | ⚠️ | Rendered as labeled placeholders |
| Encrypted documents | ❌ | Detected and rejected with a typed error |

---

## How It Works

hwpx2html is a single-pass **parse → resolve styles → walk tree → emit** pipeline, orchestrated by `HwpxReader`:

```
document.hwpx (ZIP of XML parts)
        │
        ▼
  JSZip — unzip in memory
        │
        ▼
  fast-xml-parser
   ├─ Contents/header.xml    → style maps (char, paragraph, numbering, bullet, font, borderFill)
   ├─ Contents/content.hpf   → metadata + manifest + spine (reading order)
   └─ Contents/sectionN.xml  → document body tree
        │
        ▼
  Walk sections → paragraphs → runs
   ├─ resolve bullet/numbering labels
   ├─ apply character & paragraph styles as CSS
   ├─ render tables, images, shapes, fields
   └─ assemble footnotes/endnotes
        │
        ▼
   HTML  /  plain text  /  metadata
```

Section order is resolved with a three-tier fallback: the spine in `content.hpf` first, then numeric filename order, then a content sniff for any XML part containing a section node. If the body yields nothing, the reader falls back to `Preview/PrvText.txt`.

---

## Dependencies

| Package | Purpose |
|---|---|
| [`jszip`](https://stuk.github.io/jszip/) | Read the HWPX ZIP container |
| [`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser) | Parse the OWPML XML parts |

No native modules and no external runtime (no Java, no LibreOffice).

---

## License

[MIT](LICENSE) © Contributors

Contributions are welcome — please open an issue or pull request.
