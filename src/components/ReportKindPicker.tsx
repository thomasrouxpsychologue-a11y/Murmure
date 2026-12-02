"use client";

import {
  DEFAULT_REPORT_KIND,
  REPORT_KIND_LIST,
  REPORT_TEMPLATES,
  type ReportKind,
} from "../lib/report-templates";

type Props = {
  value: ReportKind;
  onChange: (kind: ReportKind) => void;
  disabled?: boolean;
  /** Compact label above the radios. */
  legend?: string;
};

export function ReportKindPicker({
  value,
  onChange,
  disabled,
  legend = "Modèle de compte rendu",
}: Props) {
  const current = value || DEFAULT_REPORT_KIND;
  const tpl = REPORT_TEMPLATES[current];

  return (
    <fieldset className="report-picker" disabled={disabled}>
      <legend className="report-picker-legend">{legend}</legend>
      <div className="report-picker-options" role="radiogroup" aria-label={legend}>
        {REPORT_KIND_LIST.map((kind) => {
          const t = REPORT_TEMPLATES[kind];
          const selected = kind === current;
          return (
            <label
              key={kind}
              className={
                selected
                  ? "report-picker-option is-selected"
                  : "report-picker-option"
              }
            >
              <input
                type="radio"
                name="report-kind"
                value={kind}
                checked={selected}
                disabled={disabled}
                onChange={() => onChange(kind)}
              />
              <span className="report-picker-title">{t.shortLabel}</span>
              <span className="report-picker-desc">{t.description}</span>
            </label>
          );
        })}
      </div>
      <p className="report-picker-plan" aria-live="polite">
        Plan : {tpl.sections.join(" · ")}
      </p>
    </fieldset>
  );
}
