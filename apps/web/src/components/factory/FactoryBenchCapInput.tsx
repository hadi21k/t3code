import { T, useGT } from "gt-react";
import { useState } from "react";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";

/** A dollar amount typed and kept when the field is left; empty clears it. */
export function CapInput({
  value,
  disabled,
  ariaLabel,
  mixed = false,
  onCommit,
}: {
  readonly value: number | null;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  /** The selected environments differ: the field starts empty and says so. */
  readonly mixed?: boolean;
  readonly onCommit: (value: number | null) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(value === null ? "" : String(value));
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    const trimmed = text.trim();
    const parsed = trimmed === "" ? null : Number(trimmed);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed <= 0)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <InputGroup className="w-32">
        <InputGroupAddon>$</InputGroupAddon>
        <InputGroupInput
          inputMode="decimal"
          aria-label={ariaLabel}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          value={text}
          placeholder={mixed ? gt("Mixed") : gt("No cap")}
          onChange={(event) => setText(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      </InputGroup>
      {invalid ? (
        <p role="alert" className="text-xs text-destructive">
          <T>An amount above zero, or empty.</T>
        </p>
      ) : null}
    </div>
  );
}
