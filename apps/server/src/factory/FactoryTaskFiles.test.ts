// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as FactoryTaskFiles from "./FactoryTaskFiles.ts";

const layerTest = FactoryTaskFiles.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-factory-files-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(NodeServices.layer),
);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");

/** An upload as `attachments.createUploadUrl` and its POST leave it. */
const upload = Effect.fn("test.upload")(function* (input: {
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly extension: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const id = createPendingAttachmentId(input.extension.slice(1));
  NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(config.attachmentsDir, `${id}${input.extension}`),
    input.bytes,
  );
  return {
    type: input.type,
    id: ChatAttachmentId.make(id),
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  } as ChatAttachment;
});

describe("FactoryTaskFiles", () => {
  it.effect(
    "keeps uploads where chat keeps attachments, copies images for a stage, and drops removed files",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const files = yield* FactoryTaskFiles.FactoryTaskFiles;
        const image = yield* upload({
          type: "image",
          name: "mockup.png",
          mimeType: "image/png",
          bytes: PNG,
          extension: ".png",
        });
        const pdf = yield* upload({
          type: "file",
          name: "spec.pdf",
          mimeType: "application/pdf",
          bytes: PDF,
          extension: ".pdf",
        });
        const kept = (yield* files.keep([image, pdf], [])).attachments;
        expect(kept.map((file) => file.id.startsWith("factory-task-"))).toEqual([true, true]);
        const stored = NodeFS.readdirSync(config.attachmentsDir).filter((name) =>
          name.startsWith("factory-task-"),
        );
        expect(stored.filter((name) => !name.endsWith(".txt"))).toHaveLength(2);
        // Kept again (an edit that leaves them), they stay as stored, whatever the client says.
        expect(
          (yield* files.keep(
            kept.map((file) => ({ ...file, name: "renamed.exe" })),
            kept,
          )).attachments,
        ).toEqual(kept);
        // A failed write releases the copies a keep made.
        const again = yield* upload({
          type: "file",
          name: "notes.pdf",
          mimeType: "application/pdf",
          bytes: PDF,
          extension: ".pdf",
        });
        const undone = yield* files.keep([again], kept);
        const copy = (yield* files.forStage(undone.attachments)).files[0]!.path;
        expect(NodeFS.existsSync(copy)).toBe(true);
        yield* undone.release;
        expect(NodeFS.existsSync(copy)).toBe(false);

        const stage = yield* files.forStage(kept);
        expect(stage.files.map((file) => file.name)).toEqual(["mockup.png", "spec.pdf"]);
        expect(stage.files.every((file) => NodeFS.existsSync(file.path))).toBe(true);
        expect(stage.images).toHaveLength(1);
        expect(stage.images[0]!.id.startsWith("pending-")).toBe(true);
        expect(
          NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${stage.images[0]!.id}.png`)),
        ).toEqual(Buffer.from(PNG));

        yield* files.drop([kept[1]!]);
        expect(NodeFS.existsSync(stage.files[1]!.path)).toBe(false);
        expect(NodeFS.existsSync(stage.files[0]!.path)).toBe(true);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a file another thread or task owns, and one over chat's size limit", () =>
    Effect.gen(function* () {
      const files = yield* FactoryTaskFiles.FactoryTaskFiles;
      for (const id of [
        "thread-1-00000000-0000-4000-8000-000000000000-png",
        "factory-task-00000000-0000-4000-8000-000000000000-png",
      ]) {
        const foreign = yield* files
          .keep(
            [
              {
                type: "image",
                id: ChatAttachmentId.make(id),
                name: "theirs.png",
                mimeType: "image/png",
                sizeBytes: 10,
              },
            ],
            [],
          )
          .pipe(Effect.flip);
        expect(foreign.message).toContain("not one of this task's files");
      }
      const big = yield* files
        .keep(
          [
            {
              type: "image",
              id: ChatAttachmentId.make(createPendingAttachmentId("png")),
              name: "huge.png",
              mimeType: "image/png",
              sizeBytes: 11 * 1024 * 1024,
            },
          ],
          [],
        )
        .pipe(Effect.flip);
      expect(big.message.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(layerTest)),
  );
});
