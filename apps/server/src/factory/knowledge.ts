/**
 * A project's knowledge (D55): short entries its agents keep for the agents after them. Pure
 * helpers for merging entries and for the part of a stage's brief that carries them.
 */

import type { FactoryKnowledgeSource } from "@t3tools/contracts";

export interface KnowledgeEntry {
  readonly id: string;
  readonly topic: string;
  readonly text: string;
  readonly source: FactoryKnowledgeSource;
  readonly updatedAt: string;
  readonly uses: number;
}

/** Characters of entries a brief carries in full; the rest are shortened, never left out. */
export const KNOWLEDGE_FULL_BUDGET = 6000;
/** Characters a shortened entry keeps of its text. */
const SHORTENED_CHARS = 100;
/** Characters of shortened lines; past them an entry is named by its topic only. */
const SHORTENED_BUDGET = 3000;

/** Entries one stage may save at once. */
const MAX_ENTRIES_PER_SAVE = 20;

/** Two topics that differ only in case, spacing or punctuation are the same subject. */
export const topicKeyOf = (topic: string) =>
  topic
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** What an agent may send: trimmed, within the stored limits, empty entries left out. */
export const cleanEntries = (
  entries: ReadonlyArray<{ readonly topic: string; readonly text: string }>,
  limit: number = MAX_ENTRIES_PER_SAVE,
) => {
  const byTopic = new Map<string, { topic: string; text: string }>();
  for (const entry of entries) {
    const topic = clip(entry.topic.replace(/\s+/g, " ").trim(), 80);
    const text = clip(entry.text.trim(), 600);
    if (topicKeyOf(topic).length === 0 || text.length === 0) continue;
    // The last entry on a topic wins, as a later save would.
    byTopic.set(topicKeyOf(topic), { topic, text });
  }
  // One result adds a few entries, never enough to push out what the project already keeps.
  return [...byTopic.values()].slice(0, limit);
};

const sourceText = (source: FactoryKnowledgeSource) =>
  source.kind === "agent"
    ? `${source.task}, ${source.stage}`
    : source.kind === "owner"
      ? "the owner"
      : "an imported setup";

/** The order a brief carries entries in: the most recently confirmed first. */
const rankEntries = (entries: ReadonlyArray<KnowledgeEntry>) =>
  entries.toSorted((a, b) =>
    a.updatedAt === b.updatedAt ? b.uses - a.uses : a.updatedAt < b.updatedAt ? 1 : -1,
  );

/**
 * The brief's section body for a project's knowledge, or null when it has none. Entries past the
 * budget are shortened, and past that named by topic, so an agent always knows they exist.
 */
export function knowledgeBriefOf(entries: ReadonlyArray<KnowledgeEntry>): string | null {
  if (entries.length === 0) return null;
  const full: Array<string> = [];
  const shortened: Array<string> = [];
  const named: Array<string> = [];
  let used = 0;
  let shortUsed = 0;
  for (const entry of rankEntries(entries)) {
    const text = entry.text.replaceAll("\n", " ");
    const line = `- ${entry.topic} (from ${sourceText(entry.source)}): ${text}`;
    if (
      shortened.length === 0 &&
      named.length === 0 &&
      used + line.length <= KNOWLEDGE_FULL_BUDGET
    ) {
      full.push(line);
      used += line.length;
      continue;
    }
    const short = `- ${entry.topic}: ${clip(text, SHORTENED_CHARS)}`;
    if (named.length === 0 && shortUsed + short.length <= SHORTENED_BUDGET) {
      shortened.push(short);
      shortUsed += short.length;
      continue;
    }
    named.push(entry.topic);
  }
  return [
    "What earlier agents of this project found and kept for you. Rely on it, and check what you depend on: an entry can be out of date.",
    "",
    ...full,
    ...(shortened.length === 0
      ? []
      : [
          "",
          `Older entries, shortened to keep this brief small (${shortened.length}):`,
          ...shortened,
        ]),
    ...(named.length === 0
      ? []
      : ["", `Oldest entries, by topic only (${named.length}): ${named.join("; ")}.`]),
  ].join("\n");
}

/** What every stage is told about keeping knowledge, in its result instructions. */
export const KNOWLEDGE_SAVE_TEXT = [
  "Before you return, put in `knowledge` what the next agent on this project would need and could not quickly find: how to build, run or test it, where its logs and tests are, a command that works, a trap you hit, a fact the owner gave. Do it also when your stage failed: the trap you hit is often the most useful entry.",
  "Each entry is a short `topic` and a `text` of a few sentences at most, true for the project rather than for this task. To correct or extend an entry, send it again with the same topic: it replaces the old one. Leave `knowledge` empty when you learned nothing new.",
].join("\n");
