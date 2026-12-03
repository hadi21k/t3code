import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";

export class FactoryFileStoreError extends Schema.TaggedError<FactoryFileStoreError>()(
  "FactoryFileStoreError",
  { key: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `The factory could not keep ${this.key}: ${this.detail}`;
  }
}

/**
 * Where the factory keeps files for good (D40): session archives now, evidence later. Keys are
 * relative paths such as `tasks/<task>/sessions/<id>.jsonl`; nothing is ever deleted.
 */
export class FactoryFileStore extends Context.Service<
  FactoryFileStore,
  {
    /** Writes the file under `key`, replacing an earlier copy; returns where it is kept. */
    readonly put: (key: string, bytes: Uint8Array) => Effect.Effect<string, FactoryFileStoreError>;
    /** The directory on the data volume the store writes under, for its free space. */
    readonly volume: string;
  }
>()("t3/factory/record/FactoryFileStore") {}

const SAFE_KEY = /^(?!.*\.\.)[\w.-]+(?:\/[\w.-]+)*$/;

/** The server's data volume, under its state directory. */
export const layer = Layer.effect(
  FactoryFileStore,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.join(config.stateDir, "factory", "files");
    return FactoryFileStore.of({
      volume: config.stateDir,
      put: Effect.fn("FactoryFileStore.put")(function* (key, bytes) {
        if (!SAFE_KEY.test(key)) {
          return yield* new FactoryFileStoreError({ key, detail: "not a plain relative path" });
        }
        const target = path.join(root, key);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true }).pipe(
          Effect.andThen(fileSystem.writeFile(target, bytes)),
          Effect.mapError((cause) => new FactoryFileStoreError({ key, detail: cause.message })),
        );
        return target;
      }),
    });
  }),
);
