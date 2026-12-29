import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  ANNUAL_REPORT_METHOD,
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  annualReportParamsSchema,
  annualReportPromptAcknowledgeParamsSchema,
  annualReportPromptGetParamsSchema,
  jsonValueSchema,
  type AnnualReportPromptGetParams,
  type AnnualReportPromptGetResult,
} from "@codexhost/shared-contracts";

import { AnnualReportService } from "./annual-report.js";
import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { defaultModelPriceDirectory } from "./model-prices.js";
import type { UsageStatistics } from "./usage-statistics.js";

const PROMPT_STATE_FILENAME = "annual-report-prompt-v1.json";

function currentYearInTimeZone(timeZone: string | undefined): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(new Date());
    const val = Number(parts.find((p) => p.type === "year")?.value);
    if (Number.isInteger(val) && val >= 2020 && val <= 2100) return val;
  } catch {
    // Fall back to Host local year.
  }
  return new Date().getFullYear();
}

interface PromptStateFile {
  acknowledgedYears: number[];
}

/**
 * Host-wide persistence for the one-time per-year Annual Report invitation prompt.
 * Shared across Codex Desktop and Standalone Web so dismissing or opening on one surface
 * never re-prompts on another.
 */
export class HostAnnualReportPrompt {
  readonly #directory: string;
  readonly #file: string;

  constructor(environment: NodeJS.ProcessEnv, dataDirectory?: string) {
    this.#directory = dataDirectory ?? codexhostDataDirectory(environment);
    this.#file = join(this.#directory, PROMPT_STATE_FILENAME);
  }

  async #readAcknowledgedYears(): Promise<Set<number>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "acknowledgedYears" in parsed &&
        Array.isArray((parsed as { acknowledgedYears: unknown }).acknowledgedYears)
      ) {
        const years = new Set<number>();
        for (const item of (parsed as { acknowledgedYears: unknown[] }).acknowledgedYears) {
          if (typeof item === "number" && Number.isInteger(item) && item >= 2020 && item <= 2100) {
            years.add(item);
          }
        }
        return years;
      }
    } catch {
      // Missing or unreadable state file means no year has been acknowledged yet.
    }
    return new Set<number>();
  }

  async get(
    params: AnnualReportPromptGetParams,
    checkData?: (
      year: number,
      timeZone?: string,
    ) => Promise<{ hasData: boolean; pending: boolean }>,
  ): Promise<AnnualReportPromptGetResult> {
    const year = params.year ?? currentYearInTimeZone(params.timeZone);
    const acknowledgedYears = await this.#readAcknowledgedYears();
    if (acknowledgedYears.has(year)) {
      return { year, shouldPrompt: false, acknowledged: true, hasData: true };
    }
    if (!checkData) {
      return { year, shouldPrompt: false, acknowledged: false, hasData: false };
    }
    const status = await checkData(year, params.timeZone);
    // Re-read in case an acknowledgement arrived while usage caches were scanning.
    const acknowledgedNow = (await this.#readAcknowledgedYears()).has(year);
    return {
      year,
      shouldPrompt: !acknowledgedNow && status.hasData,
      acknowledged: acknowledgedNow,
      hasData: status.hasData,
      ...(status.pending ? { pending: true } : {}),
    };
  }

  async acknowledge(year: number): Promise<boolean> {
    const years = await this.#readAcknowledgedYears();
    if (years.has(year)) return true;
    years.add(year);
    const payload: PromptStateFile = {
      acknowledgedYears: [...years].sort((a, b) => b - a),
    };
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(payload) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true });
    }
    return true;
  }
}

export async function handleAnnualReportPromptRequest(
  prompt: HostAnnualReportPrompt,
  request: JsonRpcRequest,
  prepareAnnualReport: () => Promise<AnnualReportService | undefined>,
): Promise<JsonValue> {
  if (request.method === ANNUAL_REPORT_PROMPT_GET_METHOD) {
    const parsed = annualReportPromptGetParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) return rpcError(request, -32602, "Invalid annual report prompt query");
    try {
      const result = await prompt.get(parsed.data, async (year, timeZone) => {
        const service = await prepareAnnualReport();
        if (!service) return { hasData: false, pending: false };
        return service.hasDataForYear(year, timeZone);
      });
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch {
      return rpcError(request, -32000, "Could not inspect annual report prompt state");
    }
  }
  if (request.method === ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD) {
    const parsed = annualReportPromptAcknowledgeParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      return rpcError(request, -32602, "Invalid annual report prompt acknowledgement");
    }
    try {
      const acknowledged = await prompt.acknowledge(parsed.data.year);
      return rpcEnvelope(request, { result: jsonValueSchema.parse({ acknowledged }) });
    } catch {
      return rpcError(request, -32000, "Could not save annual report prompt acknowledgement");
    }
  }
  return rpcError(request, -32601, `Unknown annual report prompt method: ${request.method}`);
}

export interface AnnualReportControlHost {
  readonly usageStatistics: UsageStatistics | undefined;
  readonly annualReport?: AnnualReportService | undefined;
  readonly environment: NodeJS.ProcessEnv;
  waitForPlugins(): Promise<void>;
  attachUsageStatistics(): void;
  writeJson(value: JsonValue): Promise<void>;
  dispatchReply(request: JsonRpcRequest, run: () => Promise<void>, threadId?: string): void;
  diagnose(error: unknown): void;
}

export function isAnnualReportControlMethod(method: string): boolean {
  return (
    method === ANNUAL_REPORT_METHOD ||
    method === ANNUAL_REPORT_PROMPT_GET_METHOD ||
    method === ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD
  );
}

function resolveAnnualReportService(
  host: AnnualReportControlHost,
): AnnualReportService | undefined {
  if (host.annualReport) return host.annualReport;
  if (!host.usageStatistics) return undefined;
  return new AnnualReportService({
    usageStatistics: host.usageStatistics,
    dataDirectory: defaultModelPriceDirectory(host.environment),
    diagnose: (message) => host.diagnose(message),
  });
}

export async function handleAnnualReportControlRequest(
  host: AnnualReportControlHost,
  prompt: HostAnnualReportPrompt,
  request: JsonRpcRequest,
): Promise<void> {
  if (request.method === ANNUAL_REPORT_METHOD) {
    const parsed = annualReportParamsSchema.safeParse(request.params ?? {});
    const service = resolveAnnualReportService(host);
    if (!parsed.success || !service) {
      await host.writeJson(
        parsed.success
          ? rpcError(request, -32000, "Annual report is unavailable on this Host")
          : rpcError(request, -32602, "Invalid annual report request"),
      );
      return;
    }
    try {
      await host.waitForPlugins();
      host.attachUsageStatistics();
      const result = await service.get(parsed.data);
      await host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
    } catch (error) {
      host.diagnose(error);
      await host.writeJson(rpcError(request, -32000, errorMessage(error)));
    }
    return;
  }

  host.dispatchReply(request, async () => {
    const reply = await handleAnnualReportPromptRequest(prompt, request, async () => {
      const service = resolveAnnualReportService(host);
      if (!service) return undefined;
      await host.waitForPlugins();
      host.attachUsageStatistics();
      return service;
    });
    await host.writeJson(reply);
  });
}
