import { useMessages } from "gt-react";

import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

import { WINDOW_OPTIONS } from "./usageShortcuts";

export type UsageWindowOption = (typeof WINDOW_OPTIONS)[number];

/** The Usage page's period picker: past 24 hours, 7, 30 or 90 days, as a segmented control. */
export function UsagePeriodToggle({
  label,
  value,
  onValueChange,
  titleOf,
}: {
  readonly label: string;
  readonly value: number;
  readonly onValueChange: (days: number) => void;
  /** A hint per option, such as its keyboard shortcut. */
  readonly titleOf?: (option: UsageWindowOption) => string | undefined;
}) {
  const m = useMessages();
  return (
    <ToggleGroup
      aria-label={label}
      variant="segmented"
      value={[String(value)]}
      onValueChange={(next) => {
        const days = next[0];
        if (days) onValueChange(Number(days));
      }}
    >
      {WINDOW_OPTIONS.map((option) => (
        <Toggle key={option.days} value={String(option.days)} title={titleOf?.(option)}>
          {m(option.label)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
