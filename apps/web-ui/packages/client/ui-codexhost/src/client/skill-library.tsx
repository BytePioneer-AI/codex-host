import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { InputTriggerCandidate } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { IconSkillOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatSkillReference,
  SKILL_REFERENCE_SOURCE,
} from "@codexhost/shared-contracts/skill-reference";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts/remote-peers";
import type { LibrarySkill, SkillsListResult } from "@codexhost/shared-contracts";
import { skillLibraryApi } from "./api.ts";
import { SessionCatalogCache } from "./session-catalog-cache.ts";

function skillsResultsEqual(left: SkillsListResult, right: SkillsListResult): boolean {
  if (left.revision !== right.revision || left.complete !== right.complete) return false;
  const aWarnings = left.warnings ?? [];
  const bWarnings = right.warnings ?? [];
  if (aWarnings.length !== bWarnings.length) return false;
  for (let i = 0; i < aWarnings.length; i++) {
    if (aWarnings[i] !== bWarnings[i]) return false;
  }
  if (left.skills.length !== right.skills.length) return false;
  for (let i = 0; i < left.skills.length; i++) {
    const a = left.skills[i];
    const b = right.skills[i];
    if (
      a?.name !== b?.name ||
      a?.path !== b?.path ||
      a?.scope !== b?.scope ||
      a?.source !== b?.source ||
      a?.description !== b?.description
    ) {
      return false;
    }
  }
  return true;
}

/** Local-only SWR snapshot per session; remote Peers refresh fresh per menu open. */
export function registerSkillLibrary(ctx: Context): void {
  const connection = ctx.get("connection") as ConnectionHandle;
  const selected = new WeakMap<InputTriggerCandidate, { skill: LibrarySkill; token: object }>();
  const listeners = new Set<() => void>();
  let generation = 0;
  const t = ctx.locale.bind("codexhostImport");
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const isLocal = (id: SessionId) =>
    (ctx.sessions.list.getSnapshot().byId[id]?.projectionValues?.threadReference?.hostId ??
      "local") === "local";
  const connectionStateOf = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    return (
      row?.projectionValues?.nativeConnection?.state ?? row?.projectionValues?.remoteHost?.state
    );
  };
  const keyOf = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    const identityId = row?.projectionValues?.harnessIdentity?.id ?? "";
    const draftProvider = row?.blank
      ? (row.projectionValues?.modelSelection?.next?.provider ?? "")
      : "";
    return `${generation}\0${connectionStateOf(id) ?? ""}\0${identityId}\0${draftProvider}\0${row?.blank ? "1" : "0"}`;
  };
  const supported = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    const hostId = row?.projectionValues?.threadReference?.hostId ?? "local";
    const allowedHost = hostId === "local" || hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX);
    const harnessId =
      (row?.blank ? row.projectionValues?.modelSelection?.next?.provider : undefined) ??
      row?.projectionValues?.harnessIdentity?.id;
    return (
      !!row &&
      !!harnessId &&
      harnessId !== "codex" &&
      (row.blank || row.projectionValues?.nativeDiscovery === true) &&
      allowedHost &&
      ctx.sessions.subagentAddress(id) === undefined
    );
  };
  const cache = new SessionCatalogCache<SkillsListResult>({
    keyOf,
    allowSwr: isLocal,
    fetch: (id) => skillLibraryApi.list(id),
    equals: skillsResultsEqual,
    onChange: changed,
  });
  ctx.effect(() =>
    connection.generation.subscribe(() => {
      generation++;
      cache.clear();
      changed();
    }),
  );
  ctx.effect(() =>
    ctx.remote.$on("codexhost/skills/changed", () => {
      cache.markStale();
    }),
  );
  ctx.effect(() =>
    ctx.sessions.list.subscribe(() => {
      cache.reconcileKeys();
    }),
  );
  const buildSkillRows = (
    result: SkillsListResult,
    snapshotToken: object,
    query: string,
    revalidateError?: unknown,
  ): { rows: InputTriggerCandidate[]; matchCount: number } => {
    const rows: InputTriggerCandidate[] = result.skills
      .filter((skill) =>
        `${skill.name} ${skill.description ?? ""}`.toLocaleLowerCase().includes(query),
      )
      .map((skill) => {
        const row: InputTriggerCandidate = {
          name: skill.name,
          value: skill.path,
          section: t("discovery.skills"),
          icon: IconSkillOutlineRegular,
          description: `${skill.scope === "project" ? t("skills.project") : t("skills.global")} · ${skill.source} · ${skill.path}${skill.description ? ` — ${skill.description}` : ""}`,
        };
        selected.set(row, { skill, token: snapshotToken });
        return row;
      });
    const matchCount = rows.length;
    if (revalidateError !== undefined)
      rows.push({
        name: t("skills.retry"),
        value: "retry",
        section: t("discovery.skills"),
        description: `${t("skills.failed")} ${revalidateError instanceof Error ? revalidateError.message : String(revalidateError)}`,
      });
    if (!result.complete && !query)
      rows.push({
        name: t("skills.loading"),
        disabledReason: t("skills.loading"),
        section: t("discovery.skills"),
      });
    if (result.warnings?.length)
      rows.push({
        name: t("skills.warnings"),
        disabledReason: result.warnings.join("\n"),
        description: result.warnings.join("\n"),
        section: t("discovery.skills"),
      });
    return { rows, matchCount };
  };
  ctx.effect(() =>
    ctx.inputTriggers.registerSource({
      trigger: "/",
      aliases: ["@", "#"],
      name: SKILL_REFERENCE_SOURCE,
      order: 30,
      launcher: "command",
      showGroupTitle: false,
      codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
      warm: ({ sessionId }) => {
        if (!supported(sessionId) || !connection.generation.getSnapshot()) return;
        cache.warm(sessionId);
      },
      subscribeCandidates: ({ sessionId }, listener) => {
        listeners.add(listener);
        const off = ctx.sessions.list.subscribe(listener);
        return () => {
          listeners.delete(listener);
          cache.delete(sessionId);
          off();
        };
      },
      candidates: async ({ sessionId }, req) => {
        if (!supported(sessionId)) return [];
        const query = req.query.toLocaleLowerCase();
        const entry = cache.ensure(sessionId, req.menuEpoch);
        const shouldRevalidate = cache.needsRevalidation(entry, req.menuEpoch);
        if (entry.resolved !== undefined && entry.snapshotToken !== undefined) {
          const { rows, matchCount } = buildSkillRows(
            entry.resolved,
            entry.snapshotToken,
            query,
            shouldRevalidate || entry.inFlight !== undefined ? undefined : entry.lastError?.error,
          );
          if (
            query.length > 0 &&
            matchCount === 0 &&
            (shouldRevalidate || entry.inFlight !== undefined)
          ) {
            try {
              const fresh = await cache.fetch(sessionId, entry, req.menuEpoch);
              if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
              return buildSkillRows(fresh, entry.snapshotToken ?? {}, query, entry.lastError?.error)
                .rows;
            } catch (error) {
              if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
              return buildSkillRows(entry.resolved, entry.snapshotToken, query, error).rows;
            }
          }
          if (shouldRevalidate) {
            void cache.fetch(sessionId, entry, req.menuEpoch, true).catch(() => undefined);
          } else if (entry.inFlight !== undefined) {
            cache.notifyOnSettle(entry);
          }
          return rows;
        }
        try {
          if (
            entry.lastError &&
            req.menuEpoch !== undefined &&
            entry.lastError.epoch === req.menuEpoch &&
            !entry.needsRevalidate
          ) {
            throw entry.lastError.error;
          }
          const fresh = await cache.fetch(sessionId, entry, req.menuEpoch);
          if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
          return buildSkillRows(fresh, entry.snapshotToken ?? {}, query).rows;
        } catch (error) {
          if (cache.get(sessionId) !== entry) return [];
          return [
            {
              name: t("skills.retry"),
              value: "retry",
              section: t("discovery.skills"),
              description: `${t("skills.failed")} ${error instanceof Error ? error.message : String(error)}`,
            },
          ];
        }
      },
      onPick: (pick) => {
        const id = pick.session.sessionId;
        if (!supported(id)) return "handled";
        if (pick.candidate.value === "retry") {
          cache.delete(id);
          return "refresh";
        }
        const selectedSkill = selected.get(pick.candidate);
        if (!selectedSkill || !cache.isCurrentToken(id, selectedSkill.token)) return "handled";
        const skill = selectedSkill.skill;
        const ref = formatSkillReference(skill);
        return {
          insert: {
            source: SKILL_REFERENCE_SOURCE,
            ref,
            label: skill.name,
            appearance: "skill",
            clipboardText: ref,
          },
        };
      },
    }),
  );
}
