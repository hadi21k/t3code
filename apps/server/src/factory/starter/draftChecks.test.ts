import { describe, expect, it } from "vite-plus/test";

import { draftChecks, inDocker, type ProjectFacts, runnableOn } from "./draftChecks.ts";

const facts = (
  files: Record<string, string>,
  folders: ReadonlyArray<string> = [],
): ProjectFacts => ({
  rootNames: new Set([...Object.keys(files).map((file) => file.split("/")[0]!), ...folders]),
  texts: new Map(Object.entries(files)),
});

const workflow = (setup: string, runs: ReadonlyArray<string>, extra = "") =>
  [
    "name: CI",
    "on: [push, pull_request]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    extra,
    "    steps:",
    "      - uses: actions/checkout@v4",
    setup,
    ...runs.map((run) => `      - run: ${run}`),
  ]
    .filter((line) => line.length > 0)
    .join("\n");

describe("checks drafted from a project's own files", () => {
  it.each([
    {
      stack: "Go",
      files: {
        "go.mod": "module example.com/app\n\ngo 1.22\n",
        ".github/workflows/ci.yml": workflow(
          "      - uses: actions/setup-go@v5\n        with:\n          go-version: '1.22'",
          ["go vet ./...", "go test ./..."],
        ),
      },
      run: "go vet ./... && go test ./...",
      tool: "go",
      image: "golang:1.22",
    },
    {
      stack: "Python",
      files: {
        "pyproject.toml": '[project]\nname = "calc"\n',
        ".github/workflows/ci.yml": workflow(
          '      - uses: actions/setup-python@v5\n        with:\n          python-version: "3.12"',
          ['pip install -e ".[test]"', "pytest -q"],
        ),
      },
      run: 'pip install -e ".[test]" && pytest -q',
      tool: "python3",
      image: "python:3.12",
    },
    {
      stack: "Rust",
      files: {
        "Cargo.toml": '[package]\nname = "app"\n',
        ".github/workflows/ci.yml": workflow("", ["cargo build --locked", "cargo test --locked"]),
      },
      run: "cargo build --locked && cargo test --locked",
      tool: "cargo",
      image: "rust:1",
    },
    {
      stack: ".NET",
      files: {
        "App.sln": "",
        ".github/workflows/ci.yml": workflow(
          "      - uses: actions/setup-dotnet@v4\n        with:\n          dotnet-version: 8.0.x",
          ["dotnet restore", "dotnet build --no-restore", "dotnet test --no-build"],
        ),
      },
      run: "dotnet restore && dotnet build --no-restore && dotnet test --no-build",
      tool: "dotnet",
      image: "mcr.microsoft.com/dotnet/sdk:8.0",
    },
    {
      stack: "Java",
      files: {
        "pom.xml": "<project/>",
        ".github/workflows/ci.yml": workflow(
          "      - uses: actions/setup-java@v4\n        with:\n          java-version: '21'\n          distribution: temurin",
          ["mvn -B verify"],
        ),
      },
      run: "mvn -B verify",
      tool: "mvn",
      image: "maven:3-eclipse-temurin-21",
    },
  ])("$stack: one check per CI job, with its source and image", ({ files, run, tool, image }) => {
    expect(draftChecks(facts(files))).toEqual([
      {
        name: "test",
        run,
        timeout: "30 minutes",
        source: 'From the CI workflow "CI", job "test"',
        tool,
        image,
      },
    ]);
  });

  it("takes a matrix's first version and leaves out steps that publish or need GitHub", () => {
    const checks = draftChecks(
      facts({
        ".github/workflows/ci.yml": workflow(
          "      - uses: actions/setup-python@v5\n        with:\n          python-version: ${{ matrix.python }}",
          [
            "pip install -r requirements.txt",
            "pytest",
            "twine upload dist/*",
            "docker build -t app . && docker push app",
            "echo ${{ secrets.TOKEN }}",
          ],
          "    strategy:\n      matrix:\n        python: ['3.11', '3.12']",
        ),
      }),
    );
    expect(checks.map((check) => [check.run, check.image])).toEqual([
      ["pip install -r requirements.txt && pytest", "python:3.11"],
    ]);
  });

  it("stops a multi-line step at its first failing line, as CI does", () => {
    const checks = draftChecks(
      facts({
        ".github/workflows/ci.yml":
          "on: push\njobs:\n  test:\n    steps:\n      - run: |\n          go vet ./...\n          go test ./...\n",
      }),
    );
    expect(checks.map((check) => check.run)).toEqual(["(set -e\ngo vet ./...\ngo test ./...)"]);
  });

  it("skips workflows that only release, and jobs that deploy", () => {
    const checks = draftChecks(
      facts({
        ".github/workflows/release.yml":
          "on:\n  release:\n    types: [published]\njobs:\n  test:\n    steps:\n      - run: go test ./...\n",
        ".github/workflows/ci.yml":
          "on: push\njobs:\n  deploy:\n    steps:\n      - run: go build ./...\n  unit:\n    steps:\n      - run: go test ./...\n",
      }),
    );
    expect(checks.map((check) => `${check.name}: ${check.run}`)).toEqual(["unit: go test ./..."]);
  });

  it("falls back to the build files when there is no CI, one check per stack", () => {
    const checks = draftChecks(
      facts(
        {
          "go.mod": "module x\n\ngo 1.21\n",
          "Cargo.toml": "[package]\n",
          "Cargo.lock": "",
          "pyproject.toml":
            '[project]\nrequires-python = ">=3.11"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
          "pom.xml": "<maven.compiler.release>17</maven.compiler.release>",
          Gemfile: "gem 'rspec'",
          "composer.json": '{"scripts": {"test": "phpunit"}}',
        },
        [],
      ),
    );
    expect(checks.map((check) => [check.name, check.run, check.image, check.source])).toEqual([
      ["go", "go vet ./... && go test ./...", "golang:1.21", "From go.mod"],
      ["rust", "cargo build --locked && cargo test --locked", "rust:1", "From Cargo.toml"],
      [
        "python",
        'pip install -e ".[test]" && python -m pytest -q',
        "python:3.11",
        "From pyproject.toml",
      ],
      ["maven", "mvn -B verify", "maven:3-eclipse-temurin-17", "From pom.xml"],
      ["ruby", "bundle install && bundle exec rspec", "ruby:3.3", "From Gemfile"],
      [
        "php",
        "composer install --no-interaction && composer test",
        "composer:2",
        "From composer.json",
      ],
    ]);
  });

  it("reads a GitLab CI job and its image", () => {
    const checks = draftChecks(
      facts({
        ".gitlab-ci.yml":
          "image: golang:1.23\nstages: [test, deploy]\nunit:\n  stage: test\n  script:\n    - go test ./...\nship:\n  stage: deploy\n  script:\n    - ./deploy.sh\n",
      }),
    );
    expect(checks).toEqual([
      {
        name: "unit",
        run: "go test ./...",
        timeout: "30 minutes",
        source: 'From the GitLab CI job "unit"',
        tool: "go",
        image: "golang:1.23",
      },
    ]);
  });

  it("uses a Makefile's test target only when nothing else names a check", () => {
    expect(
      draftChecks(facts({ Makefile: "build:\n\tcc main.c\ntest: build\n\t./run-tests\n" })),
    ).toEqual([
      {
        name: "make-test",
        run: "make test",
        timeout: "30 minutes",
        source: "From the Makefile's test target",
        tool: "make",
        image: null,
      },
    ]);
  });

  it("drafts nothing for a project with no CI and no build file", () => {
    expect(draftChecks(facts({ "README.md": "# Notes" }))).toEqual([]);
  });
});

describe("running a check where its tool is missing", () => {
  const check = {
    name: "test",
    run: "go test ./...",
    timeout: "30 minutes",
    source: "From go.mod",
    tool: "go",
    image: "golang:1.22",
  };

  it("runs it as written when the instance has the tool and no Docker, or it names no image", () => {
    expect(runnableOn(check, { tools: new Set(["go"]), docker: false })).toEqual({
      run: "go test ./...",
      inDocker: false,
    });
    expect(runnableOn({ ...check, image: null }, { tools: new Set(["go"]), docker: true })).toEqual(
      {
        run: "go test ./...",
        inDocker: false,
      },
    );
  });

  it("prefers the image the project's CI pins over the instance's own tool", () => {
    expect(runnableOn(check, { tools: new Set(["go"]), docker: true })?.inDocker).toBe(true);
  });

  it("runs it in the tool's image, giving the files back to the instance's user", () => {
    const runnable = runnableOn(check, { tools: new Set(), docker: true });
    expect(runnable).toEqual({ run: inDocker("golang:1.22", "go test ./..."), inDocker: true });
    expect(runnable?.run).toContain(`-v "$PWD:$PWD" -w "$PWD" 'golang:1.22' sh -c`);
    expect(runnable?.run).toContain('chown -R "$FACTORY_OWNER" "$PWD"');
  });

  it("cannot run it with neither the tool nor Docker", () => {
    expect(runnableOn(check, { tools: new Set(), docker: false })).toBeNull();
  });
});
