/**
 * Minimal Markdown → .docx (OOXML) without extra dependencies.
 * Supports # / ## / ### headings, lists, paragraphs.
 */

import { safeMdFileBase } from "./diarize-md";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u16(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

type Block =
  | { type: "h1" | "h2" | "h3" | "p"; text: string }
  | { type: "li"; text: string };

function parseMarkdownBlocks(md: string): Block[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];

  const flushPara = () => {
    const t = para.join(" ").trim();
    if (t) blocks.push({ type: "p", text: t });
    para = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flushPara();
      continue;
    }
    if (/^###\s+/.test(line)) {
      flushPara();
      blocks.push({ type: "h3", text: line.replace(/^###\s+/, "").trim() });
      continue;
    }
    if (/^##\s+/.test(line)) {
      flushPara();
      blocks.push({ type: "h2", text: line.replace(/^##\s+/, "").trim() });
      continue;
    }
    if (/^#\s+/.test(line)) {
      flushPara();
      blocks.push({ type: "h1", text: line.replace(/^#\s+/, "").trim() });
      continue;
    }
    if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      flushPara();
      blocks.push({
        type: "li",
        text: line.replace(/^([-*•]\s+|\d+\.\s+)/, "").trim(),
      });
      continue;
    }
    // strip simple bold/italic markers for plain Word text
    para.push(line.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1"));
  }
  flushPara();
  return blocks;
}

function wText(text: string): string {
  return `<w:t xml:space="preserve">${xmlEscape(text)}</w:t>`;
}

function paragraphXml(opts: {
  text: string;
  style?: string;
  bold?: boolean;
  size?: number;
}): string {
  const style = opts.style
    ? `<w:pPr><w:pStyle w:val="${opts.style}"/></w:pPr>`
    : "";
  const rPrParts: string[] = [];
  if (opts.bold) rPrParts.push("<w:b/>");
  if (opts.size) rPrParts.push(`<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>`);
  const rPr = rPrParts.length ? `<w:rPr>${rPrParts.join("")}</w:rPr>` : "";
  return `<w:p>${style}<w:r>${rPr}${wText(opts.text)}</w:r></w:p>`;
}

function buildDocumentXml(md: string): string {
  const blocks = parseMarkdownBlocks(md);
  const body: string[] = [];
  for (const b of blocks) {
    if (b.type === "h1") {
      body.push(paragraphXml({ text: b.text, bold: true, size: 36 }));
    } else if (b.type === "h2") {
      body.push(paragraphXml({ text: b.text, bold: true, size: 28 }));
    } else if (b.type === "h3") {
      body.push(paragraphXml({ text: b.text, bold: true, size: 24 }));
    } else if (b.type === "li") {
      body.push(paragraphXml({ text: `• ${b.text}`, size: 22 }));
    } else {
      body.push(paragraphXml({ text: b.text, size: 22 }));
    }
  }
  if (!body.length) {
    body.push(paragraphXml({ text: "(Document vide)", size: 22 }));
  }
  body.push(`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>`);

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${body.join("")}</w:body></w:document>`
  );
}

function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0), // store
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      file.data,
    ]);
    localParts.push(local);

    const central = concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nameBytes,
    ]);
    centralParts.push(central);
    offset += local.length;
  }

  const centralDir = concat(centralParts);
  const end = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ]);

  return concat([...localParts, centralDir, end]);
}

/** Build a .docx ArrayBuffer from Markdown. */
export function markdownToDocxBytes(markdown: string): Uint8Array {
  const enc = new TextEncoder();
  const documentXml = buildDocumentXml(markdown);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`;

  return zipStore([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rels) },
    { name: "word/document.xml", data: enc.encode(documentXml) },
    { name: "word/_rels/document.xml.rels", data: enc.encode(docRels) },
  ]);
}

export function downloadMarkdownAsDocx(filenameBase: string, markdown: string): void {
  const bytes = markdownToDocxBytes(markdown);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${safeMdFileBase(filenameBase)}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}
