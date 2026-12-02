"use client";

import type { ReactNode } from "react";

/** Lightweight Markdown → readable “Word-like” preview (step 4). */

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) parts.push(<strong key={key++}>{m[1]}</strong>);
    else if (m[2]) parts.push(<em key={key++}>{m[2]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function DocPreview({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const nodes: ReactNode[] = [];
  let listBuf: string[] = [];
  let key = 0;

  const flushList = () => {
    if (!listBuf.length) return;
    nodes.push(
      <ul key={key++} className="doc-preview-ul">
        {listBuf.map((item, i) => (
          <li key={i}>{renderInline(item)}</li>
        ))}
      </ul>,
    );
    listBuf = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flushList();
      continue;
    }
    if (/^###\s+/.test(line)) {
      flushList();
      nodes.push(
        <h3 key={key++} className="doc-preview-h3">
          {line.replace(/^###\s+/, "")}
        </h3>,
      );
      continue;
    }
    if (/^##\s+/.test(line)) {
      flushList();
      nodes.push(
        <h2 key={key++} className="doc-preview-h2">
          {line.replace(/^##\s+/, "")}
        </h2>,
      );
      continue;
    }
    if (/^#\s+/.test(line)) {
      flushList();
      nodes.push(
        <h1 key={key++} className="doc-preview-h1">
          {line.replace(/^#\s+/, "")}
        </h1>,
      );
      continue;
    }
    if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      listBuf.push(line.replace(/^([-*•]\s+|\d+\.\s+)/, "").trim());
      continue;
    }
    flushList();
    nodes.push(
      <p key={key++} className="doc-preview-p">
        {renderInline(line)}
      </p>,
    );
  }
  flushList();

  return (
    <article className="doc-preview" aria-label="Aperçu du document Word">
      <p className="doc-preview-badge">Aperçu .docx</p>
      <div className="doc-preview-page">{nodes}</div>
    </article>
  );
}
