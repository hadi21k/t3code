import type { CommitIdentity } from "./FactoryStepPort.ts";

/** Used when neither the settings nor the forge login name anyone, so a commit never stops a task. */
const FALLBACK_COMMIT_IDENTITY: CommitIdentity = {
  name: "T3 Factory",
  email: "factory@localhost",
};

/**
 * The commit author a forge login gives (D39): its name and public email, else GitHub's
 * no-reply address, which links the commit to the account without publishing an email.
 */
export function identityFromForgeUser(user: unknown): CommitIdentity | null {
  if (user === null || typeof user !== "object") return null;
  const { login, id, name, email } = user as Record<string, unknown>;
  if (typeof login !== "string" || login.length === 0) return null;
  const shownName = typeof name === "string" && name.trim().length > 0 ? name.trim() : login;
  const shownEmail =
    typeof email === "string" && email.includes("@")
      ? email
      : typeof id === "number"
        ? `${id}+${login}@users.noreply.github.com`
        : `${login}@users.noreply.github.com`;
  return { name: shownName, email: shownEmail };
}

/**
 * The identity a task's worktree gets (D39): each field from the instance's setting, else git's
 * own, else the fallback, so a commit never waits on a missing identity. Null when the setting
 * names nothing and git has a whole identity: the worktree keeps it.
 */
export const identityToSet = (
  configured: CommitIdentity | null,
  git: CommitIdentity,
): CommitIdentity | null => {
  const name = configured?.name ?? "";
  const email = configured?.email ?? "";
  if (name.length === 0 && email.length === 0 && git.name.length > 0 && git.email.length > 0) {
    return null;
  }
  return {
    name: name || git.name || FALLBACK_COMMIT_IDENTITY.name,
    email: email || git.email || FALLBACK_COMMIT_IDENTITY.email,
  };
};

/**
 * The git arguments that make one worktree commit as `identity`. They turn on per-worktree config
 * for the repository (`extensions.worktreeConfig`), which every checkout of it then reads; the
 * author itself is set for this worktree only, so the project's checkout keeps its own.
 */
export const commitIdentityCommands = (
  identity: CommitIdentity,
): ReadonlyArray<ReadonlyArray<string>> => [
  ["config", "extensions.worktreeConfig", "true"],
  ["config", "--worktree", "user.name", identity.name],
  ["config", "--worktree", "user.email", identity.email],
];
