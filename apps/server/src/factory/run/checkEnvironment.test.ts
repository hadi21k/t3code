import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessLauncher from "../../process/ProcessLauncher.ts";
import * as ProcessRunner from "../../processRunner.ts";

const layer = ProcessRunner.layer.pipe(
  Layer.provide(ProcessLauncher.layerServer),
  Layer.provide(NodeServices.layer),
);

const withSecret = Effect.acquireRelease(
  Effect.sync(() => {
    process.env.T3CODE_CHECK_ENV_TEST_SECRET = "s3cret";
  }),
  () =>
    Effect.sync(() => {
      delete process.env.T3CODE_CHECK_ENV_TEST_SECRET;
    }),
);

describe("check command environment", () => {
  // Check commands come from the repository: they get the filtered environment, never the server's.
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "a command run without extending sees none of the server's variables",
    () =>
      Effect.gen(function* () {
        yield* withSecret;
        const runner = yield* ProcessRunner.ProcessRunner;
        const script = 'echo "[$T3CODE_CHECK_ENV_TEST_SECRET]"';
        const extended = yield* runner.run({
          command: "sh",
          args: ["-c", script],
          env: { PATH: process.env.PATH },
        });
        assert.equal(extended.stdout.trim(), "[s3cret]");
        const alone = yield* runner.run({
          command: "sh",
          args: ["-c", script],
          env: { PATH: process.env.PATH },
          extendEnv: false,
        });
        assert.equal(alone.stdout.trim(), "[]");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
