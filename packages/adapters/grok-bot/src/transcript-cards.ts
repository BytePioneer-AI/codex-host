// SPDX-License-Identifier: LGPL-3.0-only

export type GrokApprovalKind =
  "auto-review" | "local-tool" | "connector-grant" | "virtual-card" | "messaging-card";

export type GrokApprovalDecisionOption = "allow_once" | "allow_always" | "deny" | "deny_always";

export interface GrokPendingApproval {
  readonly id: string;
  readonly key: string;
  readonly kind: GrokApprovalKind;
  readonly agentId: string;
  readonly sessionId?: string | undefined;
  readonly entryId: string;
  readonly requestId: string;
  readonly cardVersion?: number | undefined;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly reason?: string | undefined;
  readonly host?: string | undefined;
  readonly decisionOptions: readonly GrokApprovalDecisionOption[];
  readonly approvedCommand?: string | undefined;
}

export interface GrokQuestionOption {
  readonly value: string;
  readonly label: string;
}

export interface GrokFormField {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly multiline: boolean;
  readonly placeholder?: string | undefined;
  readonly options?: readonly GrokQuestionOption[] | undefined;
}

export interface GrokPendingQuestion {
  readonly id: string;
  readonly key: string;
  readonly kind:
    "widget" | "user-form" | "secret-request" | "messaging-card-choice" | "messaging-card-form";
  readonly agentId: string;
  readonly sessionId?: string | undefined;
  readonly entryId: string;
  readonly cardVersion?: number | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly options?: readonly GrokQuestionOption[] | undefined;
  readonly fields?: readonly GrokFormField[] | undefined;
  readonly placeholder?: string | undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function parseFormFields(rawFields: unknown[]): GrokFormField[] {
  const out: GrokFormField[] = [];
  for (let index = 0; index < rawFields.length; index += 1) {
    const fieldObj = asRecord(rawFields[index]);
    if (!fieldObj) continue;
    const id = asString(fieldObj["id"] ?? fieldObj["name"] ?? `field_${index}`).trim();
    const label = asString(fieldObj["label"] ?? id).trim();
    if (!id || !label) continue;
    const fieldType = asString(fieldObj["type"]).toLowerCase();
    const secret = Boolean(
      fieldObj["secret"] || fieldType === "password" || fieldType === "secret",
    );
    const multiline = fieldType === "textarea" || fieldType === "multiline";
    const required = Boolean(fieldObj["required"]);
    const placeholder =
      asString(fieldObj["placeholder"] ?? fieldObj["description"]).trim() || undefined;
    const rawOptions = Array.isArray(fieldObj["options"]) ? fieldObj["options"] : [];
    const options: GrokQuestionOption[] = [];
    for (const option of rawOptions) {
      if (typeof option === "string" && option.trim()) {
        options.push({ value: option.trim(), label: option.trim() });
        continue;
      }
      const optObj = asRecord(option);
      if (!optObj) continue;
      const val = asString(optObj["id"] ?? optObj["value"] ?? optObj["label"]).trim();
      const optLabel = asString(optObj["label"] ?? optObj["text"] ?? val).trim();
      if (val && optLabel) options.push({ value: val, label: optLabel });
    }
    out.push({
      id,
      label,
      required,
      secret,
      multiline,
      placeholder,
      options: options.length > 0 ? options : undefined,
    });
  }
  return out;
}

export function extractGrokApproval(
  entry: Record<string, unknown>,
  agentId: string,
  sessionId?: string,
): { pending?: GrokPendingApproval | undefined; settledKey?: string | undefined } {
  const msg = asRecord(entry["message"]);
  const msgType = asString(msg?.["type"] ?? entry["type"]);
  if (!msg && !msgType) return {};
  const entryId = asString(entry["id"] ?? entry["entry_id"] ?? entry["entryId"]);

  if (msgType === "auto-review-approval" || msg?.["approval"]) {
    const obj = asRecord(msg?.["approval"] ?? entry["approval"]) ?? {};
    const requestId = asString(obj["requestId"] ?? obj["request_id"] ?? obj["id"] ?? entryId);
    const status = asString(obj["status"] ?? obj["resolution"]).toLowerCase();
    const key = `auto-review:${agentId}:${requestId}`;
    if (status && status !== "pending" && status !== "unspecified" && status !== "0") {
      return { settledKey: key };
    }
    return {
      pending: {
        id: `${key}:${entryId}`,
        key,
        kind: "auto-review",
        agentId,
        sessionId,
        entryId,
        requestId,
        title: asString(obj["title"]).trim() || "Auto-review approval request",
        detail:
          asString(obj["command"] ?? obj["summary"] ?? obj["description"]).trim() || undefined,
        reason: asString(obj["reason"]).trim() || undefined,
        host: asString(obj["surface"] ?? obj["platform"]).trim() || undefined,
        decisionOptions: ["allow_once", "allow_always", "deny"],
        approvedCommand: asString(obj["command"]).trim() || undefined,
      },
    };
  }

  if (msgType === "local-tool-permission" || msg?.["ask"]) {
    const ask = asRecord(msg?.["ask"] ?? entry["ask"]) ?? {};
    const requestId = asString(ask["requestId"] ?? ask["request_id"] ?? ask["id"] ?? entryId);
    const status = asString(ask["status"] ?? ask["resolution"]).toLowerCase();
    const key = `local-tool:${agentId}:${requestId}`;
    if (status && status !== "pending" && status !== "unspecified" && status !== "0") {
      return { settledKey: key };
    }
    const target =
      asString(ask["target"] ?? ask["toolName"] ?? ask["command"]).trim() || "local tool";
    return {
      pending: {
        id: `${key}:${entryId}`,
        key,
        kind: "local-tool",
        agentId,
        sessionId,
        entryId,
        requestId,
        title: `Local tool permission: ${target}`,
        detail: asString(ask["description"] ?? ask["summary"]).trim() || undefined,
        reason: asString(ask["reason"]).trim() || undefined,
        decisionOptions: ["allow_once", "allow_always", "deny", "deny_always"],
      },
    };
  }

  if (msgType === "connector-grant" || msg?.["connectorGrant"]) {
    const grant = asRecord(msg?.["connectorGrant"] ?? msg) ?? {};
    const requestId = asString(grant["requestId"] ?? grant["request_id"] ?? entryId);
    const status = asString(grant["status"] ?? grant["resolution"]).toLowerCase();
    const key = `connector-grant:${agentId}:${requestId}`;
    if (status && status !== "pending" && status !== "unspecified" && status !== "0") {
      return { settledKey: key };
    }
    const connector =
      asString(grant["connector"] ?? grant["service"]).trim() || "external connector";
    return {
      pending: {
        id: `${key}:${entryId}`,
        key,
        kind: "connector-grant",
        agentId,
        sessionId,
        entryId,
        requestId,
        title: `Connector access grant: ${connector}`,
        detail: asString(grant["scope"] ?? grant["description"]).trim() || undefined,
        host: connector,
        decisionOptions: ["allow_once", "allow_always", "deny"],
      },
    };
  }

  if (msgType === "virtual-card" || msgType === "virtual-card-approval" || msg?.["virtualCard"]) {
    const vc = asRecord(msg?.["virtualCard"] ?? msg) ?? {};
    const requestId = asString(vc["requestId"] ?? vc["request_id"] ?? entryId);
    const status = asString(vc["status"] ?? vc["outcome"]).toLowerCase();
    const key = `virtual-card:${agentId}:${requestId}`;
    if (status && status !== "pending" && status !== "unspecified" && status !== "0") {
      return { settledKey: key };
    }
    const merchant = asString(vc["merchantName"] ?? vc["merchant_name"]).trim() || "Merchant";
    const amountCents = vc["amountCents"] ?? vc["amount_cents"];
    const currency = asString(vc["currency"]).trim() || "USD";
    return {
      pending: {
        id: `${key}:${entryId}`,
        key,
        kind: "virtual-card",
        agentId,
        sessionId,
        entryId,
        requestId,
        title: `Virtual card spend approval: ${merchant}`,
        detail:
          typeof amountCents === "number"
            ? `${(amountCents / 100).toFixed(2)} ${currency}`
            : undefined,
        host: merchant,
        decisionOptions: ["allow_once", "deny"],
      },
    };
  }

  return {};
}

export function extractGrokQuestion(
  entry: Record<string, unknown>,
  agentId: string,
  entryId: string,
  sessionId?: string,
): GrokPendingQuestion | undefined {
  const msg = asRecord(entry["message"]);
  const msgType = asString(msg?.["type"] ?? entry["type"]);

  const widget = asRecord(msg?.["widget"] ?? entry["widget"]);
  if (widget && Array.isArray(widget["options"])) {
    const resp = asRecord(widget["response"]);
    const answered = Boolean(
      asString(resp?.["value"] ?? resp?.["optionId"] ?? resp?.["answer"]).trim(),
    );
    if (!answered) {
      const options: GrokQuestionOption[] = [];
      for (const rawOpt of widget["options"]) {
        if (typeof rawOpt === "string" && rawOpt.trim()) {
          options.push({ value: rawOpt.trim(), label: rawOpt.trim() });
          continue;
        }
        const opt = asRecord(rawOpt);
        if (!opt) continue;
        const label = asString(
          opt["label"] ?? opt["text"] ?? opt["title"] ?? opt["value"] ?? opt["id"],
        ).trim();
        const value = asString(opt["value"] ?? opt["id"] ?? label).trim();
        if (label && value) options.push({ value, label });
      }
      if (options.length > 0) {
        const key = `widget:${agentId}:${entryId}`;
        return {
          id: key,
          key,
          kind: "widget",
          agentId,
          sessionId,
          entryId,
          title:
            asString(widget["prompt"] ?? widget["title"] ?? msg?.["text"]).trim() ||
            "Choose an option",
          options,
          placeholder: asString(widget["placeholder"]).trim() || undefined,
        };
      }
    }
  }

  if (msgType === "user-form" || msg?.["form"]) {
    const form = asRecord(msg?.["form"] ?? msg) ?? {};
    const status = asString(form["status"] ?? msg?.["status"]).toLowerCase();
    if (!status || status === "pending" || status === "open") {
      const fields = parseFormFields(Array.isArray(form["fields"]) ? form["fields"] : []);
      if (fields.length > 0) {
        const key = `form:${agentId}:${entryId}`;
        return {
          id: key,
          key,
          kind: "user-form",
          agentId,
          sessionId,
          entryId,
          title: asString(form["title"] ?? msg?.["title"]).trim() || "Form Request",
          subtitle: asString(form["subtitle"] ?? form["description"]).trim() || undefined,
          fields,
        };
      }
    }
  }

  if (msgType === "secret-request" || msg?.["secretRequest"] || msg?.["secret_request"]) {
    const sec = asRecord(msg?.["secretRequest"] ?? msg?.["secret_request"] ?? msg) ?? {};
    const status = asString(sec["status"] ?? msg?.["status"]).toLowerCase();
    if (!status || status === "pending" || status === "open") {
      const name =
        asString(sec["name"] ?? sec["secretName"] ?? sec["secret_name"] ?? sec["key"]).trim() ||
        "SECRET";
      const key = `secret:${agentId}:${entryId}`;
      return {
        id: key,
        key,
        kind: "secret-request",
        agentId,
        sessionId,
        entryId,
        title: asString(sec["title"]).trim() || `Secret requested: ${name}`,
        subtitle: asString(sec["description"] ?? sec["reason"]).trim() || undefined,
        fields: [
          {
            id: name,
            label: name,
            required: true,
            secret: true,
            multiline: false,
            placeholder: asString(sec["placeholder"]).trim() || `Enter ${name}`,
          },
        ],
      };
    }
  }

  return undefined;
}

export function parseGrokMessagingCard(
  card: Record<string, unknown>,
  agentId: string,
  sessionId?: string,
): {
  approval?: GrokPendingApproval | undefined;
  settledKey?: string | undefined;
  question?: GrokPendingQuestion | undefined;
} {
  const cardId = asString(card["cardId"] ?? card["card_id"]).trim();
  if (!cardId) return {};
  const version = Number(card["version"] ?? 1);
  const state = card["state"];
  const isPending =
    state === 1 ||
    state === "GROK_BOT_MESSAGING_CARD_STATE_PENDING" ||
    state === "GROK_BOT_MESSAGING_CARD_STATE_OPEN" ||
    state === "PENDING" ||
    state === "OPEN" ||
    state == null;
  const key = `card:${cardId}`;
  if (!isPending) return { settledKey: key };

  const kind = card["kind"];
  const title = asString(card["title"]).trim() || "Grok Bot request";
  const subtitle = asString(card["subtitle"]).trim() || undefined;
  const detailObj = asRecord(card["detail"]);

  const isFormKind =
    kind === 3 ||
    kind === "GROK_BOT_MESSAGING_CARD_KIND_FORM" ||
    kind === "FORM" ||
    (Array.isArray(card["fields"]) && card["fields"].length > 0);
  if (isFormKind) {
    const fields = parseFormFields(Array.isArray(card["fields"]) ? card["fields"] : []);
    if (fields.length > 0) {
      return {
        question: {
          id: `${key}:form:${version}`,
          key,
          kind: "messaging-card-form",
          agentId,
          sessionId,
          entryId: cardId,
          cardVersion: version,
          title,
          subtitle,
          fields,
        },
      };
    }
  }

  if (
    kind === 2 ||
    kind === "GROK_BOT_MESSAGING_CARD_KIND_CHOICE" ||
    (Array.isArray(card["options"]) && card["options"].length > 0)
  ) {
    const rawOpts = Array.isArray(card["options"]) ? card["options"] : [];
    const options: GrokQuestionOption[] = [];
    for (const item of rawOpts) {
      const o = asRecord(item);
      if (!o) continue;
      const value = asString(o["id"] ?? o["value"] ?? o["label"]).trim();
      const label = asString(o["label"] ?? value).trim();
      if (value && label) options.push({ value, label });
    }
    if (options.length > 0) {
      return {
        question: {
          id: `${key}:choice:${version}`,
          key,
          kind: "messaging-card-choice",
          agentId,
          sessionId,
          entryId: cardId,
          cardVersion: version,
          title,
          subtitle,
          options,
        },
      };
    }
  }

  const payment = asRecord(card["payment"]);
  let paymentNote = "";
  if (payment) {
    const cents = Number(payment["amount_cents"] ?? payment["amountCents"] ?? 0);
    const currency = asString(payment["currency"] || "USD").toUpperCase();
    const merchant = asString(payment["merchant_name"] ?? payment["merchantName"]).trim();
    if (Number.isFinite(cents) && cents > 0) {
      paymentNote = `${(cents / 100).toFixed(2)} ${currency}${merchant ? ` · ${merchant}` : ""}`;
    } else if (merchant) {
      paymentNote = merchant;
    }
  }
  const detail = [paymentNote, subtitle ?? asString(detailObj?.["request"]).trim()]
    .filter(Boolean)
    .join(" — ");
  return {
    approval: {
      id: `${key}:${version}`,
      key,
      kind: "messaging-card",
      agentId,
      sessionId,
      entryId: cardId,
      requestId: cardId,
      cardVersion: version,
      title,
      detail: detail || undefined,
      reason: asString(detailObj?.["reason"] ?? detailObj?.["caution"]).trim() || undefined,
      host:
        asString(
          payment?.["merchant_name"] ??
            payment?.["merchantName"] ??
            detailObj?.["source_name"] ??
            detailObj?.["source"],
        ).trim() || undefined,
      decisionOptions: ["allow_once", "allow_always", "deny"],
    },
  };
}
