import { T } from "gt-react";
import { MoreHorizontalIcon, PencilIcon, Trash2Icon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";

/** A record row's actions, as the scheduled task rows: Edit, then Remove after a separator. */
export function FactoryRowMenu({
  label,
  readOnly = false,
  onEdit,
  onRemove,
}: {
  readonly label: string;
  /** Edit still opens the record to read; only Remove waits for a change to be possible. */
  readonly readOnly?: boolean;
  readonly onEdit: () => void;
  /** Left out when the record cannot be removed (the last check, say). */
  readonly onRemove?: (() => void) | undefined;
}) {
  return (
    <Menu>
      <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={label} />}>
        <MoreHorizontalIcon className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onEdit}>
          <PencilIcon />
          <T context="verb, edit a setup record">Edit</T>
        </MenuItem>
        {onRemove === undefined ? null : (
          <>
            <MenuSeparator />
            <MenuItem disabled={readOnly} onClick={onRemove}>
              <Trash2Icon />
              <T context="verb, remove a setup record">Remove</T>
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

/** A field's problems as T3 Code's inline form error line. */
export function FieldProblem({
  problems,
}: {
  readonly problems: ReadonlyArray<string> | undefined;
}) {
  if (problems === undefined || problems.length === 0) return null;
  return (
    <p role="alert" className="text-destructive text-xs">
      {problems.join(" ")}
    </p>
  );
}
