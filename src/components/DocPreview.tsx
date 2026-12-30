"use client";

import type { ReactNode } from "react";
import { renderInline } from "./NotesView";

/** Lightweight Markdown → readable “Word-like” preview (step 4). */

type Item = { text: string; depth: number };

export function DocPreview({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const nodes: ReactNode[] = [];
  let listBuf: Item[] = [];
  let ordered = false;
  let start = 1;
  let key = 0;

  const flushList = () => {
    if (!listBuf.length) return;
    const items = listBuf.map((item, i) => (
      <li key={i} className={item.depth ? "doc-preview-sub" : undefined}>
        {renderInline(item.text)}
      </li>
    ));
    nodes.push(
      ordered ? (
        <ol key={key++} className="doc-preview-ul" start={start}>
          {items}
        </ol>
      ) : (
        <ul key={key++} className="doc-preview-ul">
          {items}
        </ul>
      ),
    );
    listBuf = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushList();
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      flushList();
      const level = h[1]!.length;
      const body = renderInline(h[2]!);
      if (level === 1) {
        nodes.push(<h1 key={key++} className="doc-preview-h1">{body}</h1>);
      } else if (level === 2) {
        nodes.push(<h2 key={key++} className="doc-preview-h2">{body}</h2>);
      } else {
        nodes.push(<h3 key={key++} className="doc-preview-h3">{body}</h3>);
      }
      continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(line)) {
      flushList();
      nodes.push(<hr key={key++} className="doc-preview-hr" />);
      continue;
    }
    const item = line.match(/^([-*•+]|\d+\.)\s+(.+)$/);
    if (item) {
      const depth = /^\s{2,}|^\t/.test(raw) ? 1 : 0;
      const isOrdered = /\d/.test(item[1]!);
      if (!depth && listBuf.length && isOrdered !== ordered) flushList();
      if (!listBuf.length) {
        ordered = isOrdered;
        start = isOrdered ? parseInt(item[1]!, 10) : 1;
      }
      listBuf.push({ text: item[2]!.trim(), depth });
      continue;
    }
    flushList();
    nodes.push(
      <p key={key++} className="doc-preview-p">
        {renderInline(line.replace(/^>\s?/, ""))}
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
