"use client";

import { useEffect, useRef, useState } from "react";
import type { HistoryTextFile } from "../lib/history-text";

export function HistoryTextView({ file, onClose }: { file: HistoryTextFile; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const label = file.format === "md" ? "Markdown" : "Texte brut";

  useEffect(() => {
    const next = URL.createObjectURL(new Blob([file.content], { type: file.mime }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);

  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [file.format]);

  return (
    <div className="history-text" ref={ref} role="region" aria-label={`${label} ${file.filename}`}>
      <div className="history-text-head">
        <p className="history-text-name">{file.filename}</p>
        <div className="history-actions">
          {url ? (
            <a className="ghost-btn history-download" href={url} download={file.filename}>
              Télécharger .{file.format}
            </a>
          ) : null}
          <button type="button" className="ghost-btn" onClick={onClose}>
            Fermer
          </button>
        </div>
      </div>
      <pre className="history-text-body" tabIndex={0}>
        {file.content}
      </pre>
    </div>
  );
}
