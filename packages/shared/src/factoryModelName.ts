const CLAUDE_ID = /^claude-([a-z]+)((?:-\d{1,2})+)(?:-\d{8})?$/;

/** A Claude model id as its name ("claude-opus-5-5" is "Claude Opus 5.5"); any other id as written. */
export function factoryModelName(id: string): string {
  const match = CLAUDE_ID.exec(id);
  if (match === null) return id;
  const family = match[1]!;
  const version = match[2]!.slice(1).replaceAll("-", ".");
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
}
