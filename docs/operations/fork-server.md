# Running a server instance

A server instance is this fork's server running in a container on a machine you own: you add projects to it, chat with any provider signed in there, and later run the Software Factory on it. Laptops and phones only connect to it, privately. Nothing is built on the server and no code is copied from a laptop: the server pulls an image that CI built from a commit of `main`.

## The image

[`fork-server-image.yml`](../../.github/workflows/fork-server-image.yml) builds [`packaging/server/Dockerfile`](../../packaging/server/Dockerfile) on every push to `main` and pushes it to `ghcr.io/hadi21k/t3code-server` with two tags:

- `sha-<commit>`: one per commit, with the full 40-character commit hash (`git rev-parse <commit>`). Run these.
- `main`: the newest build, for trying things. A server should not follow it, so a broken build never reaches running work.

The package is public, like this repository, so the server pulls it without signing in. It carries T3 Code's name and logos and the Claude Code and Codex CLIs; to keep it to yourself, set it to Private under the package's settings on GitHub. The server then pulls it with a token that can only read packages (`read:packages`):

```sh
docker login ghcr.io -u <github-user>   # only for a private package; paste the read-only token
```

The image is built for `linux/amd64` only, so the server needs an x86-64 machine. The same build runs locally: `docker build -f packaging/server/Dockerfile -t t3code-server .`

Updates from inside the instance are off: `t3 update`, self-update from the app and `t3 service install` look for this fork's GitHub releases, and the fork publishes none, so they report that no release was found. Move to a new image instead (below).

## The data volume

Everything the instance keeps is on one volume mounted at `/data`; the image holds none of it.

| Path                       | Holds                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/data/t3` (`T3CODE_HOME`) | `userdata/statev2.sqlite` (the database), `userdata/settings.json`, `userdata/secrets`, `userdata/logs`, `worktrees/` |
| `/data/home` (`HOME`)      | Provider logins (`.claude`, `.codex`), Git and SSH config for the projects' remotes                                   |
| `/data/projects`           | The project clones                                                                                                    |

The container runs as the unprivileged `node` user and mounts nothing else from the machine, apart from the socket of its own Docker engine (below).

## First start

The instance runs as two containers: `t3code`, the server, and `t3code-docker`, a Docker engine of its own, so agents and project checks can run `docker` and `docker compose` without reaching the machine's Docker. The server shares the engine container's network, so a port a project's container publishes answers on `localhost` inside the server, as on a laptop.

```sh
docker network create t3code-net
docker volume create t3code-data
docker run -d --name t3code-docker --restart unless-stopped --privileged \
  --network t3code-net \
  -p 127.0.0.1:3773:3773 \
  -v t3code-docker-lib:/var/lib/docker \
  -v t3code-docker-run:/var/run/t3-docker \
  -v t3code-data:/data \
  docker:29.8.1-dind dockerd --host unix:///var/run/t3-docker/docker.sock --group 1000
docker run -d --name t3code --restart unless-stopped \
  --network container:t3code-docker \
  -v t3code-data:/data \
  -v t3code-docker-run:/var/run/t3-docker \
  -e T3CODE_FACTORY_TASK_IMAGE=ghcr.io/hadi21k/t3code-server:sha-<commit> \
  ghcr.io/hadi21k/t3code-server:sha-<commit>
```

- `-p 127.0.0.1:3773:3773` sits on the engine container, since the server uses its network. It publishes the port on the machine's loopback only. Never publish it on `0.0.0.0` or a public address. Use Docker Engine 28 or later: older engines let other hosts on the same network route to ports published on loopback ([Docker Engine v28 networking changes](https://www.docker.com/blog/docker-engine-28-hardening-container-networking-by-default/)).
- The engine listens only on its socket, readable by the server's user (group 1000). The command starts with `dockerd` so the image's entrypoint adds no TCP listener; `docker exec t3code-docker netstat -ltn` lists no port 2375 or 2376.
- The engine mounts the same `t3code-data` volume at `/data`, so a project's `docker run -v /data/projects/<name>:...` or a Compose bind mount finds the same files the server sees.
- Its images, containers and build cache live on `t3code-docker-lib`, which holds nothing the instance needs: removing it only costs pulling and building again.
- If `t3code-docker` is restarted on its own, restart `t3code` after it, since the server joined the engine's network when it started.

**What the engine can do.** It runs `--privileged`, which Docker inside a container requires. Anyone who can run `docker` on the instance, including its agents, can start a privileged container and through it act as root on the machine. The server's own container stays unprivileged, and the engine sees none of the machine's other containers, but the instance is only as contained as the machine it runs on: give it a machine of its own, or one whose other work you accept it could reach.

To run without Docker, start only `t3code`, with `-p 127.0.0.1:3773:3773` in place of `--network container:t3code-docker` and without the socket volume; `docker` commands then report that no engine answers.

On a new volume the instance starts sealed (Settings → Labs → **This instance is sealed** is on). Keep it on only while the container holds nothing but its own projects and the credentials they need.

## Tools in the image

The image is a full workstation for the projects it builds and tests: the full Debian Node image (compilers, make, python3, headers), archive, PDF, image and media tools, database clients (PostgreSQL, MySQL, SQLite, Redis), Python packaging, jq, and every system library and font a Chromium browser needs (Playwright's own list). A project's install or tests should not stop on a missing system package. For anything beyond that set, the `node` user has `sudo` without a password, so an agent installs it inside the container; such an install lasts until the next image, so add a package every project needs to the Dockerfile instead.

## Browser

The image carries the libraries and fonts T3's browser needs, which `t3 browser setup` would install on a host; the browser itself downloads to `/data/t3/tools` on first use. Chrome's own sandbox needs user namespaces that container runtimes and hardened hosts block, so the image sets `T3CODE_SERVER_BROWSER_SANDBOX=0` and the unprivileged server container is the browser's sandbox. `docker exec t3code t3 browser setup` still reports the host's sandbox block and asks for root; the server's browser does not need it with that setting, and the command's report of missing libraries or fonts is the part that matters.

## Reaching it privately

Pick one:

- **SSH tunnel** from the laptop: `ssh -N -L 3773:127.0.0.1:3773 <server>`, then the server is at `http://127.0.0.1:3773` on the laptop.
- **Tailscale** on the server machine: `tailscale serve --bg 3773` serves it over HTTPS to your tailnet only. Never use `tailscale funnel`, which makes it public.

Then pair a client:

```sh
docker exec t3code t3 pair
```

Keep the token from the printed URL (the part after `#token=`) and open it at the address the laptop uses: `http://127.0.0.1:3773/pair#token=<token>` through the SSH tunnel, or `https://<server's tailnet name>/pair#token=<token>` (no port) with Tailscale. Or add the server in the laptop app under Settings → Environments. T3 Connect stays off: this fork's builds carry no relay settings.

Check that nothing answers from outside: on the server, `ss -ltn` shows the port only on `127.0.0.1`, and from a machine outside the private network a scan of the server's public address finds no open port.

## Projects and providers

Projects are cloned on the server, never copied from a laptop:

```sh
docker exec -it t3code git clone <repository-url> /data/projects/<name>
docker exec t3code t3 project add /data/projects/<name>
```

Give the container only the Git access those repositories need: a deploy key in `/data/home/.ssh` for cloning and pushing, and for pull requests a fine-grained GitHub token limited to those repositories, signed in with the GitHub CLI (its login stays on the volume):

```sh
docker exec -it t3code gh auth login
```

Sign in to providers on the server; the logins stay on the volume:

```sh
docker exec -it t3code claude auth login
docker exec -it t3code codex login --device-auth
```

The image ships the Claude Code, Codex and GitHub CLIs. Their versions are fixed by the image (build arguments in the Dockerfile), so they update with a new image, not from the app.

## Run limit

Settings → Labs → **Factory tasks at once** is how many factory tasks run at the same time on this server, across all its projects (default 1, up to 16). Raise it after watching one run's CPU and memory.

Settings → Labs → **Factory commit author** is the name and email on the factory's commits. Left empty, the first task fills it from the GitHub sign-in; with no sign-in either, commits use git's own identity on the server, or a placeholder author when git has none, so a task never stops over it.

## Factory task containers

On a sealed instance each factory task runs in a container of its own, started in the instance's Docker engine from the image `T3CODE_FACTORY_TASK_IMAGE` names: the same image and tag as the server, so a task has the same tools. The first task on a new engine pulls it, which takes a few minutes.

- **What a task's container holds.** That task's worktree; the project's git objects and refs, where its commits go (the store's config, hooks and other worktrees' folders read-only); a folder of the task's own; a home of its own with copies of the git, GitHub and SSH settings from `/data/home`; the shared Claude folder, for the sign-in and the sessions the server resumes, with its `settings.json` read-only; and its skills and files read-only. Nothing else of `/data`: not another task's worktree, not the database. Its stage agents (Claude, run as a program), its coordinator and its checks run inside it; a stage set to another provider is stopped with a reason instead of running outside.
- **Docker inside a task.** A task reaches the engine through a socket of its own that offers what builds, tests and Compose use and refuses the rest: privileged containers, host namespaces, devices, kernel settings, mounts outside the task's worktree and folder, and acting on containers, volumes, networks or execs another task made.
- **Seeing them.** `docker exec t3code docker ps --filter label=t3code.factory.task` lists them, named `t3-factory-<task>`. A container stops while its task waits on you or on its pull request, starts again for the next stage, and is removed when the task's run ends. After a server restart, a task resumes in its container as its run resumes.
- **Size.** Each container may use 4096 MB of memory and 2 CPUs by default. Change `factoryTaskMemoryMb` and `factoryTaskCpus` in `/data/t3/userdata/settings.json`; a container takes new limits when it is next made, at its task's next run.
- **Restarting the engine** stops every task container and drops their network rules; both come back when each task's next stage starts.

## Outbound traffic

A task's container reaches the internet only through a proxy in the server, which records every address per task and stage; the list shows on the task page under Activity. Connections that do not go through the proxy are refused, apart from DNS to the configured resolvers and the server's own `localhost`. Containers a task starts through Docker, and the engine's own image pulls and builds, reach out directly and are not listed.

Settings → Labs → **Only allowed addresses** (off by default) lets tasks reach only the addresses in **Allowed addresses**, one per line: a host (`registry.npmjs.org`), a domain and every name under it (`*.github.com`), either with `:port` to allow only that port. Refused attempts are listed on the task too. Build the list from what the tasks' pages show before turning it on.

## Pull request comments

The factory acts only on pull request comments from people with write access to the repository, as GitHub reports it for the instance's GitHub login. Anyone else's comment shows in the task's activity and is never sent to an agent.

## Factory setups

Each project's factory setup (agents, workflow, checks, skills) is kept in the server's database, on the volume, with every version. A project whose repository has a `.factory/` folder gets that folder as its first version the first time the factory reads the project; after that the folder is never read, so editing or removing it changes nothing on the server. Change a setup on the project's Setup page; its History section shows each version, returns to an earlier one, and exports or imports a whole setup as one file, for a backup or to move it to another project or server.

A project with no setup gets a starter from its Setup page, drafted from what the project says about itself, in any language: its CI workflows (GitHub Actions or GitLab CI), its build and test files, its Makefile and its guides. A Claude Haiku agent reads them and drafts the checks, and the server tries each check once on the project's default branch before offering it, so the starter only offers checks that pass there; each shows where it came from. On a sealed instance the checks are tried as drafted; on any other instance Setup first lists the exact commands, and they run only after you choose Try them (Save without trying stores them untried, and every task then asks before it runs them). A check runs with the server's own tool when it has one; when the server lacks the tool, or that run fails, and the server has Docker, it runs in the tool's official Docker image at the version the project's CI asks for, with the project mounted at its own path, so nothing is installed into the project. On a server that is not sealed both texts are shown before either runs. Drafting takes a few minutes and pulls those images on first use. A project with no CI and no build files gets a setup with no check stage, and Setup says so; checks the project names that fail on its default branch are listed there instead of being offered. A JavaScript project keeps the checks its package.json scripts name.

Each project also keeps what its agents learn for the agents after it: how to build and test it, traps a stage hit, facts the owner gave. Every stage of every task receives the project's entries at its start; a stage, passing or failing, and the fixer save new ones with their result, and an entry saved again under the same topic replaces the old one. Only that project's stages ever see them. The Project knowledge section of Setup shows, edits and removes them. They are kept beside the setup, not in its versions, so saving one never makes a new version; an exported setup carries them, and importing it merges them into the project's entries by topic. A brief carries the newest entries in full and shortens the older ones, so a long-lived project's prompts stay small; past 200 entries, the ones confirmed longest ago are removed and the task's activity names them.

## Factory tools

Each project has its own Tool Room: the tools its factory agents may use beyond what the image has (the tracker, a wiki, logs and metrics, a database, an internal API), in the Tool Room section of its Settings → Factory page. A tool is added to one project and exists only there. Each tool says what it does, whether it can change anything, whether it reaches production and which systems it reaches. An MCP tool carries its own server (a command line or an address), which only that project's factory stages start; T3 Code's MCP servers for ordinary chats are not touched. A command-line tool names a command on the server (install it in the image or with `sudo`); an internal API names its address. Keys are kept in `userdata/secrets` under the project, never in `settings.json`, the setup, a stage's brief or the record, and reach only that project's stages given the tool. On a sealed instance a stage runs in its task's container, so a tool's command or MCP server command must be in the image (or installed with `sudo`), and with **Only allowed addresses** on, a tool's address must be on the list.

A read-only tool reaches every agent of the project; one that can change things reaches only the agents it is granted to (Grant on its row), and the others see it listed as granted elsewhere, without its server or keys (a command-line tool or internal API that can change things must have a secret key for this reason, and two tools may not use the same key name). An exported setup carries the project's tools without their keys' values, so put credentials in keys, never in a command line or address. An import checks each tool as the dialog does, keeps keys the project already stores for a tool of the same name, and lists the keys left to set in the Tool Room. Helpers an agent launches work with that agent's tools, so grant a tool to the agent that runs the stage. A tool that reaches production is read-only by rule: give it keys that cannot write, since a change to production stays the owner's. Each stage's note lists its tools by name and one line, and Claude loads a tool's full description only when the agent searches for it.

## Verifier and evidence

The first stage of a task classifies it as a bug, feature, refactor, docs or config change with an initial risk and a one-line reason, shown in the task's details; change the type there at any time, and no stage replaces your choice. A workflow's agent stage with `verify: before` or `verify: after` is a verifier: it starts a fresh thread with the task, its criteria, the commit and the project's knowledge, never another stage's result, and runs the change as its user meets it. Before the change it saves a check and runs it: a bug it cannot reproduce ends the task as **Could not reproduce**, and a feature or refactor whose check already passes ends as **Already works**, each with its evidence; Resume runs the task again under the type it has then. A docs or config task skips that run. After the change the same saved check runs on the new commit, and a criterion it sees failing sends the work back, whatever the verifier says of itself. A verdict with no file behind it counts as not verified. Starters made since include both stages; an older setup gains them by adding the stages and an agent for them on its Setup page.

The verifier writes its files outside the task's worktree, and the server keeps each on the volume under `/data/t3/userdata/factory/files/tasks/<task>/evidence/`, with one record per file naming its commit, criterion and verdict; the task page lists them by run and opens each file. Evidence counts only for its commit: before a pull request opens or takes a new push, every check and every stage that judges each criterion must have passed on the commit it carries, so any later commit (work left uncommitted included, which the server commits first) marks the older evidence out of date and sends the run back through checks, verifier and review. The pull request lists each criterion with its verdict, how it was checked and its commit, with the key screenshot uploaded to GitHub; recordings, traces and logs stay on the task page.

Each project's evidence policy, in the Evidence policy section of Settings → Factory, says what proof a kind of change needs; the verifier and the reviewer both read it. A starter offers rules fitted to what the project is: a page change needs a recording and screenshots, an endpoint change its request and response, any other change its command output or test report.

## Review, Foreman and roles

A workflow's agent stage with `review: true` reviews the whole run, not only the diff. It starts a fresh thread whose brief holds every stage and try with its decisions, tool calls and commits, the checks' output and where their full logs are, the evidence with its commits, the waits, the evidence policy and the diff against the base. It follows no checklist and may run anything in the task's container (the tests, the app, the verifier's saved check, read-only queries); what it saves of what it ran is kept as evidence. It may not edit files or change the repository's history: edit tools and commands such as commit, checkout, reset, stash or push are refused, and a review that still changes the work is set aside, its changes undone, and it reviews again. It returns a verdict per criterion, findings with severity, category, file and line, findings about how the work was done, the evidence it found missing, and its own risk rating with reasons. These show in the Review section of the task page and in the pull request, and stay in the run record for later analysis.

Where the work goes after a review follows its cause: a defect or a failed criterion goes back to the builder, missing or weak evidence to the verifier on the same commit. Once the verifier's tries (the review stage's retries) are spent, the criteria still unproven go to the pull request as **Not verified**, and the decision is listed under "Decisions made". The review's model follows the task's risk: `review.models` in `factory.yaml` names one for `low`, `medium` and `high` (edited in the Review section of Settings → Factory); a risk left out uses the reviewer agent's own model, an owner override of the reviewer's model wins, and a task not rated yet is reviewed as high risk. The task page shows which model reviewed it.

The coordinator is the Foreman: after every event it reads the whole run record (every stage and try, findings, evidence per criterion and commit, proof on the head commit, budgets left, waits) and may run any stage in any order, again included. The engine holds the rules whatever it chooses: a pull request opens or takes a push only after every check, verification and review stage passed on its exact commit, a stage behind a gate waits until the owner approved that gate (running a stage in front of it again asks again), and retry budgets and the owner-only questions hold. Refused choices show in the task's Activity with the rule that refused them.

Starters made since have six roles, each agent file holding only its role while the engine writes the workflow and its rules into every brief: the Foreman, the Planner (with the researcher helper), the Builder (with its fixer), the Verifier, the Reviewer and the Analyst, which is defined but not yet scheduled. A project's stored setup is never rewritten: an older setup keeps running as it is, and adopts the review by setting `review: true` on its review stage (and taking it out of plan mode) and adding `review.models`, on its Setup page, which saves a new setup version.

## Objectives

An objective is a whole piece of work given to a project's factory: a goal, its acceptance criteria, and the tasks it is broken into. Create one with **New objective** on the board. The project's Planner (the agent named `planner`, else the agent of the workflow's plan-mode stage) reads the repository and breaks it into tasks of one pull request each, with their criteria, the tasks each waits on, and milestones in order. It only reads, and runs as its own run on the server, so a restart in the middle of it carries on.

- **Checkpoints.** Settings → Factory → **Objectives** has two switches, both on by default: **Approve the breakdown** (the breakdown waits on the objective's page, where you edit, add or remove tasks, send it back to the Planner with a note, or approve it) and **Review each milestone** (once a milestone's tasks are merged the objective stops with a short demo: each task's summary, pull request, verdicts and evidence; **Go on** starts the next milestone, **Adjust** sends the work left back to the Planner with your note and its new breakdown replaces the tasks that had not started). Turning one off lets the factory go on alone at that point. Stops only you can answer happen either way.
- **Scheduling.** The tasks land in Backlog. A task moves to Ready by itself once every task it waits on has merged (and, with milestone reviews on, once the earlier milestones were reviewed); Ready tasks then start within the run limit, in parallel when they do not wait on each other. An objective's task cannot be moved by hand, nor restored once archived. An archived task never merges, so the tasks that wait on it stay in Backlog and say so; **Adjust** on the objective's page re-plans the work left with your note, and its new breakdown replaces the tasks that had not started.
- **Pull requests.** Each task opens its own pull request into the branch the project's checkout was on when the objective was created, so they open in dependency order. A task that waits on others starts from that branch as its remote has it (fetched when the task starts), so it holds their merged work however the forge merged it; with no remote, it merges their branches instead.
- **Shared context.** Every stage of an objective's task first reads the objective's goal and criteria, the decisions any of its tasks recorded, and a short summary of each finished task (written once, when its pull request merged). Agent files never need to repeat it.
- **Stopping.** **Stop objective** archives its tasks that have not started; tasks already running finish on their own.

Objectives, their tasks and checkpoints are rows in the database like the runs, so a server restart picks each up where it was. `factory_view_objectives` lists each objective with its state and how many of its tasks merged.

## Merge levels

Each project has a merge level, in the Merging section of its Settings → Factory page. Every project starts at level 1, and only you change it there; each change is a new setup version in History. The level is read again at every look at an open pull request, so lowering it holds at once, also for pull requests already open.

- **Level 1, you merge.** The factory opens the pull request and follows its review, and nothing else.
- **Level 2, the factory recommends.** At each look the factory checks every condition below on the pull request's head commit, and shows the result in a Merging section on the task page and in the pull request's description. **Merge** on the task page merges it through T3 Code's own merge action, with the merge method T3 Code's pull request page would use, refused if the head moved since the report; when a condition is not met it asks first.
- **Level 3, the factory merges.** The engine merges, pinned to the commit it checked and by the merge method set for the project in T3 Code (else the repository's first allowed one), only when every condition holds: the repository's CI passed on the head commit (a repository with no CI never qualifies, nor does a change to the CI's own definition files, such as `.github/workflows/`); the checks, the verification and the review passed on that exact commit, which is the one the factory pushed; the review found no missing evidence and every criterion passed; the review found nothing of high severity; the reviewer rated the change at a risk you allowed (the three switches under the level; none is on by default, so level 3 merges nothing until you turn one on); and GitHub reports that the branch's own rules let it merge (not blocked, behind, conflicting or a draft), read again at the moment of the merge, so a login with admin rights never merges past them. On another host the rules cannot be read, so level 3 never merges there. A merge the repository does not accept is noted once in Activity and tried again at the next look; one a merge queue takes counts as the factory's when it lands, and is asked for again if it is still open a few looks later. A level set in a repository's own factory folder is not taken in when the factory first reads the project: only you raise it. You can still merge any of its pull requests yourself with **Merge now** on the task page.

No stage ever gets a tool to merge: the merge is the engine's step, and a stage's attempt is refused and shown in Activity.

**After a merge at level 2 or 3**, the task shows "Merged · watching the base branch" in In review while the factory waits for the base branch's CI on the merge commit, then runs the project's checks on that commit; a check that already failed on the base before the task does not count. A watch that cannot read the CI, or a check that could not run there or ran out of time, leaves the base unconfirmed: Activity and the task page say which, and nothing is reverted on it. Cancelling the task meanwhile only ends the watch: the task stays done as merged, and its page says the watch was stopped. A revert a merge queue takes is not counted as broken while it waits there. When either fails after a merge the factory made, it opens GitHub's revert of the pull request, saying why in its description, merges it under the same branch rules, says why in Activity and on the task page, and puts the task back in Ready, where its next attempt's brief says what broke. If the rules do not let it merge the revert, or the revert cannot be opened, the task stays done marked "Merged · base branch broken" and the revert waits for you. After a merge you made, it opens the revert and leaves it for you. The board's Reports page shows each project's record in the window: how often the factory's "ready" matched your decision to merge or close, merges by the factory and by you, merges that broke the base branch, reverts, and the reviewer's ratings against how each pull request ended.

## Factory run record

Every factory task run is recorded in the database beside its history: each agent turn and check with its real start and end, the commits it started and ended on, its tokens and cost, and every tool call; the time spent waiting for you, for a run slot, on the pull request and on machine retries; and the findings and check results with their commits. Tokens and cost come from each turn's Claude session file under `/data/home/.claude`; Claude writes a session's cost when its process ends, a few minutes after the turn, and the server fills it in then. Cost is Claude's own figure at API prices, so it compares setups fairly on a subscription too.

Each turn's session files are copied to `/data/t3/userdata/factory/files/tasks/<task>/sessions/` and, like the record, are never deleted. The board's Reports page shows where time and cost go, why tasks stopped, the first-pass rate and the data volume's free space; watch that figure, since nothing is pruned.

To read the record directly, run `t3 factory query "<sql>"` in the container (or `node apps/server/src/bin.ts factory query --base-dir <home> "<sql>"` in a checkout). It opens the database read-only, so a write is refused. The views `factory_view_steps`, `factory_view_tool_calls`, `factory_view_waits`, `factory_view_stops`, `factory_view_evidence`, `factory_view_evidence_records`, `factory_view_outcomes`, `factory_view_runs` and `factory_view_objectives` hold the record; `factory_view_evidence_records` has one row per kept file with its commit and whether it is out of date.

## Benchmarks

The board's **Benchmarks** page compares a candidate setup with production on finished tasks. Every task whose pull request was merged becomes a case: its text, criteria, files, type and risk, the commit it started from, the setup version it ran with, and the verifier's saved check, which is the answer key no candidate run sees. Five fixed stop cases (the ways a live task once stopped for its owner) join them.

A candidate is any version from the setup's history, with another model or other instructions for any agent on top. New benchmark runs each chosen case three times under production and three times under the candidate, one run after another, each as a task of its own that the board and Reports leave out: its own worktree from the case's commit, its own task container on a sealed instance. Its pull request stays in the server's memory: nothing is pushed, no pull request opens anywhere, and every agent of the run is refused `git push` and any pull request or issue write. On a sealed instance the run's container also gets no GitHub or SSH sign-in, so a push an agent finds another way to try cannot authenticate; on an instance that is not sealed the agents run as the server's own user with its sign-ins, and the refusal is all that stands, so run benchmarks on a sealed instance. A run that would wait for you ends there, counted as a stop. It never adds to the project's knowledge, the board or its run slots, and its worktree and branch are removed once it is graded.

Each run is then graded the same way, whatever the candidate: the production setup's checks run on its last commit (a check that passes on the case's base and fails here is a regression), and a reference reviewer pinned to one model and one set of instructions runs the saved check and gives a verdict per criterion. The candidate's own verifier and reviewer never grade; how often they agreed with the grade is a measure. The comparison shows each measure as the mean of the three repeats with the lowest and highest repeat; when the two sides' ranges overlap it reads "No clear winner".

Benchmarks spend real model usage. Each has a usage cap in dollars at API prices; before each run the benchmark waits briefly for the last run's cost and stops at the cap, saying so. A run in progress is not cut short, so a benchmark can pass its cap by up to one run. The nightly sample and both caps are set once for every project in **Settings > Factory**, under **Benchmarks**; a project can override them there. With **Run a nightly sample** on, a project's three newest cases run under production every night at 03:00 server time, against the night's cap, and its page compares the night with the one before. `T3CODE_FACTORY_BENCH_NIGHTLY_EVERY` (for example `10 minutes`) replaces the nightly time with an interval, for a test server.

Stop cases run on the factory's scripted test agent (`docs/operations/fork.md`, "Proving factory runs for free"), so they measure the setup's workflow and rules, not a model; they are offered only on a server that is not sealed and has that agent registered. The record keeps benchmarks in `factory_view_bench_cases` and `factory_view_bench_attempts`, and a benchmark's tasks carry `bench_attempt_id` in the other views.

## Moving to a new image

A database migrated by a newer build may not open in an older one, so copy the volume first, with the container stopped (a copy of a running database can be inconsistent):

```sh
docker pull ghcr.io/hadi21k/t3code-server:sha-<new-commit>
docker stop t3code
docker run --rm -v t3code-data:/data -v "$PWD":/backup busybox tar czf /backup/t3code-data.tgz /data
docker rm t3code
docker run -d --name t3code --restart unless-stopped \
  --network container:t3code-docker \
  -v t3code-data:/data \
  -v t3code-docker-run:/var/run/t3-docker \
  -e T3CODE_FACTORY_TASK_IMAGE=ghcr.io/hadi21k/t3code-server:sha-<new-commit> \
  ghcr.io/hadi21k/t3code-server:sha-<new-commit>
```

The volume carries the database, settings, projects, worktrees and logs across. Runs interrupted by the restart resume as after any server restart. The engine container keeps running; containers a project started in it stay up. An instance started before it had an engine container moves to one by creating `t3code-net` and `t3code-docker` as in "First start" before the last command, once `t3code` is removed (it holds port 3773 until then).

To go back, empty the volume before restoring the copy (files the newer build wrote, such as the database's write-ahead log, must not survive next to the older database), then run the previous tag:

```sh
docker stop t3code && docker rm t3code
docker run --rm -v t3code-data:/data -v "$PWD":/backup busybox \
  sh -c 'rm -rf /data/* /data/.[!.]* && tar xzf /backup/t3code-data.tgz -C /'
docker run -d --name t3code --restart unless-stopped \
  --network container:t3code-docker \
  -v t3code-data:/data \
  -v t3code-docker-run:/var/run/t3-docker \
  -e T3CODE_FACTORY_TASK_IMAGE=ghcr.io/hadi21k/t3code-server:sha-<previous-commit> \
  ghcr.io/hadi21k/t3code-server:sha-<previous-commit>
```

A tag from before the engine container has no `docker` command; it runs the same way and simply has no Docker.

Name each copy after the tag it came from when keeping more than one.
