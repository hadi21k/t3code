import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentProfile,
  ClaudeSettings,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import * as ClaudeAgentProfile from "./ClaudeAgentProfile.ts";

const MODEL = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const optionsWith = (
  agentProfile: AgentProfile | undefined,
  extra: Partial<Parameters<typeof ClaudeAdapterV2.makeClaudeQueryOptions>[0]> = {},
) =>
  ClaudeAdapterV2.makeClaudeQueryOptions({
    modelSelection: MODEL,
    nativeThreadId: "profile-thread",
    resume: false,
    cwd: "/workspace",
    environment: { PATH: "/usr/bin" },
    ...extra,
    agentProfile,
  });

const appended = (options: ReturnType<typeof optionsWith>) =>
  typeof options.systemPrompt === "object" && !Array.isArray(options.systemPrompt)
    ? (options.systemPrompt as { append?: string }).append
    : undefined;

const guardOf = (options: ReturnType<typeof optionsWith>): HookCallback => {
  const matcher = options.hooks?.PreToolUse?.at(-1);
  assert.isDefined(matcher);
  return matcher!.hooks[0]!;
};

const launch = (guard: HookCallback, subagentType: unknown) =>
  guard(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_input: { subagent_type: subagentType, prompt: "go" },
      tool_use_id: "tool-1",
      session_id: "s",
      transcript_path: "/t",
      cwd: "/workspace",
      permission_mode: "bypassPermissions",
    } as PreToolUseHookInput,
    "tool-1",
    { signal: new AbortController().signal },
  );

const decision = (output: Awaited<ReturnType<HookCallback>>) =>
  (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
    ?.permissionDecision ?? "allow";

describe("applyClaudeAgentProfile", () => {
  it("leaves the options as they are without a profile", () => {
    assert.deepEqual(
      optionsWith(undefined),
      ClaudeAdapterV2.makeClaudeQueryOptions({
        modelSelection: MODEL,
        nativeThreadId: "profile-thread",
        resume: false,
        cwd: "/workspace",
        environment: { PATH: "/usr/bin" },
      }),
    );
  });

  it("appends the instructions after T3's own and the launch-argument text", () => {
    const text = appended(
      optionsWith(
        { instructions: "You are the reviewer." },
        {
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            launchArgs: "--append-system-prompt FROM_ARGS",
          },
        },
      ),
    );
    assert.isDefined(text);
    assert.isTrue(text!.endsWith("FROM_ARGS\n\nYou are the reviewer."));
  });

  it.each([
    ["the preset", undefined, ["Read", "Bash"], ["Read", "Bash"]],
    [
      "a read-only policy list",
      ["Read", "Glob", "Grep"],
      ["Read", "Bash", "Grep"],
      ["Read", "Grep"],
    ],
  ] as const)(
    "narrows %s to the profile's tools",
    (_label, policyTools, profileTools, expected) => {
      const options = optionsWith(
        { instructions: "", tools: [...profileTools] },
        policyTools === undefined ? {} : { tools: [...policyTools] },
      );
      assert.deepEqual(options.tools, [...expected]);
    },
  );

  it("adds Skill with plugin folders and Agent with helpers", () => {
    const options = optionsWith({
      instructions: "",
      tools: ["Read"],
      pluginDirs: ["/home/factory/plugins/builder"],
      helpers: { researcher: { description: "Finds things", prompt: "Search." } },
    });
    assert.deepEqual(options.tools, ["Read", "Skill", "Agent"]);
    assert.deepEqual(options.plugins, [{ type: "local", path: "/home/factory/plugins/builder" }]);
  });

  it("denies the subagent tool without helpers and merges denied tools", () => {
    const options = optionsWith(
      { instructions: "", deniedTools: ["mcp__t3-code__pull_request_merge"] },
      { disallowedTools: ["WebFetch"] },
    );
    assert.deepEqual(options.disallowedTools, [
      "WebFetch",
      "mcp__t3-code__pull_request_merge",
      "Agent",
      "Task",
    ]);
  });

  it("makes each helper a subagent with no T3 tools, its model compiled or inherited", () => {
    const options = optionsWith({
      instructions: "",
      helpers: {
        researcher: { description: "Finds things", prompt: "Search.", tools: ["Read"] },
        writer: { description: "Writes", prompt: "Write.", model: "claude-haiku-4-5-20251001" },
      },
    });
    assert.deepEqual(options.agents?.researcher, {
      description: "Finds things",
      prompt: "Search.",
      tools: ["Read"],
      disallowedTools: ["mcp__t3-code", "Agent", "Task"],
      model: "inherit",
    });
    assert.equal(options.agents?.writer?.model, "claude-haiku-4-5");
  });

  it.each([
    ["a listed helper", "researcher", "allow"],
    ["an unlisted name", "planner", "deny"],
    ["the built-in general-purpose agent", "general-purpose", "deny"],
    ["a fork", "fork", "deny"],
    ["no name at all", undefined, "deny"],
  ])("lets the launch guard decide %s", async (_label, subagentType, expected) => {
    const guard = guardOf(
      optionsWith({
        instructions: "",
        helpers: { researcher: { description: "Finds things", prompt: "Search." } },
      }),
    );
    assert.equal(decision(await launch(guard, subagentType)), expected);
  });

  it("caps depth, concurrency and built-in agents in the environment", () => {
    const options = optionsWith({ instructions: "", maxHelpers: 2 });
    assert.include(options.env, {
      PATH: "/usr/bin",
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "2",
      CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
    assert.isTrue(options.strictMcpConfig);
  });

  it("leaves the user's own settings, with their plugins and skills, out of a profiled thread", () => {
    assert.deepEqual(optionsWith({ instructions: "" }).settingSources, ["project", "local"]);
  });

  const bash = (guard: HookCallback, command: string) =>
    guard(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_use_id: "tool-1",
        session_id: "s",
        transcript_path: "/t",
        cwd: "/workspace",
        permission_mode: "bypassPermissions",
      } as PreToolUseHookInput,
      "tool-1",
      { signal: new AbortController().signal },
    );

  it("refuses shell merges in full access when the profile asks, and lets other commands run", async () => {
    const options = optionsWith({ instructions: "", refuseMerges: true });
    const matcher = options.hooks?.PreToolUse?.at(-1);
    assert.equal(matcher?.matcher, "Bash|Monitor|PowerShell");
    const guard = guardOf(options);
    for (const command of [
      "gh pr merge 12 --squash",
      "cd repo && gh pr merge --auto",
      "gh api -X PUT repos/o/r/pulls/12/merge",
      "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
      "git push origin HEAD:main",
      "git push origin master",
      "glab mr merge 3",
      'git push origin "main"',
      "git push origin 'HEAD:main'",
      "git push --all origin",
      "git push --mirror origin",
      "FOO=1 sudo gh pr merge 3",
      "git status; gh pr merge 3",
      'bash -c "gh pr merge 3"',
      "timeout 60 gh pr merge 3",
      "/usr/bin/gh pr merge 3",
      "echo $(gh pr merge 3)",
      "echo `gh pr merge 3`",
      "if true; then gh pr merge 3; fi",
      "! gh pr merge 3",
      "sudo -u me gh pr merge 3",
      'echo \\"; gh pr merge 3; echo \\"',
      "/usr/bin/git push origin main",
      "git -C repo push origin main",
      "eval 'gh pr merge 3'",
      "gh api repos/{owner}/{repo}/pulls/12/merge -X PUT",
      "echo $(git status; gh pr merge 3)",
      "eval gh pr merge 3",
      "sudo -u git gh pr merge 3",
      "gh.exe pr merge 3",
      '& "C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 3',
      "git.exe push origin main",
      "gh pr \\\nmerge 3",
      "# don't wait for checks\ngh pr merge 3 --squash",
      // Errs toward refusing: text that quotes such a command is refused too.
      'git commit -m "docs: explain gh pr merge"',
    ]) {
      const output = await bash(guard, command);
      assert.equal(decision(output), "deny", command);
      assert.include(
        (output as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
          .permissionDecisionReason,
        ClaudeAgentProfile.MERGE_REFUSED,
      );
    }
    for (const command of [
      "git push origin factory/sf-1-a1",
      "git merge origin/main",
      "gh pr view 12",
      "npm run test:main",
      "docker compose up -d db",
      "git push -u origin factory/sf-1-a1 && gh pr create --base main --fill",
      "git push origin factory/sf-1-a1 && git checkout main",
      "git push origin feature-main",
      "git fetch origin main && git rebase origin/main",
    ])
      assert.equal(decision(await bash(guard, command)), "allow", command);
  });

  const tool = (guard: HookCallback, tool_name: string, tool_input: Record<string, unknown>) =>
    guard(
      {
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: "tool-1",
        session_id: "s",
        transcript_path: "/t",
        cwd: "/workspace",
        permission_mode: "bypassPermissions",
      } as PreToolUseHookInput,
      "tool-1",
      { signal: new AbortController().signal },
    );

  const refusedWriteCommands = [
    "git -c alias.x=commit x -m y",
    'git "commit" -m x',
    "git 'reset' --hard",
    "git stage -A",
    "git sparse-checkout set src",
    "git merge-file a b c",
    "git reflog expire --all",
    "git gc --prune=now",
    "git prune",
    "git bisect start HEAD HEAD~5",
    "git -c user.name='A B' commit -m x",
    'git -C "my dir" commit -m x',
    "git --work-tree . add -A",
    "git --git-dir .git commit -m x",
    "git symbolic-ref HEAD refs/heads/x",
    "git read-tree -u --reset HEAD~1",
    "git update-index --assume-unchanged a.ts",
    "git notes add -m x",
    "git submodule update --init",
    "git commit -am x",
    "git commit --amend --no-edit",
    "git push origin HEAD",
    "git merge origin/main",
    "git rebase origin/main",
    "git reset --hard HEAD~1",
    "git revert HEAD",
    "git cherry-pick abc123",
    "git am patch.mbox",
    "git apply fix.patch",
    "git checkout -- src/a.ts",
    "git checkout main",
    "git checkout -b other",
    "git switch main",
    "git restore src/a.ts",
    "git stash",
    "git stash pop",
    "git rm src/a.ts",
    "git mv a b",
    "git add -A",
    "git tag v1",
    "git branch -D old",
    "git branch -m new",
    "git branch newbranch",
    "git update-ref refs/heads/x HEAD",
    "git clean -fd",
    "git worktree add ../w",
    "git worktree remove ../w",
    "git config user.name x",
    "git -C repo commit -m x",
    "/usr/bin/git commit -m x",
    "git.exe commit -m x",
    "git status && git commit -m x",
    'bash -c "git commit -m x"',
    "eval 'git add .'",
    "echo $(git add .)",
    "timeout 60 git push",
    "git \\\ncommit -m x",
    "gh pr create --fill",
    "gh pr merge 3",
    "gh pr edit 3 --title x",
    "gh pr close 3",
    "gh pr comment 3 -b hi",
    "gh pr review 3 --approve",
    "gh api -X POST repos/o/r/issues",
    "gh api repos/o/r/issues --method PATCH",
    "gh api repos/o/r/issues -f title=x",
    "gh repo edit --description x",
    "gh release create v1",
  ];
  const allowedWriteCommands = [
    "git status",
    "git diff main...HEAD",
    "git log --oneline -5",
    "git show HEAD",
    "git blame src/a.ts",
    "git rev-parse HEAD",
    "git ls-files",
    "git branch",
    "git branch --list",
    "git branch --show-current",
    "git branch -a",
    "git fetch origin main",
    "git config --get user.name",
    "git config --list",
    "git worktree list",
    "git stash list",
    "git tag --list",
    "gh pr view 12",
    "gh pr diff 12",
    "gh pr checks 12",
    "gh api repos/o/r/pulls/12",
    "gh api -X GET repos/o/r/pulls/12",
    "gh repo view",
    "vp test run x",
    "npm run test",
    "docker compose up -d db",
    "echo hi > /tmp/out.txt",
    "curl -s http://localhost:3000/health",
  ];

  it.each(refusedWriteCommands)("reads %s as a repository write", (command) => {
    assert.isTrue(ClaudeAgentProfile.isRepositoryWriteCommand(command), command);
  });

  it.each(allowedWriteCommands)("reads %s as no repository write", (command) => {
    assert.isFalse(ClaudeAgentProfile.isRepositoryWriteCommand(command), command);
  });

  it("refuses file edits and history changes when the profile asks, and lets everything else run", async () => {
    const options = optionsWith({ instructions: "", refuseWrites: true });
    const guard = guardOf(options);
    assert.include(options.hooks?.PreToolUse?.at(-1)?.matcher, "Edit");
    for (const [name, input] of [
      ["Edit", { file_path: "/workspace/a.ts" }],
      ["Write", { file_path: "/workspace/a.ts" }],
      ["MultiEdit", { file_path: "/workspace/a.ts" }],
      ["NotebookEdit", { notebook_path: "/workspace/a.ipynb" }],
      ["Bash", { command: "git commit -am x" }],
    ] as const) {
      const output = await tool(guard, name, input);
      assert.equal(decision(output), "deny", name);
      assert.include(
        (output as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
          .permissionDecisionReason,
        ClaudeAgentProfile.WRITE_REFUSED,
      );
    }
    for (const [name, input] of [
      ["Bash", { command: "git diff main...HEAD" }],
      ["Bash", { command: "vp test run x" }],
      ["Read", { file_path: "/workspace/a.ts" }],
    ] as const)
      assert.equal(decision(await tool(guard, name, input)), "allow", name);
  });

  it("refuses every push and forge write when the profile keeps the work local", async () => {
    const options = optionsWith({ instructions: "", refuseMerges: true, refusePublish: true });
    const guard = guardOf(options);
    for (const command of [
      "git push",
      "git push origin factory/wo-1000001-a1",
      "git -C /work/x push -u origin HEAD",
      'sh -c "git push --force"',
      "git -c alias.p=push p",
      "gh pr create --fill",
      "gh pr comment 3 --body hi",
      "gh api -X POST repos/o/r/pulls",
      "glab mr create",
    ]) {
      const output = await tool(guard, "Bash", { command });
      assert.equal(decision(output), "deny", command);
      assert.include(
        (output as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput
          .permissionDecisionReason,
        ClaudeAgentProfile.PUBLISH_REFUSED,
      );
    }
    for (const command of ["git commit -am fix", "git log --oneline", "gh pr view 3", "vp test"])
      assert.equal(decision(await tool(guard, "Bash", { command })), "allow", command);
  });

  it("adds no publish guard to a profile that does not ask for one", () => {
    assert.isFalse(ClaudeAgentProfile.isPublishCommand("git status"));
    const options = optionsWith({ instructions: "", refuseMerges: true });
    assert.equal(options.hooks?.PreToolUse?.length, 2);
  });

  it("keeps the merge guard beside the write guard", () => {
    const options = optionsWith({ instructions: "", refuseMerges: true, refuseWrites: true });
    const matchers = options.hooks?.PreToolUse?.map((entry) => entry.matcher) ?? [];
    assert.include(matchers, "Bash|Monitor|PowerShell");
    assert.include(matchers, "Edit|Write|MultiEdit|NotebookEdit|Bash|Monitor|PowerShell");
  });

  it("adds no merge guard to a profile that does not ask for one", () => {
    const options = optionsWith({ instructions: "" });
    assert.notInclude(options.hooks?.PreToolUse?.map((matcher) => matcher.matcher) ?? [], "Bash");
  });

  it("takes a helper's removed tools away from its subagent", () => {
    const options = optionsWith({
      instructions: "",
      helpers: {
        researcher: { description: "Finds things", prompt: "Find", deniedTools: ["Edit"] },
      },
    });
    assert.include(options.agents?.researcher?.disallowedTools ?? [], "Edit");
  });
});
