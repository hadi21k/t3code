import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  FACTORY_BENCH_REPEATS,
  type FactoryBenchAttempt,
  type FactoryBenchCandidate,
  type FactoryBenchChange,
  type FactoryBenchDetail,
  type FactoryBenchList,
  type FactoryBenchMeasure,
  type FactoryBenchOptions,
  type FactoryBenchRow,
  type FactoryBenchSettings,
  type FactoryBenchSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon, GaugeIcon, PlusIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Field } from "~/components/settings/ScheduledTasksSettings";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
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
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  BENCH_ATTEMPT_WORDS,
  BENCH_GROUPS,
  BENCH_MEASURE_WORDS,
  BENCH_RESULT_WORDS,
  BENCH_STATUS_WORDS,
  BENCH_UNAVAILABLE_WORDS,
  benchFigureText,
} from "./factoryBench.logic";
import { newFactoryRequestId } from "./factoryBoard.logic";
import { type FactoryQueryView, useFactoryQuery } from "./factoryFailure";
import { FactoryInlineCode } from "./FactoryInlineCode";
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

/** Why a control cannot act now, said in a tooltip, as T3's inert settings controls do. */
function useLockReason(target: Ready, allowed: boolean): string | null {
  const gt = useGT();
  if (target.offline) return gt("Reconnect this environment to change benchmarks.");
  if (!allowed) return gt("This connection can't start or change benchmarks.");
  return null;
}

function Inert({
  reason,
  children,
}: {
  readonly reason: string | null;
  readonly children: ReactElement;
}) {
  if (reason === null) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{children}</TooltipTrigger>
      <TooltipPopup>{reason}</TooltipPopup>
    </Tooltip>
  );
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
  const lock = useLockReason(target, canStart);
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
            lock={lock}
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
  lock,
  onStart,
  onSaved,
}: {
  readonly target: Ready;
  readonly list: FactoryBenchList;
  readonly lock: string | null;
  readonly onStart: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-8">
      {list.benches.length === 0 ? (
        <Empty>
          <EmptyMedia variant="icon">
            <GaugeIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No benchmarks yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                A benchmark runs finished tasks again under another setup, three times each beside
                production, and shows which did better.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Inert reason={lock}>
              <Button disabled={lock !== null} onClick={onStart}>
                <PlusIcon />
                <T>New benchmark</T>
              </Button>
            </Inert>
          </EmptyContent>
        </Empty>
      ) : (
        <SettingsSection
          title={gt("Benchmarks", { $context: "section title" })}
          headerAction={
            <Inert reason={lock}>
              <Button size="xs" variant="ghost-muted" disabled={lock !== null} onClick={onStart}>
                <PlusIcon className="size-3" />
                <T>New benchmark</T>
              </Button>
            </Inert>
          }
        >
          {list.benches.map((bench) => (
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
          ))}
        </SettingsSection>
      )}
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

const whenOf = (createdAt: string, locale: string) =>
  new Date(createdAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });

function BenchLine({ bench }: { readonly bench: FactoryBenchSummary }) {
  const gt = useGT();
  const locale = useLocale();
  const usd = (value: number) => formatUsd(value, locale);
  const when = whenOf(bench.createdAt, locale);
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
  const lock = useLockReason(target, canSave);
  const save = useAtomCommand(factory.benchSettings, {
    label: "factory bench settings",
    reportFailure: false,
  });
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
        <Inert reason={lock}>
          <CapInput
            value={settings[key]}
            disabled={lock !== null}
            ariaLabel={title}
            onCommit={(value) => void apply({ ...settings, [key]: value })}
          />
        </Inert>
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
          <Inert reason={lock}>
            <Switch
              checked={settings.nightly}
              disabled={lock !== null}
              aria-label={gt("Run a nightly sample")}
              onCheckedChange={(on) => void apply({ ...settings, nightly: on })}
            />
          </Inert>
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
  const gt = useGT();
  const [text, setText] = useState(value === null ? "" : String(value));
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    const trimmed = text.trim();
    const parsed = trimmed === "" ? null : Number(trimmed);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed <= 0)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <InputGroup className="w-32">
        <InputGroupAddon>$</InputGroupAddon>
        <InputGroupInput
          inputMode="decimal"
          aria-label={ariaLabel}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          value={text}
          placeholder={gt("No cap")}
          onChange={(event) => setText(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      </InputGroup>
      {invalid ? (
        <p role="alert" className="text-xs text-destructive">
          <T>An amount above zero, or empty.</T>
        </p>
      ) : null}
    </div>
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

  const legend = "mb-1.5 text-sm font-medium";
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
            <div className="space-y-2">
              <p className="text-sm font-medium">
                <T>Could not load the cases</T>
              </p>
              <p role="alert" className="text-xs text-muted-foreground">
                {options.error}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={options.refresh}
                disabled={options.isPending}
              >
                <RefreshIcon size="md" refreshing={options.isPending} />
                <T>Retry</T>
              </Button>
            </div>
          )
        ) : (
          <div className="space-y-5">
            <fieldset disabled={busy}>
              <legend className={legend}>
                <T>Cases</T>
              </legend>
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
            </fieldset>
            <fieldset disabled={busy}>
              <legend className={legend}>
                <T>What to change</T>
              </legend>
              <div className="space-y-3">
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
                <Collapsible>
                  <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                    <ChevronDownIcon className="size-3.5" aria-hidden />
                    {changes === 0
                      ? gt("Agents: no changes")
                      : gt("Agents: {count, plural, one {# change} other {# changes}}", {
                          count: changes,
                        })}
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="mt-2 divide-y divide-border/50 rounded-lg border border-border/60">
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
                                  : modelName({
                                      instanceId: agent.model.instanceId,
                                      model: agent.model.model,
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
                  </CollapsiblePanel>
                </Collapsible>
              </div>
            </fieldset>
            <fieldset disabled={busy}>
              <Field
                label={gt("Usage cap")}
                hint={gt("US dollars at API prices; empty takes the project's cap")}
              >
                <InputGroup>
                  <InputGroupAddon>$</InputGroupAddon>
                  <InputGroupInput
                    inputMode="decimal"
                    value={cap}
                    placeholder={gt("No cap")}
                    onChange={(event) => setCap(event.target.value)}
                  />
                </InputGroup>
              </Field>
              {capInvalid ? (
                <p role="alert" className="mt-1.5 text-xs text-destructive">
                  <T>The cap is an amount above zero, or empty.</T>
                </p>
              ) : null}
            </fieldset>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        {data !== null && cases.size === 0 ? (
          <p className="me-auto self-center text-2xs text-muted-foreground">
            <T>Choose at least one case</T>
          </p>
        ) : null}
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
  const locale = useLocale();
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
  const lock = useLockReason(target, canCancel);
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
        {detail.data === null
          ? gt("Benchmark")
          : gt("Benchmark, {when}", { when: whenOf(detail.data.summary.createdAt, locale) })}
      </span>
    </span>
  );
  const stop = async () => {
    const message = gt(
      "Cancel this benchmark? Runs not finished yet will not run, and it cannot be resumed.",
    );
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    const result = await cancel({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId, benchId },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not cancel the benchmark"), result);
      return;
    }
    toastManager.add({ type: "success", title: gt("Benchmark cancelled") });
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
            <Inert reason={lock}>
              <Button
                size="sm"
                variant="ghost-muted"
                disabled={lock !== null}
                onClick={() => void stop()}
              >
                <T>Cancel benchmark</T>
              </Button>
            </Inert>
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

/** A row's verdict word: only a spread that decides names a winner. */
const verdictOf = (row: FactoryBenchRow, running: boolean): "better" | "worse" | "wait" | "none" =>
  row.result === "better" || row.result === "worse"
    ? row.result
    : running &&
        ((row.baseline?.repeats ?? 0) < FACTORY_BENCH_REPEATS ||
          (row.candidate?.repeats ?? 0) < FACTORY_BENCH_REPEATS)
      ? "wait"
      : "none";

function BenchDetailView({
  detail,
  target,
}: {
  readonly detail: FactoryBenchDetail;
  readonly target: Ready;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const modelName = useFactoryModelName(target.environmentId, target.projectId);
  const usd = (value: number) => formatUsd(value, locale);
  const duration = (ms: number) => formatDuration(ms, m);
  const summary = detail.summary;
  const running = summary.status === "running";
  const unrun = detail.attempts.filter(
    (attempt) => attempt.status === "skipped" || attempt.status === "waiting",
  ).length;
  const nightly = summary.kind === "nightly";
  const sideWords = {
    production:
      detail.baseline === "last-night"
        ? gt("Last night", { $context: "benchmark column: the previous nightly run" })
        : gt("Production", { $context: "benchmark column: the production setup" }),
    candidate: nightly
      ? gt("Tonight", { $context: "benchmark column: this nightly run" })
      : gt("Candidate", { $context: "benchmark column: the setup being tried" }),
  };
  const rowOf = (measure: FactoryBenchMeasure) =>
    detail.rows.find((row) => row.measure === measure);
  const list = (measures: ReadonlyArray<FactoryBenchMeasure>) =>
    new Intl.ListFormat(locale, { type: "conjunction" }).format(
      measures.map((measure) => m(BENCH_MEASURE_WORDS[measure]).toLowerCase()),
    );
  const better = detail.rows.filter((row) => row.result === "better").map((row) => row.measure);
  const worse = detail.rows.filter((row) => row.result === "worse").map((row) => row.measure);
  const waiting = detail.rows.some((row) => verdictOf(row, running) === "wait");
  const headline = waiting
    ? gt("Waiting for runs: {done} of {total} finished.", {
        done: summary.attempts.done,
        total: summary.attempts.total,
      })
    : better.length === 0 && worse.length === 0
      ? nightly
        ? gt("No clear change since last night.")
        : gt("No clear winner: the candidate's figures are within production's range.")
      : better.length > 0 && worse.length > 0
        ? gt("The candidate did better on {better}, and worse on {worse}.", {
            better: list(better),
            worse: list(worse),
          })
        : better.length > 0
          ? gt("The candidate did better on {better}.", { better: list(better) })
          : gt("The candidate did worse on {worse}.", { worse: list(worse) });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium whitespace-normal text-foreground">
          <BenchTitle bench={summary} target={target} />
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <BenchStatusBadge status={summary.status} />
          <BenchLine bench={summary} />
        </div>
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
      ) : summary.status === "cancelled" || summary.status === "failed" ? (
        <Alert variant="warning">
          <AlertTitle>
            {summary.status === "cancelled" ? <T>Cancelled</T> : <T>Stopped on an error</T>}
          </AlertTitle>
          <AlertDescription>
            {summary.attempts.done === 0
              ? gt("No run finished, so there is nothing to compare.")
              : gt(
                  "{count, plural, one {# run did} other {# runs did}} not run; the comparison uses the runs that finished.",
                  { count: unrun },
                )}
          </AlertDescription>
        </Alert>
      ) : null}
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Comparison</T>
        </h2>
        <p className="text-sm text-foreground">{headline}</p>
        {detail.baseline === "none" ? (
          <p className="text-sm text-muted-foreground">
            <T>This is the first nightly sample; the next one is compared with it.</T>
          </p>
        ) : null}
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th scope="col" className="w-full py-2 pl-2 text-left font-normal">
                <T>Measure</T>
              </th>
              <th scope="col" className="py-2 pl-6 font-normal">
                {sideWords.production}
              </th>
              <th scope="col" className="py-2 pl-6 font-normal">
                {sideWords.candidate}
              </th>
              <th scope="col" className="py-2 pr-2 pl-6 font-normal whitespace-nowrap">
                {nightly ? gt("Tonight against last night") : gt("Candidate against production")}
              </th>
            </tr>
          </thead>
          {BENCH_GROUPS.map((group) => (
            <tbody key={group.id}>
              <tr>
                <th
                  scope="colgroup"
                  colSpan={4}
                  className="pt-4 pb-1 pl-2 text-left text-xs font-medium text-muted-foreground"
                >
                  {m(group.title)}
                </th>
              </tr>
              {group.measures.map((measure) => {
                const row = rowOf(measure);
                if (row === undefined) return null;
                const verdict = verdictOf(row, running);
                const pricing = measure === "costUsd" && detail.pendingCost > 0;
                return (
                  <tr
                    key={measure}
                    className="border-b border-border/50 text-right text-muted-foreground tabular-nums"
                  >
                    <th scope="row" className="py-2.5 pl-2 text-left font-normal text-foreground">
                      {m(BENCH_MEASURE_WORDS[measure])}
                    </th>
                    <td className="py-2.5 pl-6 align-top whitespace-nowrap">
                      <BenchFigure
                        text={benchFigureText(measure, row.baseline, locale, duration)}
                        pricing={pricing}
                      />
                    </td>
                    <td className="py-2.5 pl-6 align-top whitespace-nowrap">
                      <BenchFigure
                        text={benchFigureText(measure, row.candidate, locale, duration)}
                        pricing={pricing}
                      />
                    </td>
                    <td className="py-2.5 pr-2 pl-6 align-top whitespace-nowrap">
                      {verdict === "better" || verdict === "worse" ? (
                        <Badge size="sm" variant={verdict === "better" ? "success" : "error"}>
                          {m(BENCH_RESULT_WORDS[verdict])}
                        </Badge>
                      ) : (
                        <span className="text-xs">
                          {verdict === "wait"
                            ? gt("Waiting for runs")
                            : m(BENCH_RESULT_WORDS.unclear)}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <p>
            <T>
              Each figure is the average of its repeats, with the lowest and highest beneath. When a
              difference is smaller than that range, neither side wins.
            </T>
          </p>
          <p>
            {gt("Every run is graded by the same fixed reviewer, on {model}.", {
              model: modelName({ instanceId: "", model: detail.reference.model }),
            })}
            {detail.pendingCost > 0
              ? ` ${gt(
                  "Cost is still being added for {count, plural, one {# step} other {# steps}}.",
                  { count: detail.pendingCost },
                )}`
              : null}
          </p>
        </div>
      </section>
      <BenchRuns attempts={detail.attempts} sideWords={sideWords} />
    </div>
  );
}

function BenchFigure({
  text,
  pricing,
}: {
  readonly text: { readonly mean: string; readonly low: string; readonly high: string } | null;
  readonly pricing: boolean;
}) {
  const gt = useGT();
  if (text === null) {
    if (pricing)
      return (
        <span className="text-xs">
          {gt("Being priced", { $context: "a benchmark cost Claude has not written yet" })}
        </span>
      );
    return (
      <span>
        <span aria-hidden>-</span>
        <span className="sr-only">
          <T>No figure</T>
        </span>
      </span>
    );
  }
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
  const byCase = new Map<string, { title: string; runs: Array<FactoryBenchAttempt> }>();
  for (const attempt of attempts) {
    const group = byCase.get(attempt.caseId) ?? { title: attempt.caseTitle, runs: [] };
    group.runs.push(attempt);
    byCase.set(attempt.caseId, group);
  }
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground">
        <T>Runs</T>
      </h2>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th scope="col" className="py-2 pl-2 font-normal whitespace-nowrap">
              <T context="column heading: production or candidate">Setup</T>
            </th>
            <th scope="col" className="py-2 pl-6 text-right font-normal">
              <T context="column heading: which repeat of the case">Run</T>
            </th>
            <th scope="col" className="w-full py-2 pr-2 pl-6 font-normal">
              <T context="column heading: how the run was graded">Grade</T>
            </th>
          </tr>
        </thead>
        {[...byCase.entries()].map(([caseId, group]) => (
          <tbody key={caseId}>
            <tr>
              <th
                scope="colgroup"
                colSpan={3}
                className="pt-4 pb-1 pl-2 text-left text-xs font-medium whitespace-normal text-muted-foreground"
              >
                {group.title}
              </th>
            </tr>
            {group.runs.map((attempt) => (
              <tr
                key={`${attempt.side}:${attempt.repeat}`}
                className="border-b border-border/50 align-top text-muted-foreground"
              >
                <td className="py-2.5 pl-2 whitespace-nowrap text-foreground">
                  {sideWords[attempt.side]}
                </td>
                <td className="py-2.5 pl-6 text-right tabular-nums">{attempt.repeat}</td>
                <td className="py-2.5 pr-2 pl-6">
                  {attempt.reason === "paused" ? (
                    <span className="block whitespace-normal text-warning-foreground">
                      <T>Stopped on an error. Cancel the benchmark to end it.</T>
                    </span>
                  ) : attempt.status !== "graded" ? (
                    m(BENCH_ATTEMPT_WORDS[attempt.status])
                  ) : (
                    <div className="flex flex-col gap-1">
                      <span className="flex flex-wrap items-baseline gap-x-2">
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
                              ? gt(
                                  "{count, plural, one {# stop for you} other {# stops for you}}",
                                  { count: attempt.ownerStops },
                                )
                              : null,
                            attempt.regressions !== null && attempt.regressions > 0
                              ? gt(
                                  "{count, plural, one {# check broken} other {# checks broken}}",
                                  { count: attempt.regressions },
                                )
                              : null,
                            attempt.costUsd === null ? null : formatUsd(attempt.costUsd, locale),
                          ]
                            .filter((part) => part !== null)
                            .join(" · ")}
                        </span>
                      </span>
                      {attempt.summary === null ? null : (
                        <Collapsible>
                          <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                            <ChevronDownIcon className="size-3.5" aria-hidden />
                            <T>The reviewer's notes</T>
                          </CollapsibleTrigger>
                          <CollapsiblePanel>
                            <p className="mt-1 text-xs whitespace-normal text-muted-foreground">
                              <FactoryInlineCode text={attempt.summary} />
                            </p>
                          </CollapsiblePanel>
                        </Collapsible>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        ))}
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
