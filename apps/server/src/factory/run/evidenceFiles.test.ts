import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { evidenceNameOf, readEvidenceFile } from "./evidenceFiles.ts";

it.effect("keeps only regular files inside the evidence folder, never a link out of it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-evidence-" });
    const folder = path.join(home, "evidence");
    yield* fileSystem.makeDirectory(path.join(folder, "nested"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(home, "secret.txt"), "the server's secret");
    yield* fileSystem.writeFileString(path.join(folder, "shot.png"), "png");
    yield* fileSystem.symlink(path.join(home, "secret.txt"), path.join(folder, "leak.png"));
    const read = (listed: string) =>
      readEvidenceFile(folder, listed).pipe(
        Effect.map((bytes) => Option.map(bytes, (value) => new TextDecoder().decode(value))),
      );
    assert.deepStrictEqual(
      [
        yield* read("shot.png"),
        yield* read("../evidence/shot.png"),
        yield* read("leak.png"),
        yield* read("nested"),
        yield* read("missing.png"),
      ],
      [Option.some("png"), Option.some("png"), Option.none(), Option.none(), Option.none()],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("names kept files plainly, once each, whatever the agent called them", () => {
  const taken = new Set(["check.md", "login-page.png"]);
  assert.deepStrictEqual(
    [
      evidenceNameOf("login page.png", 0, taken),
      evidenceNameOf("shot..png", 1, taken),
      evidenceNameOf("../../etc/passwd", 2, taken),
      evidenceNameOf("..", 3, taken),
      evidenceNameOf("check.md", 4, taken),
    ],
    ["2-login-page.png", "shot.png", "passwd", "file-3", "2-check.md"],
  );
});
