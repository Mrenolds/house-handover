// Minimal PDF writer for the defects report: A4 pages, Helvetica text with word wrap,
// JPEG photos (embedded as-is), and clickable links. No external libraries.

// Helvetica / Helvetica-Bold character widths (1/1000 em) for ASCII 32–126.
const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
// Characters outside ASCII that the standard PDF fonts can show (WinAnsi codes).
const WIN = { "€": 0x80, "…": 0x85, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97,
  "£": 0xa3, "°": 0xb0, "²": 0xb2, "³": 0xb3, "·": 0xb7, "×": 0xd7, "é": 0xe9, "è": 0xe8, "à": 0xe0, "ü": 0xfc, "ö": 0xf6, "−": 0x2d, " ": 0x20 };

function code(ch) {
  const c = ch.charCodeAt(0);
  if (c >= 32 && c <= 126) return c;
  return WIN[ch] ?? 0x3f; // "?"
}
function charW(ch, bold) {
  const c = code(ch);
  if (c >= 32 && c <= 126) return (bold ? W_BOLD : W_REG)[c - 32];
  return c === 0x97 ? 1000 : c === 0x85 ? 1000 : 556;
}
export function textWidth(s, size, bold) {
  let w = 0;
  for (const ch of s) w += charW(ch, bold);
  return (w * size) / 1000;
}
function wrap(text, size, bold, maxW) {
  const out = [];
  for (const para of String(text).split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const tryLine = line ? line + " " + word : word;
      if (textWidth(tryLine, size, bold) <= maxW) { line = tryLine; continue; }
      if (line) out.push(line);
      // very long word: hard-break it
      let w = word;
      while (textWidth(w, size, bold) > maxW) {
        let i = w.length;
        while (i > 1 && textWidth(w.slice(0, i), size, bold) > maxW) i--;
        out.push(w.slice(0, i)); w = w.slice(i);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}
function pdfStr(s) {
  let o = "(";
  for (const ch of s) {
    const c = code(ch);
    if (ch === "(" || ch === ")" || ch === "\\") o += "\\" + ch;
    else if (c < 32 || c > 126) o += "\\" + c.toString(8).padStart(3, "0");
    else o += String.fromCharCode(c);
  }
  return o + ")";
}

// Size of a JPEG from its bytes (SOF marker).
export function jpegSize(bytes) {
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const m = bytes[i + 1];
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { h: (bytes[i + 5] << 8) | bytes[i + 6], w: (bytes[i + 7] << 8) | bytes[i + 8], comps: bytes[i + 9] };
    }
    i += 2 + len;
  }
  return null;
}

// Build the PDF from a list of blocks:
//   { type: "title", text }               big bold heading
//   { type: "h", text, tag, tagColor }    defect heading with a status tag on the right
//   { type: "p", text, bold, size, color, indent }
//   { type: "photos", items: [{ bytes, caption, url }] }  (bytes null → link instead)
//   { type: "gap", h }  { type: "rule" }  { type: "break" } (start new page if near bottom)
export function buildPdf(blocks, { footer = "" } = {}) {
  const PW = 595.28, PH = 841.89, M = 42, CW = PW - 2 * M;
  const pages = [];     // { ops: [], links: [] }
  const images = [];    // { bytes, w, h, comps }
  let page, y;
  const newPage = () => { page = { ops: [], links: [] }; pages.push(page); y = PH - M; };
  const need = (h) => { if (y - h < M + 14) newPage(); };
  const text = (s, x, yy, size, bold, rgb = [0.11, 0.11, 0.1]) => {
    page.ops.push(`${rgb.join(" ")} rg BT /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${yy.toFixed(2)} Td ${pdfStr(s)} Tj ET`);
  };
  newPage();

  for (const b of blocks) {
    if (b.type === "title") {
      const lines = wrap(b.text, 16, true, CW);
      need(lines.length * 20 + 8);
      for (const l of lines) { y -= 18; text(l, M, y, 16, true); y -= 2; }
      y -= 6;
    } else if (b.type === "h") {
      const tagW = b.tag ? textWidth(b.tag, 8.5, true) + 12 : 0;
      const lines = wrap(b.text, 12, true, CW - tagW - 8);
      need(lines.length * 16 + 40);
      page.ops.push(`0.85 0.84 0.81 RG 0.8 w ${M} ${(y - 4).toFixed(2)} m ${PW - M} ${(y - 4).toFixed(2)} l S`);
      y -= 8;
      lines.forEach((l, i) => { y -= 14; text(l, M, y, 12, true); if (i === 0 && b.tag) {
        const c = b.tagColor || [0.48, 0.18, 0.11];
        page.ops.push(`${c.join(" ")} rg ${(PW - M - tagW).toFixed(2)} ${(y - 3).toFixed(2)} ${tagW.toFixed(2)} 14 re f`);
        text(b.tag, PW - M - tagW + 6, y + 0.5, 8.5, true, [1, 1, 1]);
      } y -= 2; });
      y -= 4;
    } else if (b.type === "p") {
      const size = b.size || 10, ind = b.indent || 0;
      const lines = wrap(b.text, size, b.bold, CW - ind);
      for (const l of lines) { need(size + 4); y -= size + 2.5; text(l, M + ind, y, size, b.bold, b.color); }
      y -= 4;
    } else if (b.type === "gap") {
      y -= b.h || 8;
    } else if (b.type === "break") {
      need(b.h || 200);
    } else if (b.type === "photos") {
      const items = b.items;
      const cols = items.length === 1 ? 1 : 2;
      const cellW = cols === 1 ? CW : (CW - 12) / 2;
      const maxH = cols === 1 ? 330 : 220;
      for (let i = 0; i < items.length; i += cols) {
        const row = items.slice(i, i + cols);
        const dims = row.map((it) => {
          if (!it.bytes) return { w: cellW, h: 16 };
          const s = jpegSize(it.bytes);
          if (!s) return { w: cellW, h: 16, bad: true };
          const k = Math.min(cellW / s.w, maxH / s.h);
          return { w: s.w * k, h: s.h * k, s };
        });
        const rowH = Math.max(...dims.map((d) => d.h)) + 14;
        need(rowH + 4);
        row.forEach((it, j) => {
          const x = M + j * (cellW + 12), d = dims[j];
          if (it.bytes && d.s) {
            const idx = images.push({ bytes: it.bytes, w: d.s.w, h: d.s.h, comps: d.s.comps }) - 1;
            const top = y - 2;
            page.ops.push(`q ${d.w.toFixed(2)} 0 0 ${d.h.toFixed(2)} ${x.toFixed(2)} ${(top - d.h).toFixed(2)} cm /Im${idx} Do Q`);
            if (it.url) page.links.push({ rect: [x, top - d.h, x + d.w, top], url: it.url });
            if (it.caption) text(it.caption.slice(0, 90), x, top - d.h - 10, 7.5, false, [0.4, 0.4, 0.38]);
          } else {
            const label = it.url ? "Photo — tap to open" : "Photo not available";
            text(label, x, y - 12, 9, false, [0.12, 0.37, 0.55]);
            if (it.url) page.links.push({ rect: [x, y - 15, x + textWidth(label, 9, false), y - 3], url: it.url });
          }
        });
        y -= rowH;
      }
      y -= 2;
    }
  }

  // ---- write the file ----
  const enc = new TextEncoder();
  const parts = []; const offsets = []; let len = 0;
  const add = (x) => { const u = typeof x === "string" ? enc.encode(x) : x; parts.push(u); len += u.length; };
  const obj = (n, body) => { offsets[n] = len; add(`${n} 0 obj\n`); for (const p of [].concat(body)) add(p); add("\nendobj\n"); };
  add("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  // object numbers: 1 catalog, 2 pages, 3 F1, 4 F2, then images, then per page: page, content, links
  const imgBase = 5;
  const pageBase = imgBase + images.length;
  const pageObjs = [];
  let n = pageBase;
  const layout = pages.map((p) => { const o = { page: n++, content: n++, links: p.links.map(() => n++) }; pageObjs.push(o.page); return o; });
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Kids [${pageObjs.map((k) => `${k} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  obj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  obj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  images.forEach((im, i) => {
    const cs = im.comps === 1 ? "/DeviceGray" : im.comps === 4 ? "/DeviceCMYK" : "/DeviceRGB";
    obj(imgBase + i, [`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.bytes.length} >>\nstream\n`, im.bytes, "\nendstream"]);
  });
  const xobjs = images.map((_, i) => `/Im${i} ${imgBase + i} 0 R`).join(" ");
  pages.forEach((p, i) => {
    const L = layout[i];
    // footer: page numbers
    p.ops.push(`0.45 0.45 0.43 rg BT /F1 8 Tf ${M} 24 Td ${pdfStr(`${footer}${footer ? "  ·  " : ""}Page ${i + 1} of ${pages.length}`)} Tj ET`);
    const content = enc.encode(p.ops.join("\n"));
    obj(L.page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjs ? ` /XObject << ${xobjs} >>` : ""} >> /Contents ${L.content} 0 R${L.links.length ? ` /Annots [${L.links.map((k) => `${k} 0 R`).join(" ")}]` : ""} >>`);
    obj(L.content, [`<< /Length ${content.length} >>\nstream\n`, content, "\nendstream"]);
    p.links.forEach((lk, j) => {
      const url = lk.url.replace(/[()\\]/g, (c) => "\\" + c);
      obj(L.links[j], `<< /Type /Annot /Subtype /Link /Rect [${lk.rect.map((v) => v.toFixed(2)).join(" ")}] /Border [0 0 0] /A << /S /URI /URI (${url}) >> >>`);
    });
  });
  const total = n;
  const xref = len;
  add(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let k = 1; k < total; k++) add(`${String(offsets[k]).padStart(10, "0")} 00000 n \n`);
  add(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
