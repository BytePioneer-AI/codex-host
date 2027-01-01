/** Modal for scanning installed local Agents and toggling the Artifacts auto-bind policy. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { BottomSheet, Button } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactAgentPolicyEntry, ArtifactPolicyAgentId } from "@codexhost/shared-contracts";
import { applyArtifactAgentPolicies, scanArtifactAgentPolicies } from "../artifacts-api-extra.ts";
import type { ArtifactsTranslate } from "../locales.ts";

export interface ArtifactAgentPolicyModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactAgentPolicyModal({
  open,
  onClose,
  onNotify,
  t,
}: ArtifactAgentPolicyModalProps): ReactNode {
  const [agents, setAgents] = useState<readonly ArtifactAgentPolicyEntry[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<ArtifactPolicyAgentId>>(new Set());
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError(null);
    void scanArtifactAgentPolicies()
      .then((res) => {
        if (!active) return;
        setAgents(res.agents);
        setSelected(
          new Set(
            res.agents.filter((a) => a.detected && a.status !== "unconfigured").map((a) => a.id),
          ),
        );
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : t("policy.loadFailed"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, t]);

  const toggleAgent = useCallback((id: ArtifactPolicyAgentId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleApply = useCallback(async () => {
    setApplying(true);
    setError(null);
    try {
      const enableAgentIds = agents
        .filter((a) => a.detected && selected.has(a.id))
        .map((a) => a.id);
      const disableAgentIds = agents
        .filter((a) => a.detected && !selected.has(a.id) && a.status !== "unconfigured")
        .map((a) => a.id);
      await applyArtifactAgentPolicies({ enableAgentIds, disableAgentIds });
      onNotify(t("policy.applied"), "success");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("policy.applyFailed"));
    } finally {
      setApplying(false);
    }
  }, [agents, onClose, onNotify, selected, t]);

  const statusLabel = (status: ArtifactAgentPolicyEntry["status"]): string => {
    switch (status) {
      case "not_installed":
        return t("policy.statusNotInstalled");
      case "unconfigured":
        return t("policy.statusUnconfigured");
      case "enabled":
        return t("policy.statusEnabled");
      case "outdated":
        return t("policy.statusOutdated");
    }
  };

  return (
    <BottomSheet open={open} title={t("policy.title")} onClose={onClose} dataSheet="agent-policy">
      <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "4px 0 8px" }}>
        <p style={{ margin: 0, fontSize: 13, opacity: 0.8 }}>{t("policy.description")}</p>
        {loading && <div style={{ fontSize: 13 }}>{t("policy.loading")}</div>}
        {error !== null && (
          <div style={{ fontSize: 13, color: "var(--ch-danger, #d93025)" }}>{error}</div>
        )}
        {!loading && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {agents.map((agent) => (
              <label
                key={agent.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid var(--ch-border, rgba(128,128,128,0.2))",
                  opacity: agent.detected ? 1 : 0.55,
                  cursor: agent.detected ? "pointer" : "not-allowed",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    disabled={!agent.detected || applying}
                    checked={selected.has(agent.id)}
                    onChange={() => toggleAgent(agent.id)}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{agent.displayName}</div>
                    <div
                      style={{
                        fontSize: 11,
                        opacity: 0.7,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {agent.configPath}
                    </div>
                  </div>
                </div>
                <span style={{ fontSize: 11, opacity: 0.8, flexShrink: 0 }}>
                  {statusLabel(agent.status)}
                </span>
              </label>
            ))}
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={applying}>
            {t("action.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleApply()}
            disabled={loading || applying}
          >
            {applying ? t("policy.applying") : t("policy.apply")}
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}
