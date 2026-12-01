import { assert, describe, it } from "@effect/vitest";

import { identityFromForgeUser, identityToSet } from "./commitIdentity.ts";

const none = { name: "", email: "" };

describe("the commit author a task's worktree gets", () => {
  it("takes the instance's setting over git's own", () => {
    assert.deepStrictEqual(
      identityToSet(
        { name: "Factory Owner", email: "owner@example.com" },
        {
          name: "Git User",
          email: "git@example.com",
        },
      ),
      { name: "Factory Owner", email: "owner@example.com" },
    );
  });

  it("fills a field the setting leaves empty from git, before any placeholder", () => {
    assert.deepStrictEqual(
      identityToSet({ name: "Release Bot", email: "" }, { name: "", email: "git@example.com" }),
      { name: "Release Bot", email: "git@example.com" },
    );
  });

  it("leaves a worktree alone when nothing is set and git has a whole identity", () => {
    assert.isNull(identityToSet(null, { name: "Git User", email: "git@example.com" }));
  });

  it("never leaves a commit without an author", () => {
    assert.deepStrictEqual(identityToSet(null, none), {
      name: "T3 Factory",
      email: "factory@localhost",
    });
  });

  it("reads a forge login, with the no-reply address when it shows no email", () => {
    assert.deepStrictEqual(
      identityFromForgeUser({ login: "octo", id: 7, name: null, email: null }),
      {
        name: "octo",
        email: "7+octo@users.noreply.github.com",
      },
    );
    assert.isNull(identityFromForgeUser({ id: 7 }));
  });
});
