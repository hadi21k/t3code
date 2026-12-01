import {
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
} from "@t3tools/client-runtime/state/attachments";
import {
  type ChatAttachment,
  type EnvironmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { PaperclipIcon, XIcon } from "lucide-react";
import { type ClipboardEvent, type DragEvent, useRef, useState } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import { ComposerImageThumbnail } from "~/components/chat/ComposerImageThumbnail";
import {
  classifyComposerAttachmentFile,
  clipboardHtmlImageContent,
  shouldHandleComposerAttachmentPaste,
  composerFileAttachmentMimeType,
  normalizeComposerImageFileMimeType,
} from "~/components/chat/composerAttachmentFiles";
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import { Button } from "~/components/ui/button";
import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftStore";
import { useTheme } from "~/hooks/useTheme";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { prepareImageForAttachment } from "~/lib/imageCompression";
import { randomUUID } from "~/lib/utils";

type DraftFile = ComposerImageAttachment | ComposerFileAttachment;

/**
 * A task's new files, uploaded as the chat composer uploads its attachments and checked against
 * the same limits. The task keeps them once it is saved.
 */
export function useFactoryTaskFiles(environmentId: EnvironmentId, kept = 0) {
  const m = useMessages();
  const [files, setFiles] = useState<ReadonlyArray<DraftFile>>([]);
  const [error, setError] = useState<string | null>(null);
  // Image preparation is awaited, so an add can overlap another add or a remove: handlers read
  // and write the list through this ref, never a value captured by an earlier render.
  const latest = useRef<ReadonlyArray<DraftFile>>([]);
  const commit = (next: ReadonlyArray<DraftFile>) => {
    latest.current = next;
    setFiles(next);
  };
  const add = async (picked: ReadonlyArray<File>) => {
    let problem: string | null = null;
    const accepted: Array<DraftFile> = [];
    const room = () =>
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - kept - latest.current.length - accepted.length;
    for (const file of picked) {
      if (room() <= 0) {
        problem = m(
          msg("A task takes up to {max} files.", { max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }),
        );
        break;
      }
      const kind = classifyComposerAttachmentFile(file);
      if (kind === "unsupported-image") {
        problem = m(
          msg(
            "''{name}'' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.",
            { name: file.name },
          ),
        );
        continue;
      }
      if (file.size <= 0) {
        problem = m(msg("''{name}'' is empty or could not be read.", { name: file.name }));
        continue;
      }
      if (kind === "image") {
        const prepared = await prepareImageForAttachment(
          normalizeComposerImageFileMimeType(file),
          PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        ).catch(() => ({ ok: false, reason: "unreadable" }) as const);
        if (!prepared.ok) {
          problem =
            prepared.reason === "unreadable"
              ? m(msg("''{name}'' could not be read as an image.", { name: file.name }))
              : m(
                  msg("''{name}'' is too large to attach, even after compression.", {
                    name: file.name,
                  }),
                );
          continue;
        }
        accepted.push({
          type: "image",
          id: randomUUID(),
          name: file.name || "image",
          mimeType: prepared.file.type,
          sizeBytes: prepared.file.size,
          previewUrl: URL.createObjectURL(prepared.file),
          file: prepared.file,
        });
        continue;
      }
      if (file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        problem = fileAttachmentTooLargeMessage(file.name, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m);
        continue;
      }
      const mimeType = composerFileAttachmentMimeType(file);
      accepted.push({
        type: "file",
        id: randomUUID(),
        name: file.name || "file",
        mimeType,
        sizeBytes: file.size,
        file: file.type === mimeType ? file : new File([file], file.name, { type: mimeType }),
      });
    }
    const next = [...latest.current, ...accepted];
    // The whole set, as a chat message is checked: images together may not pass their total.
    const total = getProviderAttachmentLimitError(
      next.map((file) => ({
        type: file.type,
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
      })) as ReadonlyArray<ChatAttachment>,
    );
    if (total !== undefined) {
      for (const file of accepted) if (file.type === "image") URL.revokeObjectURL(file.previewUrl);
      setError(total);
      return;
    }
    for (const file of accepted) startAttachmentUpload({ environmentId, image: file });
    commit(next);
    setError(problem);
  };

  const remove = (id: string) => {
    const file = latest.current.find((entry) => entry.id === id);
    if (file?.type === "image") URL.revokeObjectURL(file.previewUrl);
    releaseAttachmentUpload(id);
    commit(latest.current.filter((entry) => entry.id !== id));
    setError(null);
  };

  /** The uploads as the task keeps them, once every one has finished; null if one failed. */
  const uploaded = async (): Promise<ReadonlyArray<ChatAttachment> | null> => {
    const current = latest.current;
    await awaitAttachmentUploads(current.map((file) => file.id));
    return getUploadedAttachments({ environmentId, images: current });
  };

  const clear = () => {
    for (const file of latest.current) {
      if (file.type === "image") URL.revokeObjectURL(file.previewUrl);
    }
    commit([]);
    setError(null);
  };

  return { files, error, add, remove, uploaded, clear };
}

/** Files from a paste or a drop, as the composer takes them. */
const filesOfTransfer = (data: DataTransfer | null): ReadonlyArray<File> =>
  data === null ? [] : Array.from(data.files);

/**
 * Picks, pastes and drops files into a task: thumbnails for images and chips for other files,
 * each removable, with a limit refused inline.
 */
export function FactoryTaskFilesField({
  id,
  files,
  error,
  disabled,
  onAdd,
  onRemove,
}: {
  readonly id: string;
  readonly files: ReadonlyArray<DraftFile>;
  readonly error: string | null;
  readonly disabled?: boolean;
  readonly onAdd: (files: ReadonlyArray<File>) => void;
  readonly onRemove: (id: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const images = files.filter((file): file is ComposerImageAttachment => file.type === "image");
  const others = files.filter((file): file is ComposerFileAttachment => file.type === "file");
  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setOver(false);
    if (!disabled) onAdd(filesOfTransfer(event.dataTransfer));
  };
  return (
    <div
      data-testid="factory-task-files"
      className={
        over
          ? "flex flex-col gap-2 rounded-lg border border-primary/60 border-dashed p-2"
          : "flex flex-col gap-2 rounded-lg border border-transparent p-0"
      }
      onDragOver={(event) => {
        if (disabled || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <input
        ref={input}
        id={id}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (picked.length > 0) onAdd(picked);
        }}
      />
      {images.length === 0 ? null : (
        <div className="flex flex-wrap gap-2">
          {images.map((image) => {
            const upload = uploads[image.id];
            return (
              <div
                key={image.id}
                className="relative size-16 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-muted"
              >
                <ComposerImageThumbnail
                  file={image.file}
                  alt={image.name}
                  className="size-full object-cover"
                  fallback={<PaperclipIcon className="m-auto size-4 text-muted-foreground" />}
                />
                {upload?.status === "uploading" ? (
                  <span className="absolute inset-x-0 bottom-0 bg-background/85 text-center text-3xs">
                    <T>Uploading</T>
                  </span>
                ) : upload?.status === "failed" ? (
                  <span className="absolute inset-x-0 bottom-0 bg-destructive/85 text-center text-3xs text-white">
                    <T>Failed</T>
                  </span>
                ) : null}
                <Button
                  variant="media-close"
                  size="icon-xs"
                  className="absolute top-1 right-1"
                  disabled={disabled}
                  onClick={() => onRemove(image.id)}
                  aria-label={gt("Remove {name}", { name: image.name })}
                >
                  <XIcon />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {others.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          {others.map((file) => {
            const upload = uploads[file.id];
            return (
              <div key={file.id} className="flex min-w-0 items-center gap-2 text-sm">
                <PierreEntryIcon pathValue={file.name} kind="file" theme={resolvedTheme} />
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                <span className="shrink-0 text-secondary-label text-xs">
                  {upload?.status === "uploading"
                    ? gt("Uploading")
                    : upload?.status === "failed"
                      ? gt("Upload failed")
                      : formatAttachmentSize(file.sizeBytes, m)}
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled}
                  onClick={() => onRemove(file.id)}
                  aria-label={gt("Remove {name}", { name: file.name })}
                >
                  <XIcon />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          <PaperclipIcon />
          <T>Add files</T>
        </Button>
        <span className="text-muted-foreground text-xs">
          <T>Or paste or drop them here. Images, video, PDF and other files.</T>
        </span>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

const opensInline = (mimeType: string) =>
  mimeType.startsWith("image/") || mimeType.startsWith("video/") || mimeType === "application/pdf";

/**
 * The task's files on its page: each opens or downloads from the instance. While the task is
 * not running its files can be added and removed.
 */
export function FactoryTaskAttachments({
  environmentId,
  attachments,
  editable,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly editable: boolean;
  /** Saves the whole list; resolves false when the server refused it. */
  readonly onSave: (attachments: ReadonlyArray<ChatAttachment>) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const files = useFactoryTaskFiles(environmentId, attachments.length);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const urls = useAssetUrls(
    environmentId,
    attachments.map((attachment) => ({
      _tag: "attachment" as const,
      attachmentId: attachment.id,
      fileName: attachment.name,
      mimeType: attachment.mimeType,
      disposition: opensInline(attachment.mimeType) ? ("inline" as const) : ("attachment" as const),
    })),
  );
  if (attachments.length === 0 && !editable) return null;

  const save = async (next: ReadonlyArray<ChatAttachment>) => {
    setBusy(true);
    setSaveError(null);
    const saved = await onSave(next);
    setBusy(false);
    return saved;
  };
  const addAndSave = async () => {
    setBusy(true);
    const uploaded = await files.uploaded();
    setBusy(false);
    if (uploaded === null) {
      setSaveError(gt("A file did not upload. Remove it or add it again."));
      return;
    }
    if (await save([...attachments, ...uploaded])) files.clear();
  };

  return (
    <section className="flex flex-col gap-2" aria-label={gt("Files")}>
      <h2 className="font-semibold">
        <T>Files</T>
      </h2>
      {attachments.length === 0 ? null : (
        <ul className="flex flex-col gap-1.5" data-testid="factory-task-attachments">
          {attachments.map((attachment, index) => {
            const url = urls[index] ?? null;
            return (
              <li key={attachment.id} className="flex min-w-0 items-center gap-2">
                {attachment.type === "image" && url !== null ? (
                  <a href={url} target="_blank" rel="noreferrer" className="shrink-0">
                    <img
                      src={url}
                      alt={attachment.name}
                      className="size-10 rounded-md border object-cover"
                    />
                  </a>
                ) : (
                  <PierreEntryIcon pathValue={attachment.name} kind="file" theme={resolvedTheme} />
                )}
                {url === null ? (
                  <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
                ) : (
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 flex-1 truncate hover:underline"
                    {...(opensInline(attachment.mimeType) ? {} : { download: attachment.name })}
                  >
                    {attachment.name}
                  </a>
                )}
                <span className="shrink-0 text-secondary-label text-xs">
                  {formatAttachmentSize(attachment.sizeBytes, m)}
                </span>
                {editable ? (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={busy}
                    onClick={() =>
                      void save(attachments.filter((entry) => entry.id !== attachment.id))
                    }
                    aria-label={gt("Remove {name}", { name: attachment.name })}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {editable ? (
        <div
          className="flex flex-col gap-2"
          onPaste={(event) => {
            const pasted = pastedFiles(event);
            if (pasted.length > 0) void files.add(pasted);
          }}
        >
          <FactoryTaskFilesField
            id="factory-task-page-files"
            files={files.files}
            error={saveError ?? files.error}
            disabled={busy}
            onAdd={(picked) => {
              setSaveError(null);
              void files.add(picked);
            }}
            onRemove={files.remove}
          />
          {files.files.length === 0 ? null : (
            <Button
              size="sm"
              className="self-start"
              disabled={busy}
              onClick={() => void addAndSave()}
            >
              <T>Save files</T>
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** Takes pasted files, leaving pasted text to the field it lands in. */
export const pastedFiles = (event: ClipboardEvent): ReadonlyArray<File> => {
  const files = filesOfTransfer(event.clipboardData);
  if (files.length === 0) return [];
  // The composer's rule for images: a picture Word or Pages puts beside copied text leaves the
  // text to paste. A copied file of another kind (Finder's spec.pdf) always attaches.
  const takes =
    files.some((file) => classifyComposerAttachmentFile(file) === "file") ||
    shouldHandleComposerAttachmentPaste({
      files,
      plainText: event.clipboardData.getData("text/plain"),
      htmlIsOnlyImage:
        clipboardHtmlImageContent(event.clipboardData.getData("text/html")) === "only-image",
    });
  if (!takes) return [];
  event.preventDefault();
  return files;
};
