import { assert, describe, it } from "@effect/vitest";

import { localClaudeJson, localGitConfig, localTaskEnv } from "./localHome.ts";

describe("a benchmark task's home and environment", () => {
  it("keeps who commits and drops every git section that can sign in", () => {
    const kept = localGitConfig(
      [
        "[user]",
        "\tname = Factory",
        "\temail = factory@example.com",
        "[credential]",
        "\thelper = store",
        '[url "https://x-access-token:secret@github.com/"]',
        "\tinsteadOf = https://github.com/",
        "[http]",
        "\textraHeader = Authorization: bearer secret",
        "[include]",
        "\tpath = ~/.gitconfig-secrets",
        "[safe]",
        "\tdirectory = *",
      ].join("\n"),
    );
    assert.include(kept, "name = Factory");
    assert.include(kept, "directory = *");
    assert.notInclude(kept, "secret");
    assert.notInclude(kept, "helper");
    assert.notInclude(kept, "include");
  });

  it("drops the MCP servers Claude's user file lists, globally and per project", () => {
    const kept = JSON.parse(
      localClaudeJson(
        JSON.stringify({
          theme: "dark",
          mcpServers: { forge: { env: { TOKEN: "secret" } } },
          projects: { "/work/a": { mcpServers: { forge: {} }, allowedTools: [] } },
        }),
      ),
    );
    assert.deepStrictEqual(kept, { theme: "dark", projects: { "/work/a": { allowedTools: [] } } });
    assert.equal(localClaudeJson("not json"), "{}\n");
  });

  it("blanks every name in the server's environment that may carry a sign-in", () => {
    const env = localTaskEnv({
      PATH: "/usr/bin",
      GITLAB_ACCESS_TOKEN: "x",
      MY_DEPLOY_PAT: "x",
      GIT_CONFIG_PARAMETERS: "'http.extraHeader=x'",
      OAUTH_TOKEN: "x",
      HOME: "/data/home",
    });
    assert.equal(env.GITLAB_ACCESS_TOKEN, "");
    assert.equal(env.MY_DEPLOY_PAT, "");
    assert.equal(env.GIT_CONFIG_PARAMETERS, "");
    assert.equal(env.OAUTH_TOKEN, "");
    assert.isUndefined(env.PATH);
    assert.isUndefined(env.HOME);
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  });
});
