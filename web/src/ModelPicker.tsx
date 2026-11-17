// A model choice: a real list (a text box with suggestions hides every choice but the one typed),
// with "Other" for a full model id.
import { useState } from "react";

const MODELS = ["haiku", "sonnet", "opus"];

export function ModelPicker({ value, onChange, allowDefault = false, autoFocus = false }: {
  value: string;
  onChange: (model: string) => void;
  /** Offer "the default model" as a choice (an empty value). */
  allowDefault?: boolean;
  autoFocus?: boolean;
}) {
  const known = MODELS.includes(value) || (allowDefault && value === "");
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
        {allowDefault && <option value="">The default model</option>}
        {MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
        <option value="other">Other…</option>
      </select>
      {other && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="a full model id" aria-label="Model id" />}
    </>
  );
}
