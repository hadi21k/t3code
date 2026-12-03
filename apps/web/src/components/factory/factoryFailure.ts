import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { FactoryRequestError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

const EMPTY_RESULT_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("web-factory-query:empty"),
);

const isFactoryRequestError = (error: unknown): error is FactoryRequestError =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "FactoryRequestError" &&
  "message" in error &&
  typeof error.message === "string";

/**
 * Why a factory request failed, in words a person can act on, or null when it was only
 * interrupted. Squashing an interrupt-only cause invents Effect's own "All fibers interrupted"
 * text, and a defect carries a programmer's message, so neither is ever shown.
 */
export function factoryFailureReason(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = m,
): string | null {
  if (Cause.hasInterruptsOnly(cause)) return null;
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  const text =
    error === null
      ? null
      : isFactoryRequestError(error)
        ? error.message.trim() || null
        : errorDisplayMessage(error, resolve);
  return text ?? resolve(msg("The environment request failed."));
}

export interface FactoryQueryView<A, E> {
  /** The last data read, kept through a failed or interrupted refresh. */
  readonly data: A | null;
  readonly dataUpdatedAt: number;
  /** Why the last read failed; null while it succeeded, is running, or was only interrupted. */
  readonly error: string | null;
  readonly failure: E | null;
  readonly isPending: boolean;
  /** False when no atom was given: the read is off, so nothing is loading. */
  readonly enabled: boolean;
  readonly refresh: () => void;
}

/** A factory read, as `useEnvironmentQuery` with an interrupted read treated as no failure. */
export function useFactoryQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  resolve: MessageResolver = m,
): FactoryQueryView<A, E> {
  const selected = atom ?? EMPTY_RESULT_ATOM;
  const result = useAtomValue(selected);
  const refresh = useAtomRefresh(selected);
  const failed = result._tag === "Failure";
  const data = AsyncResult.getOrElse(result, () => null);
  // An interrupted refresh changes nothing on screen; an interrupted first read has nothing to
  // show, so it offers Retry instead of loading forever.
  const reason = failed ? factoryFailureReason(result.cause, resolve) : null;
  return {
    data,
    dataUpdatedAt:
      result._tag === "Success"
        ? result.timestamp
        : failed
          ? (Option.getOrNull(result.previousSuccess)?.timestamp ?? 0)
          : 0,
    error:
      reason ??
      (failed && data === null && !result.waiting
        ? resolve(msg("The request stopped before it finished."))
        : null),
    failure: failed ? Option.getOrNull(Cause.findErrorOption(result.cause)) : null,
    isPending: atom !== null && result.waiting,
    enabled: atom !== null,
    refresh,
  };
}
