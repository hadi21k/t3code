import { type ChatAttachment, ChatAttachmentId, FactoryRequestError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  createPendingAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  attachmentIsPendingUpload,
  claimPendingAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../provider/DocumentText.ts";

/** Task files keep chat's storage and ids, under a segment no thread has (threads are UUIDs). */
const TASK_FILES = "factory-task";
const TASK_SEGMENT = toSafeThreadAttachmentSegment(TASK_FILES);

const isTaskFile = (attachment: ChatAttachment) =>
  parseThreadSegmentFromAttachmentId(attachment.id) === TASK_SEGMENT;

/** What one stage gets of its task's files (D37, issue #42). */
export interface StageFiles {
  /** Copies of the images, uploaded for the stage's first message, which claims them as its own. */
  readonly images: ReadonlyArray<ChatAttachment>;
  /** Every file by name and where it is stored on the instance. */
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
}

/**
 * A task's files where T3 Code keeps chat attachments. Uploads come in as chat uploads do and
 * are kept for the task; a stage gets its own copies of the images, so deleting a stage's
 * thread never takes the task's files with it.
 */
export class FactoryTaskFiles extends Context.Reference<{
  /** Keeps new uploads for the task; files it already keeps stay as they are. */
  readonly keep: (
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<ReadonlyArray<ChatAttachment>, FactoryRequestError>;
  /** Removes the files a task no longer lists. */
  readonly drop: (attachments: ReadonlyArray<ChatAttachment>) => Effect.Effect<void>;
  readonly forStage: (attachments: ReadonlyArray<ChatAttachment>) => Effect.Effect<StageFiles>;
}>("t3/factory/FactoryTaskFiles", {
  defaultValue: () => ({
    keep: (attachments) => Effect.succeed(attachments),
    drop: () => Effect.void,
    forStage: () => Effect.succeed({ images: [], files: [] }),
  }),
}) {}

const refused = (message: string) => new FactoryRequestError({ reason: "invalid-input", message });

export const layer = Layer.effect(
  FactoryTaskFiles,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    const pathOf = (attachment: ChatAttachment) =>
      resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });

    return FactoryTaskFiles.of({
      keep: Effect.fn("FactoryTaskFiles.keep")(function* (attachments) {
        // A task may name only its own files and new uploads, never another thread's.
        const foreign = attachments.find((a) => !attachmentIsPendingUpload(a) && !isTaskFile(a));
        if (foreign !== undefined)
          return yield* refused(`The file ${foreign.name} is not one of this task's files.`);
        const claimed = yield* claimPendingAttachments({ threadId: TASK_FILES, attachments }).pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(DocumentText.DocumentText, documents),
          Effect.mapError((error) => refused(error.message)),
        );
        return claimed.attachments;
      }),
      drop: Effect.fn("FactoryTaskFiles.drop")(function* (attachments) {
        for (const attachment of attachments.filter(isTaskFile)) {
          const path = pathOf(attachment);
          if (path === null) continue;
          yield* fileSystem.remove(path, { force: true }).pipe(Effect.ignore);
          yield* fileSystem.remove(`${path}.txt`, { force: true }).pipe(Effect.ignore);
        }
      }),
      forStage: Effect.fn("FactoryTaskFiles.forStage")(function* (attachments) {
        const images: Array<ChatAttachment> = [];
        const files: Array<StageFiles["files"][number]> = [];
        for (const attachment of attachments) {
          const path = pathOf(attachment);
          if (path === null || attachment.type === "unknown") continue;
          files.push({ name: attachment.name, mimeType: attachment.mimeType, path });
          if (attachment.type !== "image") continue;
          const copy: ChatAttachment = {
            ...attachment,
            id: ChatAttachmentId.make(
              createPendingAttachmentId(parseAttachmentFileExtension(attachment.id) ?? undefined),
            ),
          };
          const target = pathOf(copy);
          if (target === null) continue;
          const copied = yield* fileSystem.copyFile(path, target).pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("A task image could not be copied for its stage", { cause }).pipe(
                Effect.as(false),
              ),
            ),
          );
          if (copied) images.push(copy);
        }
        return { images, files };
      }),
    });
  }),
);
