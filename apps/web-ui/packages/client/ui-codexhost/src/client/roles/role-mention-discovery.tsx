/** Composer `@role` mention provider ranked above Harnesses in the `@` menu. */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-model-selection/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { InputTriggerCandidate } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { formatDelegationMentionLink } from "@codexhost/shared-contracts/mentions";
import type { AgentRole } from "@codexhost/shared-contracts";
import { RoleAvatar, RoleBadgeGlyph, type IconProps } from "@deepseek-ai/dsh-client-ui-primitives";

const ROLE_MENTION_SOURCE = "codexhost-roles";
const ROLE_MENTION_AVATAR_SIZE = 24;

type RoleIconComponent = Exclude<InputTriggerCandidate["icon"], string | undefined>;
const roleIconCache = new Map<string, RoleIconComponent>();

/** Stable icon component per (avatar, accentColor) so menu filtering never remounts portraits. */
function roleMentionIcon(role: Pick<AgentRole, "avatar" | "accentColor">): RoleIconComponent {
  const key = `${role.avatar}\0${role.accentColor}`;
  const cached = roleIconCache.get(key);
  if (cached !== undefined) return cached;
  const RoleMentionAvatarIcon: RoleIconComponent = (_props: IconProps) => (
    <RoleAvatar
      avatar={role.avatar}
      accentColor={role.accentColor}
      size={ROLE_MENTION_AVATAR_SIZE}
      fallback={<RoleBadgeGlyph size={16} />}
    />
  );
  roleIconCache.set(key, RoleMentionAvatarIcon);
  return RoleMentionAvatarIcon;
}

export function registerRoleMentionDiscovery(ctx: Context): void {
  const tRoles = ctx.locale.bind("codexhostRoles");
  const tImport = ctx.locale.bind("codexhostImport");
  let retriedErrorEpoch: object | undefined;

  const isLocal = (id: SessionId) =>
    (ctx.sessions.list.getSnapshot().byId[id]?.projectionValues?.threadReference?.hostId ??
      "local") === "local";

  const harnessIdOf = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    return (
      (row?.blank ? row.projectionValues?.modelSelection?.next?.provider : undefined) ??
      row?.projectionValues?.harnessIdentity?.id
    );
  };

  const supportsRoleMentions = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    if (!row || ctx.sessions.subagentAddress(id) !== undefined) return false;
    if (!isLocal(id)) return false;
    if (row.blank) return harnessIdOf(id) != null;
    return row.projectionValues?.nativeDiscovery === true;
  };

  const harnessLabelOf = (harnessId: string): string => {
    const catalog = ctx.modelDirectories.harnessCatalog.getSnapshot().value;
    return (
      catalog?.groups.find((group) => group.id === harnessId)?.name ??
      catalog?.failures?.find((item) => item.id === harnessId)?.name ??
      catalog?.notInstalled?.find((item) => item.id === harnessId)?.name ??
      harnessId
    );
  };

  const input = (id: SessionId) => {
    const scope = ctx.sessions.scope(id);
    return scope?.get("conversation")?.input.for(scope);
  };

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: ROLE_MENTION_SOURCE,
        launcher: "command",
        launcherOrder: 25,
        order: 5,
        showGroupTitle: false,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        subscribeCandidates: (_session, listener) => {
          const offRoles = ctx.modelDirectories.roles.store.subscribe(listener);
          const offCatalog = ctx.modelDirectories.harnessCatalog.subscribe(listener);
          const offSessions = ctx.sessions.list.subscribe(listener);
          return () => {
            offRoles();
            offCatalog();
            offSessions();
          };
        },
        candidates: async ({ sessionId }, req) => {
          if (!supportsRoleMentions(sessionId)) return [];
          const snapshot = ctx.modelDirectories.roles.store.getSnapshot();
          let roles = snapshot.roles;
          if (snapshot.status === "idle") {
            roles = await ctx.modelDirectories.roles.load().catch(() => []);
            req.signal.throwIfAborted();
            if (!supportsRoleMentions(sessionId)) return [];
          } else if (
            snapshot.status === "error" &&
            req.menuEpoch !== undefined &&
            retriedErrorEpoch !== req.menuEpoch
          ) {
            retriedErrorEpoch = req.menuEpoch;
            roles = await ctx.modelDirectories.roles.refresh().catch(() => []);
            req.signal.throwIfAborted();
            if (!supportsRoleMentions(sessionId)) return [];
          }
          const query = req.query.trim().toLocaleLowerCase();
          return roles
            .filter((role) => {
              if (query.length === 0) return true;
              const harnessName = harnessLabelOf(role.harnessId);
              return `${role.name} ${role.slug} ${role.description} ${harnessName}`
                .toLocaleLowerCase()
                .includes(query);
            })
            .map((role) => {
              const harnessName = harnessLabelOf(role.harnessId);
              const trimmedDescription = role.description.trim();
              return {
                name: role.slug,
                label: role.name,
                showAlias: false,
                value: role.slug,
                section: tRoles("mention.section"),
                icon: roleMentionIcon(role),
                ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
                hint: harnessName,
              };
            });
        },
        onPick: (pick) => {
          const role = ctx.modelDirectories.roles.store
            .getSnapshot()
            .roles.find((candidate) => candidate.slug === pick.candidate.value);
          if (!supportsRoleMentions(pick.session.sessionId) || role === undefined) {
            input(pick.session.sessionId)?.notify("error", tImport("discovery.stale"));
            return "handled";
          }
          const ref = formatDelegationMentionLink({ roleSlug: role.slug, label: role.name });
          return {
            insert: {
              source: ROLE_MENTION_SOURCE,
              ref,
              label: role.name,
              appearance: "session",
              clipboardText: ref,
            },
          };
        },
      }),
    "ui-codexhost: role mention discovery",
  );
}
