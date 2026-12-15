// A model choice: a real list (a text box with suggestions hides every choice but the one typed),
// with "Other" for a full model id. Claude's models unless the list is given (Codex's come from Codex).
import { useState } from "react";

const MODELS = ["haiku", "sonnet", "opus"].map((m) => ({ value: m, label: m }));

export function ModelPicker({ value, onChange, allowDefault = false, autoFocus = false, choices = MODELS, defaultLabel = "The default model" }: {
  value: string;
  onChange: (model: string) => void;
  /** Offer "the default model" as a choice (an empty value). */
  allowDefault?: boolean;
  autoFocus?: boolean;
  choices?: Array<{ value: string; label: string }>;
  defaultLabel?: string;
}) {
  const known = choices.some((c) => c.value === value) || (allowDefault && value === "");
  const [other, setOther] = useState(!known);
  return (
    <>
      <select
        value={other ? "other" : value}
        autoFocus={autoFocus}
        onChange={(e) => {
          if (e.target.value === "other") { setOther(true); return; }
          setOther(false);
          onChange(e.target.value);
        }}
      >
        {allowDefault && <option value="">{defaultLabel}</option>}
        {choices.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        <option value="other">Other…</option>
      </select>
      {other && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="a full model id" aria-label="Model id" />}
    </>
  );
}
