import type { ActivityDTO, RepoMetricDTO } from "@symphony-board/contract";
import { commitBranches } from "./model.ts";
import type { ActorIndex } from "./rail-stats.ts";
import { externalWebUrl, type ProviderEntity, type ProviderLinkSource } from "../../../shared/provider-links.ts";

export interface EntityDestination { sourceId: string; entity: ProviderEntity; label: string }

export function linkSource(sourceId: string | null | undefined, sources: ReadonlyMap<string, ProviderLinkSource>): ProviderLinkSource | null {
  if (!sourceId) return null;
  const configured = sources.get(sourceId);
  if (configured) return configured;
  const match = /^(github|gitlab):([^|]+)$/.exec(sourceId);
  return match ? { kind: match[1]!, host: match[2]! } : null;
}

type DestinationIndex = Map<string, Map<string, EntityDestination>>;

// Built once per activity list. The Commits rail asks for every branch and author
// on each render, and scanning a long range for each one froze the page (#951).
// The lists come from the contract or a memo and are never changed in place.
const branchIndexes = new WeakMap<readonly ActivityDTO[], DestinationIndex>();
const actorIndexes = new WeakMap<readonly ActivityDTO[], WeakMap<ActorIndex, DestinationIndex>>();

function addDestination(index: DestinationIndex, name: string, key: string, destination: EntityDestination): void {
  const rows = index.get(name) ?? new Map<string, EntityDestination>();
  rows.set(key, destination);
  index.set(name, rows);
}

function indexBranches(activities: readonly ActivityDTO[]): DestinationIndex {
  const index: DestinationIndex = new Map();
  for (const activity of activities) {
    if (!activity.project_path) continue;
    for (const branch of commitBranches(activity)) {
      addDestination(index, branch, `${activity.source_id}|${activity.project_path}`, {
        sourceId: activity.source_id, label: `${activity.project_path} · ${activity.source_id}`,
        entity: { kind: "branch", projectPath: activity.project_path, ref: branch } });
    }
  }
  return index;
}

function indexActors(activities: readonly ActivityDTO[], actors: ActorIndex): DestinationIndex {
  const index: DestinationIndex = new Map();
  for (const activity of activities) {
    if (!activity.actor) continue;
    const url = typeof activity.details?.actor_profile_url === "string" ? activity.details.actor_profile_url : null;
    addDestination(index, actors.canonical.get(activity.actor) ?? activity.actor, `${activity.source_id}|${activity.actor}|${url ?? ""}`, {
      sourceId: activity.source_id, label: `${activity.actor} · ${activity.source_id}`,
      entity: { kind: "profile", username: activity.kind === "commit" ? null : activity.actor, url } });
  }
  return index;
}

// Aggregate labels can refer to multiple repositories/provider accounts. Retain
// every candidate; the component deduplicates exact URLs rather than picking an
// arbitrary first row as the destination.
export function branchDestinations(activities: readonly ActivityDTO[], branch: string): EntityDestination[] {
  let index = branchIndexes.get(activities);
  if (!index) branchIndexes.set(activities, index = indexBranches(activities));
  return [...(index.get(branch)?.values() ?? [])];
}

export function actorDestinations(activities: readonly ActivityDTO[], name: string, actors: ActorIndex): EntityDestination[] {
  let byActors = actorIndexes.get(activities);
  if (!byActors) actorIndexes.set(activities, byActors = new WeakMap());
  let index = byActors.get(actors);
  if (!index) byActors.set(actors, index = indexActors(activities, actors));
  return [...(index.get(name)?.values() ?? [])];
}

export function profileIndex(metrics: readonly Pick<RepoMetricDTO, "source_id" | "top_actors">[]): ReadonlyMap<string, string> {
  const urls = new Map<string, Set<string>>();
  for (const metric of metrics) for (const actor of metric.top_actors ?? []) {
    const url = externalWebUrl(actor.profile_url);
    if (!url) continue;
    for (const name of [actor.actor, actor.display_name, ...(actor.aliases ?? [])]) {
      const key = `${metric.source_id}|${name}`;
      const set = urls.get(key) ?? new Set<string>();
      set.add(url); urls.set(key, set);
    }
  }
  return new Map([...urls].filter(([, values]) => values.size === 1).map(([key, values]) => [key, [...values][0]!]));
}
