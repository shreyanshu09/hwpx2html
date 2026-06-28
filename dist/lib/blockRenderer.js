/**
 * blockRenderer.js
 * Block-level HWPX node rendering.
 *
 * Block tags handled:
 *   hp:p          paragraph (bullet, numbering, indent, border, spacing)
 *   hp:tbl        table (with thead/tbody split for Pandoc)
 *   hp:tr         row (hidden row detection)
 *   hp:tc         cell (subList wrapper OR direct p fallback for older HWPX)
 *   hp:subList    cell content container
 *   hp:textbox    text box (mini-section)
 *   hp:frame      frame wrapper (may hold textbox or picture)
 *   hp:pic        block-level picture → <figure>
 *   hp:caption    caption below table/picture → <figcaption>
 *   hp:multiCol   multi-column section → render children sequentially
 *   hp:shapeObject / hp:chart / hp:ole / hp:equation  → typed placeholders
 *
 * Paragraph-level field processing:
 *   Scans all runs in a paragraph for fieldBegin(HYPERLINK)/fieldEnd pairs
 *   and wraps the contained runs in <a href="...">.
 *
 * Pandoc-friendly choices:
 *   Tables: <thead>/<tbody> split when tableHeaderFirstRow=true
 *   Captions: <figure><figcaption> wrapping
 *   Paragraph border: CSS border shorthand
 *   Hidden rows: skipped entirely
 */

import { renderRunToHtml, extractRunText } from "./inlineExtractor.js";

// ─── Public: render any node ──────────────────────────────────────────────────

export function renderNodeToHtml(node, flags, options, ctx) {
    if (!node) return "";

    // subList: mandatory cell-content wrapper — check BEFORE hp:p
    const subList = node?.["hp:subList"] ?? node?.subList;
    if (subList) {
        return toArray(subList)
            .map(sl => renderNodeToHtml(sl, flags, options, ctx))
            .join("");
    }

    // hp:p
    const ps = node?.["hp:p"] ?? node?.p;
    if (ps) {
        const counters = flags?.numberingCounters ?? {};
        return toArray(ps)
            .map((p, idx) => renderParagraph(p, flags, options, ctx, counters, idx === 0))
            .join("");
    }

    // hp:run
    const runs = node?.["hp:run"] ?? node?.run;
    if (runs) {
        const helpers = makeRunHelpers(ctx, flags, options);
        const runArr  = toArray(runs);
        // Process field pairs (hyperlinks) at this level
        return renderRunsWithFields(runArr, flags, options, helpers);
    }

    // hp:textbox — mini-section
    const textbox = node?.["hp:textbox"] ?? node?.textbox;
    if (textbox) {
        return toArray(textbox)
            .map(tb => renderNodeToHtml(tb, flags, options, ctx))
            .join("");
    }

    // hp:frame — may contain textbox or picture
    const frame = node?.["hp:frame"] ?? node?.frame;
    if (frame) {
        return toArray(frame)
            .map(f => renderNodeToHtml(f, flags, options, ctx))
            .join("");
    }

    // hp:pic at block level — wrap in <figure> if caption follows
    if (flags.enableImages) {
        const pic = node?.["hp:pic"] ?? node?.pic;
        if (pic) return renderBlockPic(toArray(pic), flags, options, ctx);
    }

    // hp:caption → <figcaption>
    const caption = node?.["hp:caption"] ?? node?.caption;
    if (caption) {
        const inner = renderNodeToHtml(Array.isArray(caption) ? caption[0] : caption, flags, options, ctx);
        return `<figcaption>${inner}</figcaption>`;
    }

    // hp:multiCol — render children sequentially (no column CSS for Pandoc compat)
    const multiCol = node?.["hp:multiCol"] ?? node?.multiCol;
    if (multiCol) {
        return toArray(multiCol)
            .map(mc => renderNodeToHtml(mc, flags, options, ctx))
            .join("");
    }

    // hp:drawText — text box embedded in a drawing shape (rect, ellipse, roundRect, etc.)
    // Structure: drawText > subList > p > run  (same as textbox)
    const drawText = node?.["hp:drawText"] ?? node?.drawText;
    if (drawText) {
        return toArray(drawText)
            .map(dt => renderNodeToHtml(dt, flags, options, ctx))
            .join("");
    }

    // hp:container — group of drawing objects; render text from shapes inside
    const container = node?.["hp:container"] ?? node?.container;
    if (container) {
        return toArray(container)
            .map(c => renderContainerToHtml(c, flags, options, ctx))
            .join("");
    }

    // hp:equation — math placeholder
    const eq = node?.["hp:equation"] ?? node?.equation;
    if (eq) return `<span class="hwpx-equation" data-type="equation">[equation]</span>`;

    // hp:shapeObject — may wrap a container or individual shapes with drawText
    const shapeObj = node?.["hp:shapeObject"] ?? node?.shapeObject;
    if (shapeObj) {
        const parts = [];
        for (const s of toArray(shapeObj)) {
            const c = s?.container ?? s?.["hp:container"];
            if (c) { parts.push(renderContainerToHtml(c, flags, options, ctx)); continue; }
            const dt = s?.drawText ?? s?.["hp:drawText"];
            if (dt) { parts.push(toArray(dt).map(d => renderNodeToHtml(d, flags, options, ctx)).join("")); continue; }
            for (const key of DRAWING_SHAPE_KEYS) {
                const shapes = s?.[key] ?? s?.["hp:" + key];
                if (!shapes) continue;
                for (const sh of toArray(shapes)) {
                    const dt2 = sh?.drawText ?? sh?.["hp:drawText"];
                    if (dt2) parts.push(toArray(dt2).map(d => renderNodeToHtml(d, flags, options, ctx)).join(""));
                }
            }
        }
        const inner = parts.filter(Boolean).join("");
        return inner || `<span class="hwpx-shape" data-type="shape">[shape]</span>`;
    }

    // hp:drawObject — drawing object wrapper (image, container, or shape reference)
    const drawObj = node?.["hp:drawObject"] ?? node?.drawObject;
    if (drawObj) {
        const parts = [];
        for (const d of toArray(drawObj)) {
            if (flags.enableImages) {
                const imgData = ctx.getBinaryData(d);
                if (imgData) {
                    parts.push(imgData.renderable
                        ? `<img src="data:${imgData.mimeType};base64,${imgData.base64}" alt="" style="max-width:100%;"/>`
                        : `<span class="hwpx-image-placeholder" data-mime="${imgData.mimeType}">[image: ${imgData.mimeType}]</span>`);
                    continue;
                }
            }
            const c = d?.container ?? d?.["hp:container"];
            if (c) { parts.push(renderContainerToHtml(c, flags, options, ctx)); continue; }
            const dt = d?.drawText ?? d?.["hp:drawText"];
            if (dt) parts.push(toArray(dt).map(t => renderNodeToHtml(t, flags, options, ctx)).join(""));
        }
        return parts.filter(Boolean).join("");
    }

    // hp:chart — chart placeholder
    const chart = node?.["hp:chart"] ?? node?.chart;
    if (chart) return `<span class="hwpx-chart" data-type="chart">[chart]</span>`;

    // hp:video — video embed placeholder
    const video = node?.["hp:video"] ?? node?.video;
    if (video) return `<span class="hwpx-video" data-type="video">[video]</span>`;

    // hp:ole — OLE object placeholder
    const ole = node?.["hp:ole"] ?? node?.ole;
    if (ole) return `<span class="hwpx-ole" data-type="ole">[embedded object]</span>`;

    // Direct text fallback
    if (typeof node === "string")              return ctx.escapeHtml(node);
    if (typeof node?.["#text"] === "string")   return ctx.escapeHtml(node["#text"]);

    return "";
}

// ─── Public: render table ─────────────────────────────────────────────────────

export function renderTableToHtml(tbl, flags, options, ctx) {
    const tableClass = options?.tableClassName ?? "hwpx-table";
    const trs        = tbl?.tr ?? tbl?.["hp:tr"];
    if (!trs) return `<table class="${tableClass}"></table>`;

    // Preserve the table's total width for round-trip fidelity
    const tblSz     = tbl?.sz ?? tbl?.["hp:sz"];
    const tblSzW    = parseInt(tblSz?.["@width"] ?? "0", 10);
    const tblWidthStyle = tblSzW > 0 ? `;width:${(tblSzW / 100).toFixed(2)}pt` : "";

    const rows = toArray(trs);

    // Collect row HTML, skipping hidden rows
    const headerRows = [];
    const bodyRows   = [];

    rows.forEach((tr, idx) => {
        // Skip rows flagged as hidden
        if (tr?.["@hidden"] === "1" || tr?.["@hidden"] === true) return;

        const tcs = tr?.tc ?? tr?.["hp:tc"];
        if (!tcs) {
            (idx === 0 && options?.tableHeaderFirstRow ? headerRows : bodyRows).push("<tr></tr>");
            return;
        }

        // Collect per-cell data (needed for both cell HTML and row height)
        const cellData = toArray(tcs).map(tc => {
            // Cell content: standard path is hp:tc > hp:subList > hp:p
            // Fallback: some older HWPX files place hp:p directly inside hp:tc
            let inner;
            const subList = tc?.subList ?? tc?.["hp:subList"];
            if (subList) {
                inner = renderNodeToHtml(tc, flags, options, ctx);
            } else {
                // Direct hp:p inside hp:tc (older format fallback)
                const directPs = tc?.p ?? tc?.["hp:p"];
                if (directPs) {
                    const counters = flags?.numberingCounters ?? {};
                    inner = toArray(directPs)
                        .map(p => renderParagraph(p, flags, options, ctx, counters))
                        .join("");
                } else {
                    inner = "";
                }
            }

            // Span: lives in hp:cellSpan child element, NOT as direct tc attributes
            const cellSpan = tc?.cellSpan ?? tc?.["hp:cellSpan"];
            const colSpan  = cellSpan?.["@colSpan"] ?? cellSpan?.["@colspan"]
                          ?? tc?.["@colSpan"]        ?? tc?.["@colspan"]  ?? tc?.["@gridSpan"];
            const rowSpan  = cellSpan?.["@rowSpan"] ?? cellSpan?.["@rowspan"]
                          ?? tc?.["@rowSpan"]        ?? tc?.["@rowspan"];

            // Cell dimensions from hp:cellSz (HWPX units, 1/7200 inch; convert to pt ÷100)
            const cellSz     = tc?.cellSz ?? tc?.["hp:cellSz"];
            const cellSzW    = parseInt(cellSz?.["@width"]  ?? cellSz?.["@Width"]  ?? "0", 10);
            const cellSzH    = parseInt(cellSz?.["@height"] ?? cellSz?.["@Height"] ?? "0", 10);

            const sl         = Array.isArray(subList) ? subList[0] : subList;
            const alignStyle = getAlignStyle(sl) || getAlignStyle(tc);

            const attrs = [];
            if (colSpan && String(colSpan) !== "1") attrs.push(` colspan="${colSpan}"`);
            if (rowSpan && String(rowSpan) !== "1") attrs.push(` rowspan="${rowSpan}"`);

            // Per-cell borders from borderFill definition (respects NONE = invisible)
            const borderCss  = cellBorderStyle(tc, ctx?.borderFills);
            // Preserve original cell width so round-trip converters can restore it
            const widthCss   = cellSzW > 0 ? `width:${(cellSzW / 100).toFixed(2)}pt` : "";
            const cellStyles = [borderCss, widthCss, alignStyle].filter(Boolean).join(";");
            if (cellStyles) attrs.push(` style="${cellStyles}"`);

            const isHeader = options?.tableHeaderFirstRow && idx === 0;
            const tag      = isHeader ? "th" : "td";
            return { html: `<${tag}${attrs.join("")}>${inner}</${tag}>`, rowSpan, cellSzH };
        });

        const cellHtml = cellData.map(d => d.html).join("");

        // Preserve row height: use the cellSz height from non-row-spanning cells (rowspan=1)
        const rowHeightHwpx = cellData
            .filter(d => !d.rowSpan || String(d.rowSpan) === "1")
            .map(d => d.cellSzH)
            .find(h => h > 0) ?? 0;
        const rowStyle = rowHeightHwpx > 0
            ? ` style="height:${(rowHeightHwpx / 100).toFixed(2)}pt"`
            : "";

        const rowEl = `<tr${rowStyle}>${cellHtml}</tr>`;
        if (options?.tableHeaderFirstRow && idx === 0) headerRows.push(rowEl);
        else bodyRows.push(rowEl);
    });

    // Build with thead/tbody for Pandoc — Pandoc converts <thead> to header row
    let tableBody = "";
    if (headerRows.length) {
        tableBody += `<thead>${headerRows.join("")}</thead>`;
    }
    if (bodyRows.length) {
        tableBody += `<tbody>${bodyRows.join("")}</tbody>`;
    }

    return `<table class="${tableClass}" style="border-collapse:collapse;border-spacing:0${tblWidthStyle}">${tableBody}</table>`;
}

// ─── Public: render drawing container ────────────────────────────────────────

/**
 * Drawing shape types in HWPX that can carry a hp:drawText child.
 * A hp:container groups these; each shape with drawText is a text box.
 */
const DRAWING_SHAPE_KEYS = ["rect", "ellipse", "roundRect", "polygon", "arc", "connector", "line", "curve"];

/**
 * Compute a shape/container's visual top-left position in page-anchor coordinates
 * by applying its hp:renderingInfo matrices in reverse order to the local origin.
 *
 * HWPX stores rendering matrices in application order (first = outermost).
 * To find where the local origin (0, 0) maps to in the final coordinate space,
 * apply them in reverse: last matrix first, working toward the first, then
 * apply the transMatrix translation.  rotMatrices are always identity so we skip them.
 *
 * @param {object} node  Parsed XML node (container or shape) with a renderingInfo child.
 * @returns {{x: number, y: number}|null}  Position in HWP units, or null if no RI.
 */
function computePositionFromRI(node) {
    const ri = node?.renderingInfo;
    if (!ri) return null;
    const tm = ri.transMatrix;
    if (!tm) return null;
    const scaRaw = ri.scaMatrix;
    const scaMatrices = scaRaw
        ? (Array.isArray(scaRaw) ? scaRaw : [scaRaw])
        : [];
    const tmX = parseFloat(tm["@e3"] ?? "0");
    const tmY = parseFloat(tm["@e6"] ?? "0");
    let x = 0, y = 0;
    for (let i = scaMatrices.length - 1; i >= 0; i--) {
        const m = scaMatrices[i];
        x = parseFloat(m["@e1"] ?? "1") * x + parseFloat(m["@e3"] ?? "0");
        y = parseFloat(m["@e5"] ?? "1") * y + parseFloat(m["@e6"] ?? "0");
    }
    x += tmX;
    y += tmY;
    return { x, y };
}

/**
 * Render a hp:container (grouped drawing objects) to HTML.
 *
 * Layout strategy — absolute positioning to match the original document geometry:
 *   • The container becomes a position:relative block whose size matches hp:orgSz.
 *   • hp:pic background image fills the container absolutely.
 *   • Each shape (rect/ellipse/…) with hp:drawText is absolutely positioned.
 *     Positions are derived from hp:renderingInfo by applying the scaMatrices in
 *     reverse order to the local origin and then adding the transMatrix translation.
 *     This recovers the shape's visual page-coordinate position; subtracting the
 *     container's own page-coordinate origin gives the shape's position within the
 *     container div.  Falls back to abs(signedOffset.y) if renderingInfo is absent.
 */
export function renderContainerToHtml(container, flags, options, ctx) {
    if (!container) return "";
    const parts = [];
    for (const c of toArray(container)) {
        const containerW = parseInt(c?.orgSz?.["@width"]  ?? "0", 10) || 1;
        const containerH = parseInt(c?.orgSz?.["@height"] ?? "0", 10) || 1;
        const containerParts = [];

        // Compute container's visual origin so child shapes can be positioned relative to it.
        const containerOriginPos = computePositionFromRI(c) ?? { x: 0, y: 0 };

        // ── 1. Background image — absolutely fills the container ───────────────
        if (flags.enableImages) {
            const pics = c?.pic ?? c?.["hp:pic"];
            if (pics) {
                for (const pic of toArray(pics)) {
                    const imgData = ctx.getBinaryData(pic);
                    if (imgData && imgData.renderable) {
                        containerParts.push(
                            `<img src="data:${imgData.mimeType};base64,${imgData.base64}"` +
                            ` alt="" class="hwpx-container-bg"` +
                            ` style="position:absolute;top:0;left:0;width:100%;height:100%;object-fit:fill;"/>`
                        );
                    }
                }
            }
        }

        // ── 2. Text shapes — absolutely positioned within the container ────────
        for (const key of DRAWING_SHAPE_KEYS) {
            const shapes = c?.[key] ?? c?.["hp:" + key];
            if (!shapes) continue;
            for (const shape of toArray(shapes)) {
                const dt = shape?.drawText ?? shape?.["hp:drawText"];
                if (!dt) continue;
                const textHtml = toArray(dt)
                    .map(d => renderNodeToHtml(d, flags, options, ctx))
                    .join("");
                if (!textHtml) continue;
                const styleAttr = buildShapeStyle(shape, containerW, containerH, containerOriginPos);
                containerParts.push(`<div class="hwpx-shape"${styleAttr}>${textHtml}</div>`);
            }
        }

        // ── 3. Nested containers ───────────────────────────────────────────────
        const nested = c?.container ?? c?.["hp:container"];
        if (nested) containerParts.push(renderContainerToHtml(nested, flags, options, ctx));

        if (containerParts.length) {
            // 1 HWP unit = 1/100 CSS pt.
            // Use explicit height (not min-height) so absolutely-positioned shapes
            // that use top/left in pt values have a correctly-sized reference block.
            // overflow:visible lets shapes whose content grows taller than orgSz
            // extend beyond the container boundary without being clipped.
            const wPt = +(containerW / 100).toFixed(1);
            const hPt = +(containerH / 100).toFixed(1);
            parts.push(
                `<div class="hwpx-container"` +
                ` style="position:relative;width:100%;max-width:${wPt}pt;` +
                `height:${hPt}pt;overflow:visible;display:block;">` +
                containerParts.join("") +
                `</div>`
            );
        }
    }
    return parts.filter(Boolean).join("");
}

/**
 * Build the inline style for a drawing shape inside a container.
 *
 * Position is computed from hp:renderingInfo by applying the scaMatrices in
 * reverse order to the shape's local origin, then adding the transMatrix
 * translation and subtracting the container's visual origin (containerOriginPos).
 * This gives the shape's position relative to the container's top-left corner.
 *
 * Falls back to abs(signedOffset.y) for shapes without renderingInfo.
 *
 * @param {object} shape             Parsed hp:rect / hp:ellipse / etc.
 * @param {number} containerW        Container width  in HWP units.
 * @param {number} containerH        Container height in HWP units.
 * @param {{x:number,y:number}} containerOriginPos  Container's page-coordinate origin in HWP units.
 */
function buildShapeStyle(shape, containerW, containerH, containerOriginPos = { x: 0, y: 0 }) {
    const styles = ["position:absolute;box-sizing:border-box"];

    // ── Position and size in pt (HWP units ÷ 100) ────────────────────────────
    const shapeW = parseInt(shape?.orgSz?.["@width"] ?? "0", 10);

    // Use renderingInfo matrices to get the accurate visual position.
    const shapePos = computePositionFromRI(shape);
    let posX, posY;
    if (shapePos) {
        posX = shapePos.x - containerOriginPos.x;
        posY = shapePos.y - containerOriginPos.y;
    } else {
        // Fallback: use raw offset (less accurate for deeply-nested groups).
        const rawX = parseInt(shape?.offset?.["@x"] ?? "0", 10);
        const rawY = parseInt(shape?.offset?.["@y"] ?? "0", 10);
        const signedY = rawY > 2147483647 ? rawY - 4294967296 : rawY;
        posX = rawX;
        posY = Math.abs(signedY);
    }

    const shapeH = parseInt(shape?.orgSz?.["@height"] ?? "0", 10);

    styles.push(`left:${+(posX / 100).toFixed(1)}pt`);
    styles.push(`top:${+(posY / 100).toFixed(1)}pt`);
    if (shapeW > 0) styles.push(`width:${+(shapeW / 100).toFixed(1)}pt`);
    if (shapeH > 0) styles.push(`height:${+(shapeH / 100).toFixed(1)}pt`);

    // ── Border from hp:lineShape ──────────────────────────────────────────────
    // In HWPX, @alpha=0 means fully opaque (zero added transparency), NOT transparent.
    // Only skip the border when style is "NONE".
    let hasBorder = false;
    const ls = shape?.lineShape ?? shape?.["hp:lineShape"];
    if (ls) {
        const lsStyle = ls?.["@style"] ?? "NONE";
        if (lsStyle !== "NONE") {
            const color = ls?.["@color"] ?? "#000000";
            const wPx   = Math.max(1, Math.round(parseInt(ls?.["@width"] ?? "0", 10) / 100));
            const cssLs = lsStyle === "DASHED" ? "dashed"
                        : lsStyle === "DOTTED" ? "dotted"
                        : lsStyle === "DOUBLE" ? "double"
                        : "solid";
            styles.push(`border:${wPx}px ${cssLs} ${color}`);
            hasBorder = true;
        }
    }
    // No fallback border — if the shape defines no stroke, render with no border.

    // ── Fill from hp:fillBrush ────────────────────────────────────────────────
    const fill = shape?.fillBrush ?? shape?.["hp:fillBrush"];
    if (fill) {
        let fc = fill?.["@faceColor"]
              ?? fill?.winBrush?.["@faceColor"]          // hc:winBrush child
              ?? fill?.fillColorPattern?.["@foreColor"]
              ?? "none";
        // Normalise 8-digit hex (#AARRGGBB) → 6-digit (#RRGGBB)
        if (/^#[0-9a-fA-F]{8}$/.test(fc)) fc = "#" + fc.slice(3);
        if (fc && fc !== "none" && fc.toUpperCase() !== "#FFFFFF") {
            styles.push(`background-color:${fc}`);
        }
    }

    // ── Padding from hp:drawText > hp:textMargin ──────────────────────────────
    const dtArr  = toArray(shape?.drawText ?? shape?.["hp:drawText"] ?? []);
    const dtNode = dtArr[0];
    if (dtNode) {
        const tm = dtNode?.textMargin ?? dtNode?.["hp:textMargin"];
        if (tm) {
            const l = Math.round(parseInt(tm?.["@left"]   ?? "0", 10) / 100);
            const r = Math.round(parseInt(tm?.["@right"]  ?? "0", 10) / 100);
            const t = Math.round(parseInt(tm?.["@top"]    ?? "0", 10) / 100);
            const b = Math.round(parseInt(tm?.["@bottom"] ?? "0", 10) / 100);
            if (l || r || t || b) styles.push(`padding:${t}pt ${r}pt ${b}pt ${l}pt`);
        }
    }

    return ` style="${styles.join(";")}"`;
}

/** Round a percentage to one decimal place. */
function roundPct(v) { return Math.round(v * 10) / 10; }

// ─── Public: extract table plain text ────────────────────────────────────────

export function extractTableText(tbl) {
    const trs = tbl?.tr ?? tbl?.["hp:tr"];
    if (!trs) return "";

    return toArray(trs).filter(tr => tr?.["@hidden"] !== "1").map(tr => {
        const tcs = tr?.tc ?? tr?.["hp:tc"];
        if (!tcs) return "";

        return toArray(tcs).map(tc => {
            // subList path
            const subList = tc?.subList ?? tc?.["hp:subList"];
            const sls     = subList ? toArray(subList) : [];

            // Fallback: direct hp:p in tc
            const directPs = (!sls.length) ? (tc?.p ?? tc?.["hp:p"]) : null;

            if (sls.length) {
                return sls.map(sl => {
                    const ps = sl?.p ?? sl?.["hp:p"];
                    if (!ps) return "";
                    return toArray(ps).map(p => {
                        const runs = p?.run ?? p?.["hp:run"];
                        if (!runs) return "";
                        return toArray(runs)
                            .map(r => extractRunText(r, t => extractTableText(t)))
                            .join("");
                    }).filter(Boolean).join("\n");
                }).join("\n");
            } else if (directPs) {
                return toArray(directPs).map(p => {
                    const runs = p?.run ?? p?.["hp:run"];
                    if (!runs) return "";
                    return toArray(runs)
                        .map(r => extractRunText(r, t => extractTableText(t)))
                        .join("");
                }).join("\n");
            }
            return "";
        }).join("\t");
    }).join("\n");
}

// ─── Public: extract text from any node ──────────────────────────────────────

export function extractTextFromNode(node) {
    if (!node) return "";

    const subList = node?.["hp:subList"] ?? node?.subList;
    if (subList) return toArray(subList).map(sl => extractTextFromNode(sl)).join("\n");

    const textbox = node?.["hp:textbox"] ?? node?.textbox;
    if (textbox) return toArray(textbox).map(tb => extractTextFromNode(tb)).join("");

    const frame = node?.["hp:frame"] ?? node?.frame;
    if (frame) return toArray(frame).map(f => extractTextFromNode(f)).join("");

    // hp:drawText — text in a drawing shape; subList content same as textbox
    const drawText = node?.["hp:drawText"] ?? node?.drawText;
    if (drawText) return toArray(drawText).map(dt => extractTextFromNode(dt)).join("");

    // hp:container — group of drawing objects; extract text from shape children
    const container = node?.["hp:container"] ?? node?.container;
    if (container) {
        return toArray(container).map(c => {
            const parts = [];
            for (const key of DRAWING_SHAPE_KEYS) {
                const shapes = c?.[key] ?? c?.["hp:" + key];
                if (!shapes) continue;
                for (const shape of toArray(shapes)) {
                    const dt = shape?.drawText ?? shape?.["hp:drawText"];
                    if (dt) parts.push(toArray(dt).map(d => extractTextFromNode(d)).join(""));
                }
            }
            const nested = c?.container ?? c?.["hp:container"];
            if (nested) parts.push(extractTextFromNode({ "hp:container": nested }));
            return parts.filter(Boolean).join(" ");
        }).join("");
    }

    const ps = node?.["hp:p"] ?? node?.p;
    if (ps) return toArray(ps).map(p => extractTextFromNode(p)).join("\n");

    const runs = node?.["hp:run"] ?? node?.run;
    if (runs) {
        return toArray(runs)
            .map(r => extractRunText(r, t => extractTableText(t)))
            .filter(Boolean).join("");
    }

    if (typeof node === "string")              return node;
    if (typeof node?.["#text"] === "string")   return node["#text"];
    return "";
}

// ─── Private: paragraph ──────────────────────────────────────────────────────

function renderParagraph(p, flags, options, ctx, counters, isFirstInContainer = false) {
    const bulletInfo = ctx.getBulletInfo(p, counters);
    const helpers    = makeRunHelpers(ctx, flags, options);
    const runs       = p?.["hp:run"] ?? p?.run;
    let   inner      = "";

    if (runs) {
        // Process field pairs (hyperlinks) at run sequence level
        inner = renderRunsWithFields(toArray(runs), flags, options, helpers);
    }

    // Also handle nested block elements inside paragraph (textbox, frame, etc.)
    // These are rare but possible in some HWPX generators
    const textbox = p?.["hp:textbox"] ?? p?.textbox;
    if (textbox) inner += toArray(textbox).map(tb => renderNodeToHtml(tb, flags, options, ctx)).join("");

    const styles = [];

    // Look up paragraph properties early — needed for alignment, indent, and border
    const paraPrIDRef = p?.["@paraPrIDRef"];
    const paraPr      = paraPrIDRef ? ctx.paragraphProperties.get(String(paraPrIDRef)) : undefined;

    // Text alignment: direct @align attribute first, then from paraPr definition in header.xml
    const alignStyle = getAlignStyle(p) || (paraPr?.alignment ? `text-align:${paraPr.alignment}` : "");
    if (alignStyle) styles.push(alignStyle);

    // Left/right margin and first-line (hanging) indent
    const leftHwpUnit   = paraPr?.indent?.left   ?? (bulletInfo ? bulletInfo.leftMargin : 0);
    const intentHwpUnit = paraPr?.indent?.intent ?? (bulletInfo ? bulletInfo.indent     : 0);
    const rightHwpUnit  = paraPr?.indent?.right  ?? 0;

    if (leftHwpUnit  > 0) styles.push(`padding-left:${Math.round(leftHwpUnit / 100)}pt`);
    if (rightHwpUnit > 0) styles.push(`margin-right:${Math.round(rightHwpUnit / 100)}pt`);

    // text-indent carries the first-line / hanging indent.
    // Clamp so the first line never moves left of the container's padding edge.
    if (intentHwpUnit !== 0) {
        const clamped = Math.max(intentHwpUnit, -leftHwpUnit);
        if (clamped !== 0) styles.push(`text-indent:${Math.round(clamped / 100)}pt`);
    }

    // Always emit explicit margin-top/margin-bottom so browser defaults (1em 0) never apply.
    // HWP ignores space-before on the very first paragraph of a text container (text box,
    // table cell, drawText shape), so isFirstInContainer suppresses it.
    const prevPt = isFirstInContainer
        ? 0
        : (paraPr?.indent?.prev > 0 ? Math.round(paraPr.indent.prev / 100) : 0);
    const nextPt = paraPr?.indent?.next > 0 ? Math.round(paraPr.indent.next / 100) : 0;
    styles.push(`margin-top:${prevPt}pt`);
    styles.push(`margin-bottom:${nextPt}pt`);

    // Paragraph border + fill.
    // HWPX writes borderFillIDRef="0" on almost every paragraph as a structural
    // placeholder (all sides NONE, no fill). Skip those silently.
    if (paraPr?.border) {
        const bf = ctx.borderFills.get(String(paraPr.border.borderFillIDRef));
        if (bf?.fillColor && bf.fillColor !== "none") {
            styles.push(`background-color:${bf.fillColor}`);
        }
        const hasBorder = bf && [bf.left, bf.right, bf.top, bf.bottom]
            .some(s => s?.type && s.type !== "NONE");
        if (hasBorder) {
            const visibleSide = [bf.top, bf.left, bf.bottom, bf.right]
                .find(s => s?.type && s.type !== "NONE");
            styles.push(`border:1px solid ${visibleSide?.color ?? "#888888"}`);
            const { offsetLeft: ol = 0, offsetRight: or_ = 0,
                    offsetTop: ot = 0, offsetBottom: ob = 0 } = paraPr.border;
            const pad = [ot, or_, ob, ol].map(v => `${Math.round(v / 100)}pt`).join(" ");
            styles.push(`padding:${pad}`);
        }
    }

    const styleAttr = styles.length ? ` style="${styles.join(";")}"` : "";
    const content   = bulletInfo ? `${bulletInfo.text} ${inner}` : inner;

    // Don't wrap block-level content (container div, table) in <p> — invalid HTML.
    const isBlockOnly = !bulletInfo && /^\s*<(div|table)[\s>]/.test(content);
    if (isBlockOnly) return content;

    return `<p${styleAttr}>${content}</p>`;
}

// ─── Private: field pair processing ──────────────────────────────────────────

/**
 * Scan a sequence of runs for fieldBegin(HYPERLINK)/fieldEnd pairs.
 * Wraps the runs between the pair in <a href="url">.
 * Non-field runs are rendered normally.
 */
function renderRunsWithFields(runArr, flags, options, helpers) {
    const parts    = [];
    let   inField  = false;
    let   fieldUrl = null;
    let   fieldBuf = [];

    for (const run of runArr) {
        const ctrl = run?.ctrl ?? run?.["hp:ctrl"];
        let   hasFieldBegin = false;
        let   hasFieldEnd   = false;
        let   url           = null;

        if (ctrl) {
            for (const c of toArray(ctrl)) {
                const fb = c?.fieldBegin ?? c?.["hp:fieldBegin"];
                const fe = c?.fieldEnd   ?? c?.["hp:fieldEnd"];
                if (fb) {
                    const type = (fb?.["@type"] ?? "").toUpperCase();
                    if (type === "HYPERLINK") {
                        url = fb?.["@url"] ?? fb?.["@URL"] ?? null;
                        hasFieldBegin = true;
                    }
                }
                if (fe) hasFieldEnd = true;
            }
        }

        if (hasFieldBegin && url) {
            // Flush anything before the field
            if (fieldBuf.length) parts.push(fieldBuf.join(""));
            fieldBuf = [];
            inField  = true;
            fieldUrl = url;
            continue; // the begin-run itself has no visible text
        }

        if (hasFieldEnd && inField) {
            // Close the hyperlink
            const linkText = fieldBuf.join("") || fieldUrl;
            parts.push(`<a href="${escUrl(fieldUrl)}">${linkText}</a>`);
            fieldBuf = [];
            inField  = false;
            fieldUrl = null;
            continue;
        }

        const rendered = renderRunToHtml(run, flags, options, helpers);
        if (inField) fieldBuf.push(rendered);
        else         parts.push(rendered);
    }

    // Flush any unclosed field (malformed but handle gracefully)
    if (fieldBuf.length) {
        if (inField && fieldUrl) {
            parts.push(`<a href="${escUrl(fieldUrl)}">${fieldBuf.join("")}</a>`);
        } else {
            parts.push(fieldBuf.join(""));
        }
    }

    return parts.join("");
}

// ─── Private: block-level picture ────────────────────────────────────────────

function renderBlockPic(pics, flags, options, ctx) {
    const parts = [];
    for (const pic of pics) {
        const imgData = ctx.getBinaryData(pic);
        if (!imgData) continue;

        // Check for a sibling caption node
        const captionNode = pic?.caption ?? pic?.["hp:caption"];
        const capHtml     = captionNode
            ? `<figcaption>${renderNodeToHtml(captionNode, flags, options, ctx)}</figcaption>`
            : "";

        const imgTag = imgData.renderable
            ? `<img src="data:${imgData.mimeType};base64,${imgData.base64}" alt="" style="max-width:100%;"/>`
            : `<span class="hwpx-image-placeholder" data-mime="${imgData.mimeType}">[image: ${imgData.mimeType}]</span>`;
        parts.push(captionNode ? `<figure>${imgTag}${capHtml}</figure>` : imgTag);
    }
    return parts.join("");
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeRunHelpers(ctx, flags, options) {
    return {
        escapeHtml:                  ctx.escapeHtml,
        renderTableToHtml:           (tbl, f, o) => renderTableToHtml(tbl, f ?? flags, o ?? options, ctx),
        renderContainerToHtml:       (c,   f, o) => renderContainerToHtml(c,   f ?? flags, o ?? options, ctx),
        renderStandaloneShapeToHtml: (s,   f, o) => renderStandaloneShape(s,   f ?? flags, o ?? options, ctx),
        getBinaryData:               ctx.getBinaryData,
        getCharStyle:                ctx.getCharStyle,
    };
}

/**
 * Render a drawing shape (rect/ellipse/etc.) that appears directly inside a run,
 * not grouped inside an hp:container.  Produces a block-level div that preserves
 * the shape's visual properties (border, fill, size, padding) and places the
 * drawText content inside it.
 *
 * Uses curSz (the actual displayed dimensions after any user scaling) for width/
 * height rather than orgSz (the original/unscaled size stored in the file).
 */
function renderStandaloneShape(shape, flags, options, ctx) {
    const dt = shape?.drawText ?? shape?.["hp:drawText"];
    if (!dt) return "";

    const textHtml = toArray(dt)
        .map(d => renderNodeToHtml(d, flags, options, ctx))
        .join("");
    if (!textHtml) return "";

    const styles = ["display:block;box-sizing:border-box"];

    // Prefer curSz (scaled/displayed size) over orgSz (unscaled original).
    const szNode = shape?.curSz ?? shape?.sz ?? shape?.orgSz;
    const curW = parseInt(szNode?.["@width"]  ?? "0", 10);
    const curH = parseInt(szNode?.["@height"] ?? "0", 10);
    if (curW > 0) styles.push(`width:${+(curW / 100).toFixed(1)}pt`);
    if (curH > 0) styles.push(`min-height:${+(curH / 100).toFixed(1)}pt`);

    // Border — alpha=0 in HWPX means fully opaque; only skip when style is "NONE"
    const ls = shape?.lineShape ?? shape?.["hp:lineShape"];
    if (ls) {
        const lsStyle = ls?.["@style"] ?? "NONE";
        if (lsStyle !== "NONE") {
            const color = ls?.["@color"] ?? "#000000";
            const wPx   = Math.max(1, Math.round(parseInt(ls?.["@width"] ?? "0", 10) / 100));
            const cssLs = lsStyle === "DASHED" ? "dashed"
                        : lsStyle === "DOTTED" ? "dotted"
                        : lsStyle === "DOUBLE" ? "double"
                        : "solid";
            styles.push(`border:${wPx}px ${cssLs} ${color}`);
        }
    }

    // Fill (same logic as buildShapeStyle)
    const fill = shape?.fillBrush ?? shape?.["hp:fillBrush"];
    if (fill) {
        let fc = fill?.["@faceColor"]
              ?? fill?.winBrush?.["@faceColor"]
              ?? fill?.fillColorPattern?.["@foreColor"]
              ?? "none";
        if (/^#[0-9a-fA-F]{8}$/.test(fc)) fc = "#" + fc.slice(3);
        if (fc && fc !== "none" && fc.toUpperCase() !== "#FFFFFF") {
            styles.push(`background-color:${fc}`);
        }
    }

    // Padding from hp:textMargin (same logic as buildShapeStyle)
    const dtArr  = toArray(dt);
    const dtNode = dtArr[0];
    if (dtNode) {
        const tm = dtNode?.textMargin ?? dtNode?.["hp:textMargin"];
        if (tm) {
            const l = Math.round(parseInt(tm?.["@left"]   ?? "0", 10) / 100);
            const r = Math.round(parseInt(tm?.["@right"]  ?? "0", 10) / 100);
            const t = Math.round(parseInt(tm?.["@top"]    ?? "0", 10) / 100);
            const b = Math.round(parseInt(tm?.["@bottom"] ?? "0", 10) / 100);
            if (l || r || t || b) styles.push(`padding:${t}pt ${r}pt ${b}pt ${l}pt`);
        }
    }

    return `<div class="hwpx-shape" style="${styles.join(";")}">${textHtml}</div>`;
}

function getAlignStyle(node) {
    const a = node?.["@align"] ?? node?.["@textAlign"]
           ?? node?.paraPr?.["@align"] ?? node?.cellPr?.["@align"];
    if (typeof a !== "string") return "";
    const v = a.toLowerCase();
    return ["center","right","left","justify"].includes(v) ? `text-align:${v}` : "";
}

function escUrl(url) {
    try { return new URL(url).href; } catch { return url ?? "#"; }
}

function toArray(v) { return Array.isArray(v) ? v : [v]; }

/**
 * Returns true only when the borderFill referenced by borderFillId has at least
 * one side with a type other than "NONE".  A missing fill, or a fill where every
 * side is NONE (the default placeholder), is treated as invisible.
 */
function isBorderFillVisible(borderFillId, borderFills) {
    if (borderFillId == null || !borderFills) return false;
    const bf = borderFills.get(String(borderFillId));
    if (!bf) return false;
    return [bf.left, bf.right, bf.top, bf.bottom]
        .some(side => side?.type && side.type !== "NONE");
}

// ─── Border helpers ───────────────────────────────────────────────────────────

/**
 * Build a CSS border value for one side from a borderFill side definition.
 * { type, width, color }
 * type "NONE" or missing → "none"
 */
function singleBorderCss(b) {
    if (!b || !b.type || b.type === "NONE") return "none";
    let px = 1;
    if (b.width) {
        const mm = parseFloat(b.width);
        if (!isNaN(mm)) px = Math.max(1, Math.round(mm * 3.78));
    }
    const style = b.type === "DASHED" ? "dashed"
                : b.type === "DOTTED" ? "dotted"
                : b.type === "DOUBLE" ? "double"
                : "solid";
    return `${px}px ${style} ${b.color ?? "#000000"}`;
}

/**
 * Build complete inline CSS for a table cell based on its @borderFillIDRef.
 * Returns "" if no borderFill found (caller should then use no border).
 */
export function cellBorderStyle(tc, borderFills) {
    const bfId = tc?.["@borderFillIDRef"];
    if (!bfId || !borderFills) return "";
    const bf = borderFills.get(String(bfId));
    if (!bf) return "";

    const parts = [
        `border-left:${singleBorderCss(bf.left)}`,
        `border-right:${singleBorderCss(bf.right)}`,
        `border-top:${singleBorderCss(bf.top)}`,
        `border-bottom:${singleBorderCss(bf.bottom)}`,
    ];
    if (bf.fillColor && bf.fillColor !== "none") {
        parts.push(`background-color:${bf.fillColor}`);
    }
    return parts.join(";");
}