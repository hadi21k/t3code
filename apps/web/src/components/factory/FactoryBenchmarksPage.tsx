import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type FactoryBenchAttempt,
  type FactoryBenchCandidate,
  type FactoryBenchChange,
  type FactoryBenchDetail,
  type FactoryBenchList,
  type FactoryBenchOptions,
  type FactoryBenchSettings,
  type FactoryBenchSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { Link, useNavigate } from "@tanstack/react-router";
import { GaugeIcon, PlusIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { type ReactNode, useEffect, useState } from "react";

import { Field } from "~/components/settings/ScheduledTasksSettings";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  BENCH_ATTEMPT_WORDS,
  BENCH_MEASURE_WORDS,
  BENCH_RESULT_WORDS,
  BENCH_STATUS_WORDS,
  BENCH_UNAVAILABLE_WORDS,
  benchFigureText,
} from "./factoryBench.logic";
import { newFactoryRequestId } from "./factoryBoard.logic";
import { type FactoryQueryView, useFactoryQuery } from "./factoryFailure";
import {
  useFactoryModelName,
  FactoryModelPicker,
  type FactoryModelValue,
} from "./FactoryModelPicker";
import { FactoryPage, type FactoryPageTarget, useFactoryPageTarget } from "./FactoryPage";
import { factoryFailureToast } from "./factoryToast";
import { FactoryWarningLine } from "./FactoryWarningLine";

/** A running benchmark's page reads it again this often; nothing else polls. */
const RUNNING_REFRESH_MS = 15_000;

type Ready = Extract<FactoryPageTarget, { readonly kind: "ready" }>;

/** The factory's benchmarks (D44): start one, follow it, read its comparison with production. */
export function FactoryBenchmarksPage({ benchId }: { readonly benchId: string | null }) {
  const target = useFactoryPageTarget();
  const crumb = <T context="page title, the software factory's benchmarks">Benchmarks</T>;
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target} page={crumb} width="wide">
        {target.kind === "loading" ? <BenchLoading /> : null}
      </FactoryPage>
    );
  return benchId === null ? (
    <BenchList target={target} crumb={crumb} />
  ) : (
    <BenchDetailPage target={target} benchId={benchId} />
  );
}

/** Reads again on a timer while something runs, as the setup page does while a starter drafts. */
function useRefreshWhile(running: boolean, refresh: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a running benchmark changes on the server with no event to the page.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(refresh, RUNNING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [running, refresh]);
}

function RefreshButton({ view }: { readonly view: FactoryQueryView<unknown, unknown> }) {
  const gt = useGT();
  return (
    <Button
      size="icon-sm"
      variant="ghost-muted"
      aria-label={gt("Refresh")}
      onClick={view.refresh}
      disabled={view.isPending}
    >
      <RefreshIcon size="md" refreshing={view.isPending} />
    </Button>
  );
}

function BenchUnavailable({
  title,
  view,
}: {
  readonly title: ReactNode;
  readonly view: FactoryQueryView<unknown, unknown>;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <GaugeIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{view.error}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={view.refresh} disabled={view.isPending}>
          <RefreshIcon size="md" refreshing={view.isPending} />
          <T>Retry</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function BenchList({ target, crumb }: { readonly target: Ready; readonly crumb: ReactNode }) {
  const { environmentId, projectId } = target;
  const list = useFactoryQuery(factory.benchList({ environmentId, input: { projectId } }));
  const [starting, setStarting] = useState(false);
  const canStart = useAtomValue(factory.benchStart.permissionAtom(environmentId));
  const running = list.data?.benches.some((bench) => bench.status === "running") ?? false;
  useRefreshWhile(running, list.refresh);
  return (
    <FactoryPage
      target={target}
      page={crumb}
      width="wide"
      headerActions={<RefreshButton view={list} />}
    >
      {list.data === null ? (
        list.error === null ? (
          <BenchLoading />
        ) : (
          <BenchUnavailable title={<T>Could not load the benchmarks</T>} view={list} />
        )
      ) : (
        <>
          {list.error === null ? null : (
            <FactoryWarningLine refreshing={list.isPending} onRetry={list.refresh}>
              <T>
                <Var>{list.error}</Var> Showing the benchmarks as they last loaded.
              </T>
            </FactoryWarningLine>
          )}
          <BenchListView
            target={target}
            list={list.data}
            canStart={canStart && !target.offline}
            onStart={() => setStarting(true)}
            onSaved={list.refresh}
          />
        </>
      )}
      {starting ? (
        <BenchStartDialog
          environmentId={environmentId}
          projectId={projectId}
          projectKey={target.projectKey}
          defaultCap={list.data?.settings.candidateCapUsd ?? null}
          onClose={() => setStarting(false)}
        />
      ) : null}
    </FactoryPage>
  );
}

function BenchListView({
  target,
  list,
  canStart,
  onStart,
  onSaved,
}: {
  readonly target: Ready;
  readonly list: FactoryBenchList;
  readonly canStart: boolean;
  readonly onStart: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        title={gt("Benchmarks", { $context: "section title" })}
        headerAction={
          <Button size="xs" variant="ghost-muted" disabled={!canStart} onClick={onStart}>
            <PlusIcon className="size-3" />
            <T>New benchmark</T>
          </Button>
        }
      >
        {list.benches.length === 0 ? (
          <SettingsRow
            title={gt("No benchmarks yet")}
            description={gt(
              "A benchmark runs finished tasks again under another setup, three times each beside production, and shows which did better.",
            )}
          />
        ) : (
          list.benches.map((bench) => (
            <Link
              key={bench.benchId}
              to="/projects/$projectKey/factory/benchmarks"
              params={{ projectKey: target.projectKey }}
              search={{ env: target.environmentId, bench: bench.benchId }}
              className="block rounded-none hover:bg-accent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <SettingsRow
                title={<BenchTitle bench={bench} target={target} />}
                description={<BenchLine bench={bench} />}
                status={<BenchStatusBadge status={bench.status} />}
              />
            </Link>
          ))
        )}
      </SettingsSection>
      <BenchSettingsSection
        target={target}
        settings={list.settings}
        usage={list.usage}
        onSaved={onSaved}
      />
    </div>
  );
}

function BenchStatusBadge({ status }: { readonly status: FactoryBenchSummary["status"] }) {
  const m = useMessages();
  const variant =
    status === "finished"
      ? "success"
      : status === "running"
        ? "info"
        : status === "failed"
          ? "error"
          : status === "capped"
            ? "warning"
            : "outline";
  return (
    <Badge variant={variant} size="sm">
      {m(BENCH_STATUS_WORDS[status])}
    </Badge>
  );
}

/** What a benchmark compares, in words: the candidate's changes, or the nightly sample. */
function BenchTitle({
  bench,
  target,
}: {
  readonly bench: FactoryBenchSummary;
  readonly target: Ready;
}) {
  const gt = useGT();
  const locale = useLocale();
  const modelName = useFactoryModelName(target.environmentId, target.projectId);
  if (bench.kind === "nightly") return <T>Nightly sample of production</T>;
  const changes = bench.changes.map((change) => changeText(change, gt, modelName));
  if (changes.length === 0) return <T>Production against itself</T>;
  return (
    <span className="whitespace-normal">
      {new Intl.ListFormat(locale, { type: "conjunction" }).format(changes)}
    </span>
  );
}

function changeText(
  change: FactoryBenchChange,
  gt: ReturnType<typeof useGT>,
  modelName: (value: FactoryModelValue) => string,
): string {
  switch (change.kind) {
    case "version":
      return gt("Setup version {version}", { version: change.version });
    case "model":
      return change.effort === null
        ? gt("{agent} on {model}", {
            agent: change.agent,
            model: modelName({ instanceId: "", model: change.model }),
          })
        : gt("{agent} on {model}, {effort} effort", {
            agent: change.agent,
            model: modelName({ instanceId: "", model: change.model }),
            effort: change.effort,
          });
    case "instructions":
      return gt("Other instructions for {agent}", { agent: change.agent });
    case "mode":
      return gt("Another highest permission");
  }
}

function BenchLine({ bench }: { readonly bench: FactoryBenchSummary }) {
  const gt = useGT();
  const locale = useLocale();
  const usd = (value: number) => formatUsd(value, locale);
  const when = new Date(bench.createdAt).toLocaleString(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <>
      {bench.capUsd === null
        ? gt(
            "{cases, plural, one {# case} other {# cases}}, {done} of {total} runs, {spent} spent, {when}",
            {
              cases: bench.cases,
              done: bench.attempts.done,
              total: bench.attempts.total,
              spent: usd(bench.spentUsd),
              when,
            },
          )
        : gt(
            "{cases, plural, one {# case} other {# cases}}, {done} of {total} runs, {spent} of {cap} spent, {when}",
            {
              cases: bench.cases,
              done: bench.attempts.done,
              total: bench.attempts.total,
              spent: usd(bench.spentUsd),
              cap: usd(bench.capUsd),
              when,
            },
          )}
    </>
  );
}

/** The nightly sample and the usage caps, applied as they change, as Settings rows are. */
function BenchSettingsSection({
  target,
  settings,
  usage,
  onSaved,
}: {
  readonly target: Ready;
  readonly settings: FactoryBenchSettings;
  readonly usage: FactoryBenchList["usage"];
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const canSave = useAtomValue(factory.benchSettings.permissionAtom(target.environmentId));
  const save = useAtomCommand(factory.benchSettings, {
    label: "factory bench settings",
    reportFailure: false,
  });
  const locked = !canSave || target.offline;
  const apply = async (next: FactoryBenchSettings) => {
    const result = await save({
      environmentId: target.environmentId,
      input: { requestId: newFactoryRequestId(), projectId: target.projectId, settings: next },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not save the benchmark settings"), result);
      return;
    }
    onSaved();
  };
  const capRow = (
    key: "nightCapUsd" | "candidateCapUsd",
    title: string,
    description: string,
    spent: number,
  ) => (
    <SettingsRow
      title={title}
      description={description}
      status={
        settings[key] === null
          ? null
          : gt("{spent} of {cap} spent", {
              spent: formatUsd(spent, locale),
              cap: formatUsd(settings[key], locale),
            })
      }
      control={
        <CapInput
          value={settings[key]}
          disabled={locked}
          ariaLabel={title}
          onCommit={(value) => void apply({ ...settings, [key]: value })}
        />
      }
    />
  );
  return (
    <SettingsSection title={gt("Nightly sample and caps")}>
      <SettingsRow
        title={gt("Run a nightly sample")}
        description={gt(
          "Each night, the three newest finished tasks run again under production, so a change in how well it does shows up.",
        )}
        control={
          <Switch
            checked={settings.nightly}
            disabled={locked}
            aria-label={gt("Run a nightly sample")}
            onCheckedChange={(on) => void apply({ ...settings, nightly: on })}
          />
        }
      />
      {capRow(
        "nightCapUsd",
        gt("Cap per night"),
        gt("The nightly sample stops once it has spent this much. Empty means no cap."),
        usage.night.spentUsd,
      )}
      {capRow(
        "candidateCapUsd",
        gt("Cap per benchmark"),
        gt(
          "The most any one benchmark may spend. A benchmark started with a lower cap stops at its own.",
        ),
        usage.candidates.spentUsd,
      )}
    </SettingsSection>
  );
}

/** A dollar amount typed and kept when the field is left; empty clears it. */
function CapInput({
  value,
  disabled,
  ariaLabel,
  onCommit,
}: {
  readonly value: number | null;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onCommit: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const commit = () => {
    const trimmed = text.trim();
    const parsed = trimmed === "" ? null : Number(trimmed);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed <= 0)) {
      setText(value === null ? "" : String(value));
      return;
    }
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <Input
      className="w-28"
      inputMode="decimal"
      aria-label={ariaLabel}
      disabled={disabled}
      value={text}
      placeholder="$"
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

/** Starts a benchmark in a dialog, as a scheduled task is created; the list stays in view. */
function BenchStartDialog({
  environmentId,
  projectId,
  projectKey,
  defaultCap,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly defaultCap: number | null;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      // A stray click outside would lose the choices; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <BenchStartForm
          environmentId={environmentId}
          projectId={projectId}
          projectKey={projectKey}
          defaultCap={defaultCap}
          busy={busy}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function BenchStartForm({
  environmentId,
  projectId,
  projectKey,
  defaultCap,
  busy,
  onBusyChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly defaultCap: number | null;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const options = useFactoryQuery(factory.benchOptions({ environmentId, input: { projectId } }));
  const start = useAtomCommand(factory.benchStart, {
    label: "factory bench start",
    reportFailure: false,
  });
  const [version, setVersion] = useState<number | null>(null);
  const [models, setModels] = useState<Record<string, FactoryModelValue | null>>({});
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [cases, setCases] = useState<ReadonlySet<string>>(new Set());
  const [cap, setCap] = useState(defaultCap === null ? "" : String(defaultCap));
  const [requestId] = useState(newFactoryRequestId);
  const modelName = useFactoryModelName(environmentId, projectId);
  const data = options.data;

  const candidate = (from: FactoryBenchOptions): FactoryBenchCandidate => ({
    version: version === from.productionVersion ? null : version,
    agents: Object.fromEntries(
      from.agents.flatMap((agent) => {
        const model = models[agent.name] ?? null;
        const text = instructions[agent.name];
        const changed = {
          ...(model === null
            ? {}
            : { model: { instanceId: model.instanceId, model: model.model } }),
          ...(text === undefined || text === agent.instructions ? {} : { instructions: text }),
        };
        return Object.keys(changed).length === 0 ? [] : [[agent.name, changed]];
      }),
    ),
  });
  const capValue = cap.trim() === "" ? null : Number(cap.trim());
  const capInvalid = capValue !== null && (!Number.isFinite(capValue) || capValue <= 0);
  const changes =
    data === null
      ? 0
      : Object.keys(candidate(data).agents).length +
        (version === null || version === data.productionVersion ? 0 : 1);

  const submit = async () => {
    if (data === null || busy || cases.size === 0 || capInvalid) return;
    onBusyChange(true);
    const result = await start({
      environmentId,
      input: {
        requestId,
        projectId,
        candidate: candidate(data),
        cases: [...cases],
        capUsd: capValue,
      },
    });
    onBusyChange(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not start the benchmark"), result);
      return;
    }
    toastManager.add({ type: "success", title: gt("Benchmark started") });
    onClose();
    void navigate({
      to: "/projects/$projectKey/factory/benchmarks",
      params: { projectKey },
      search: { env: environmentId, bench: result.value.benchId },
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>New benchmark</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Each chosen case runs three times under production and three times under your changes,
            from the commit it started on. Nothing is pushed and no pull request is opened.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {data === null ? (
          options.error === null ? (
            <div role="status" aria-label={gt("Loading the cases")} className="space-y-3">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : (
            <p role="alert" className="text-xs text-destructive">
              {options.error}
            </p>
          )
        ) : (
          <fieldset disabled={busy} className="space-y-5">
            <Field label={gt("Setup to start from")}>
              <Select
                value={String(version ?? data.productionVersion ?? "")}
                onValueChange={(next) => setVersion(next === null ? null : Number(next))}
              >
                <SelectTrigger size="sm" aria-label={gt("Setup to start from")}>
                  <SelectValue>
                    {version === null || version === data.productionVersion
                      ? data.productionVersion === null
                        ? gt("Not saved yet")
                        : gt("Version {number}, in production", {
                            number: data.productionVersion,
                          })
                      : gt("Version {number}", { number: version })}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {data.versions.map((entry) => (
                    <SelectItem key={entry.number} value={String(entry.number)}>
                      {entry.number === data.productionVersion
                        ? gt("Version {number}, in production", { number: entry.number })
                        : gt("Version {number}", { number: entry.number })}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">
                <T>Agents</T>
              </p>
              <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                {data.agents.map((agent) => (
                  <div key={agent.name} className="space-y-2 px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 text-sm">{agent.name}</span>
                      <FactoryModelPicker
                        environmentId={environmentId}
                        projectId={projectId}
                        value={models[agent.name] ?? null}
                        emptyLabel={
                          agent.model === null
                            ? gt("Same model")
                            : gt("Same model: {model}", {
                                model: modelName({
                                  instanceId: agent.model.instanceId,
                                  model: agent.model.model,
                                }),
                              })
                        }
                        resetLabel={gt("Back to its own model")}
                        ariaLabel={gt("Model for {agent}", { agent: agent.name })}
                        readOnly={busy}
                        onChange={(value) =>
                          setModels((current) => ({ ...current, [agent.name]: value }))
                        }
                      />
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => setEditing(editing === agent.name ? null : agent.name)}
                      >
                        {instructions[agent.name] !== undefined &&
                        instructions[agent.name] !== agent.instructions
                          ? gt("Instructions changed")
                          : gt("Change instructions")}
                      </Button>
                    </div>
                    {editing === agent.name ? (
                      <Textarea
                        aria-label={gt("Instructions for {agent}", { agent: agent.name })}
                        className="min-h-32"
                        value={instructions[agent.name] ?? agent.instructions}
                        onChange={(event) =>
                          setInstructions((current) => ({
                            ...current,
                            [agent.name]: event.target.value,
                          }))
                        }
                      />
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">
                <T>Cases</T>
              </p>
              {data.cases.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Cases come from tasks once their pull request is merged. None is yet.</T>
                </p>
              ) : (
                <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                  {data.cases.map((entry) => (
                    <label
                      key={entry.caseId}
                      className="flex cursor-pointer items-start gap-2 px-3 py-2 text-sm has-disabled:cursor-not-allowed has-disabled:opacity-64"
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={cases.has(entry.caseId)}
                        disabled={entry.unavailable !== null}
                        onCheckedChange={(on) =>
                          setCases((current) => {
                            const next = new Set(current);
                            if (on) next.add(entry.caseId);
                            else next.delete(entry.caseId);
                            return next;
                          })
                        }
                      />
                      <BenchCaseText entry={entry} />
                    </label>
                  ))}
                </div>
              )}
            </div>
            <Field
              label={gt("Usage cap")}
              hint={gt("US dollars at API prices; empty takes the project's cap")}
            >
              <Input
                inputMode="decimal"
                value={cap}
                placeholder="$"
                onChange={(event) => setCap(event.target.value)}
              />
            </Field>
            {capInvalid ? (
              <p role="alert" className="text-xs text-destructive">
                <T>The cap is an amount above zero, or empty.</T>
              </p>
            ) : null}
          </fieldset>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button
          size="sm"
          disabled={data === null || busy || cases.size === 0 || capInvalid}
          onClick={() => void submit()}
        >
          {changes === 0 ? gt("Start against production") : gt("Start benchmark")}
        </Button>
      </DialogFooter>
    </>
  );
}

function BenchCaseText({ entry }: { readonly entry: FactoryBenchOptions["cases"][number] }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <span className="min-w-0 flex-1 space-y-0.5">
      <span className="block whitespace-normal">
        {entry.taskKey === null ? null : (
          <span className="mr-1.5 font-mono text-xs text-muted-foreground">{entry.taskKey}</span>
        )}
        {entry.title}
      </span>
      <span className="block text-xs text-muted-foreground">
        {entry.unavailable !== null
          ? m(BENCH_UNAVAILABLE_WORDS[entry.unavailable])
          : entry.kind === "stop"
            ? gt("Graded on whether it stops for you")
            : entry.solvedVersion === null
              ? gt(
                  "{criteria, plural, one {# criterion} other {# criteria}}, {checks, plural, one {# saved check} other {# saved checks}}",
                  { criteria: entry.criteria, checks: entry.savedChecks },
                )
              : gt(
                  "{criteria, plural, one {# criterion} other {# criteria}}, {checks, plural, one {# saved check} other {# saved checks}}, solved under version {version}",
                  {
                    criteria: entry.criteria,
                    checks: entry.savedChecks,
                    version: entry.solvedVersion,
                  },
                )}
      </span>
    </span>
  );
}

function BenchDetailPage({
  target,
  benchId,
}: {
  readonly target: Ready;
  readonly benchId: string;
}) {
  const gt = useGT();
  const { environmentId, projectId } = target;
  const detail = useFactoryQuery(
    factory.benchDetail({ environmentId, input: { projectId, benchId } }),
  );
  const running = detail.data?.summary.status === "running";
  useRefreshWhile(running, detail.refresh);
  const cancel = useAtomCommand(factory.benchCancel, {
    label: "factory bench cancel",
    reportFailure: false,
  });
  const canCancel = useAtomValue(factory.benchCancel.permissionAtom(environmentId));
  const crumb = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Link
        to="/projects/$projectKey/factory/benchmarks"
        params={{ projectKey: target.projectKey }}
        search={{ env: environmentId }}
        className="text-muted-foreground transition-colors hover:text-foreground"
      >
        <T context="page title, the software factory's benchmarks">Benchmarks</T>
      </Link>
      <span className="text-icon-muted">/</span>
      <span className="truncate">
        {detail.data === null ? (
          <T>Benchmark</T>
        ) : (
          <BenchTitle bench={detail.data.summary} target={target} />
        )}
      </span>
    </span>
  );
  const stop = async () => {
    const result = await cancel({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId, benchId },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not cancel the benchmark"), result);
      return;
    }
    detail.refresh();
  };
  return (
    <FactoryPage
      target={target}
      page={crumb}
      width="wide"
      headerActions={
        <>
          {running ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canCancel || target.offline}
              onClick={() => void stop()}
            >
              <T>Cancel benchmark</T>
            </Button>
          ) : null}
          <RefreshButton view={detail} />
        </>
      }
    >
      {detail.data === null ? (
        detail.error === null ? (
          <BenchLoading />
        ) : (
          <BenchUnavailable title={<T>Could not load the benchmark</T>} view={detail} />
        )
      ) : (
        <>
          {detail.error === null ? null : (
            <FactoryWarningLine refreshing={detail.isPending} onRetry={detail.refresh}>
              <T>
                <Var>{detail.error}</Var> Showing the benchmark as it last loaded.
              </T>
            </FactoryWarningLine>
          )}
          <BenchDetailView detail={detail.data} target={target} />
        </>
      )}
    </FactoryPage>
  );
}

function BenchDetailView({
  detail,
  target,
}: {
  readonly detail: FactoryBenchDetail;
  readonly target: Ready;
}) {
  const gt = useGT();
  const modelName = useFactoryModelName(target.environmentId, target.projectId);
  const m = useMessages();
  const locale = useLocale();
  const usd = (value: number) => formatUsd(value, locale);
  const duration = (ms: number) => formatDuration(ms, m);
  const summary = detail.summary;
  const unrun = detail.attempts.filter((attempt) => attempt.reason === "cap").length;
  const sideWords = {
    production:
      detail.baseline === "last-night"
        ? gt("Last night", { $context: "benchmark column: the previous nightly run" })
        : gt("Production", { $context: "benchmark column: the production setup" }),
    candidate:
      summary.kind === "nightly"
        ? gt("Tonight", { $context: "benchmark column: this nightly run" })
        : gt("Candidate", { $context: "benchmark column: the setup being tried" }),
  };
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <BenchStatusBadge status={summary.status} />
        <BenchLine bench={summary} />
      </div>
      {summary.status === "capped" ? (
        <Alert variant="warning">
          <AlertTitle>
            {summary.capUsd === null ? (
              <T>Stopped at its usage cap</T>
            ) : (
              <T>
                Stopped at its usage cap of <Var>{usd(summary.capUsd)}</Var>
              </T>
            )}
          </AlertTitle>
          <AlertDescription>
            {gt(
              "It spent {spent}. {count, plural, one {# run was} other {# runs were}} not started; the comparison uses the runs that finished.",
              { spent: usd(summary.spentUsd), count: unrun },
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Comparison</T>
        </h2>
        {detail.baseline === "none" ? (
          <p className="text-sm text-muted-foreground">
            <T>This is the first nightly sample; the next one is compared with it.</T>
          </p>
        ) : null}
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="w-full py-2 pl-2 text-left font-normal">
                <T>Measure</T>
              </th>
              <th className="py-2 pl-6 font-normal">{sideWords.production}</th>
              <th className="py-2 pl-6 font-normal">{sideWords.candidate}</th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T context="column heading: which setup did better">Result</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {detail.rows.map((row) => (
              <tr
                key={row.measure}
                className="border-b border-border/50 text-right text-muted-foreground tabular-nums"
              >
                <td className="py-2.5 pl-2 text-left text-foreground">
                  {m(BENCH_MEASURE_WORDS[row.measure])}
                </td>
                <td className="py-2.5 pl-6 align-top whitespace-nowrap">
                  <BenchFigure
                    text={benchFigureText(row.measure, row.baseline, locale, duration)}
                  />
                </td>
                <td className="py-2.5 pl-6 align-top whitespace-nowrap">
                  <BenchFigure
                    text={benchFigureText(row.measure, row.candidate, locale, duration)}
                  />
                </td>
                <td className="py-2.5 pr-2 pl-6 align-top whitespace-nowrap">
                  <Badge
                    size="sm"
                    variant={
                      row.result === "better"
                        ? "success"
                        : row.result === "worse"
                          ? "error"
                          : "outline"
                    }
                  >
                    {row.result === "no-data" && row.measure === "costUsd" && detail.pendingCost > 0
                      ? gt("Being priced", {
                          $context: "a benchmark cost Claude has not written yet",
                        })
                      : m(BENCH_RESULT_WORDS[row.result])}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-xs text-muted-foreground">
          {gt(
            "Each figure is the mean of the repeats, with the lowest and highest repeat below it. A difference inside that spread reads No clear winner. Graded by the reference reviewer, version {version}, on {model}.",
            {
              version: detail.reference.version,
              model: modelName({ instanceId: "", model: detail.reference.model }),
            },
          )}
          {detail.pendingCost > 0
            ? ` ${gt(
                "{count, plural, one {# step is} other {# steps are}} still being priced; cost catches up when it is.",
                { count: detail.pendingCost },
              )}`
            : null}
        </p>
      </section>
      <BenchRuns attempts={detail.attempts} sideWords={sideWords} />
    </div>
  );
}

function BenchFigure({
  text,
}: {
  readonly text: { readonly mean: string; readonly low: string; readonly high: string } | null;
}) {
  const gt = useGT();
  if (text === null) return <span>-</span>;
  return (
    <span className="flex flex-col items-end">
      <span className="text-foreground">{text.mean}</span>
      {text.low === text.high ? null : (
        <span className="text-2xs">
          {gt("{low} to {high}", { low: text.low, high: text.high })}
        </span>
      )}
    </span>
  );
}

function BenchRuns({
  attempts,
  sideWords,
}: {
  readonly attempts: ReadonlyArray<FactoryBenchAttempt>;
  readonly sideWords: { readonly production: string; readonly candidate: string };
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground">
        <T>Runs</T>
      </h2>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="w-full py-2 pl-2 font-normal">
              <T>Case</T>
            </th>
            <th className="py-2 pl-6 font-normal">
              <T context="column heading: production or candidate">Setup</T>
            </th>
            <th className="py-2 pl-6 text-right font-normal">
              <T context="column heading: which repeat of the case">Run</T>
            </th>
            <th className="py-2 pr-2 pl-6 font-normal">
              <T context="column heading: how the run was graded">Grade</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {attempts.map((attempt) => (
            <tr
              key={`${attempt.caseId}:${attempt.side}:${attempt.repeat}`}
              className="border-b border-border/50 align-top text-muted-foreground"
            >
              <td className="py-2.5 pl-2 text-foreground">
                <span className="block whitespace-normal">{attempt.caseTitle}</span>
                {attempt.summary === null ? null : (
                  <span className="mt-0.5 block text-xs whitespace-normal text-muted-foreground">
                    {attempt.summary}
                  </span>
                )}
              </td>
              <td className="py-2.5 pl-6 whitespace-nowrap">{sideWords[attempt.side]}</td>
              <td className="py-2.5 pl-6 text-right tabular-nums">{attempt.repeat}</td>
              <td className="py-2.5 pr-2 pl-6 whitespace-nowrap">
                {attempt.reason === "paused" ? (
                  <span className="block max-w-48 whitespace-normal text-warning-foreground">
                    <T>Stopped on an error. Cancel the benchmark to end it.</T>
                  </span>
                ) : attempt.status !== "graded" ? (
                  m(BENCH_ATTEMPT_WORDS[attempt.status])
                ) : (
                  <span className="flex flex-col gap-0.5">
                    <span className="text-foreground">
                      {attempt.solved === true
                        ? gt("Solved", { $context: "a graded benchmark run" })
                        : attempt.solved === false
                          ? gt("Not solved", { $context: "a graded benchmark run" })
                          : gt("Not graded", { $context: "a benchmark run with no grade" })}
                    </span>
                    <span className="text-2xs">
                      {[
                        attempt.ownerStops !== null && attempt.ownerStops > 0
                          ? gt("{count, plural, one {# stop for you} other {# stops for you}}", {
                              count: attempt.ownerStops,
                            })
                          : null,
                        attempt.regressions !== null && attempt.regressions > 0
                          ? gt("{count, plural, one {# check broken} other {# checks broken}}", {
                              count: attempt.regressions,
                            })
                          : null,
                        attempt.costUsd === null ? null : formatUsd(attempt.costUsd, locale),
                      ]
                        .filter((part) => part !== null)
                        .join(" · ")}
                    </span>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function BenchLoading() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt("Loading the benchmarks")} className="flex flex-col gap-6">
      <Skeleton className="h-5 w-48" />
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}
