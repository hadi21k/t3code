import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/**
 * A file the verifier listed, read from the evidence folder it wrote (D41). The agent controls
 * that folder, so only a regular file that really lies inside it is read: a link to a server
 * file is never kept, shown or uploaded. None when there is no such file.
 */
export const readEvidenceFile = Effect.fn("FactoryEvidence.read")(function* (
  folder: string,
  listed: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(folder).pipe(Effect.option);
  const real = yield* fileSystem
    .realPath(path.join(folder, path.basename(listed)))
    .pipe(Effect.option);
  if (Option.isNone(root) || Option.isNone(real)) return Option.none<Uint8Array>();
  if (!real.value.startsWith(`${root.value}${path.sep}`)) return Option.none<Uint8Array>();
  const info = yield* fileSystem.stat(real.value).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File") return Option.none<Uint8Array>();
  return yield* fileSystem.readFile(real.value).pipe(Effect.option);
});

/** The name a kept file goes by: plain letters, digits, dots and dashes, once per run. */
export const evidenceNameOf = (
  listed: string,
  index: number,
  taken: ReadonlySet<string>,
): string => {
  const plain =
    (listed.split(/[\\/]/).at(-1) ?? "")
      .replaceAll(/[^\w.-]/g, "-")
      .replaceAll(/\.{2,}/g, ".")
      .replace(/^[.-]+/, "") || `file-${index}`;
  let name = plain;
  for (let k = 2; taken.has(name); k++) name = `${k}-${plain}`;
  return name;
};
