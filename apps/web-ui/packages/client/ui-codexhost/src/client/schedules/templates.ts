/**
 * Curated starter templates shown in the Schedules onboarding empty state.
 * Clicking a card opens the Schedule editor pre-filled with a ready-to-run task.
 */
import type { ScheduleTarget, ScheduleTrigger } from "@codexhost/shared-contracts/schedules";
import type { SchedulesLocaleKey } from "./locales.ts";

export type ScheduleTemplateIconId =
  "changes" | "health" | "standup" | "dailyReport" | "weeklyReview" | "watch";

export interface ScheduleStarterTemplate {
  readonly id: string;
  readonly icon: ScheduleTemplateIconId;
  readonly titleKey: SchedulesLocaleKey;
  readonly descKey: SchedulesLocaleKey;
  readonly cadenceKey: SchedulesLocaleKey;
  readonly promptKey: SchedulesLocaleKey;
  readonly target: ScheduleTarget;
  readonly trigger: ScheduleTrigger;
  readonly silentNoReply?: boolean | undefined;
}

export function buildScheduleStarterTemplates(
  timezone: string,
): readonly ScheduleStarterTemplate[] {
  return [
    {
      id: "daily-changes",
      icon: "changes",
      titleKey: "template.dailyChanges.title",
      descKey: "template.dailyChanges.desc",
      cadenceKey: "template.dailyChanges.cadence",
      promptKey: "template.dailyChanges.prompt",
      target: {
        kind: "new_thread",
        sessionMode: "per_run",
        cwd: "",
        showInSidebar: false,
      },
      trigger: {
        kind: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        hour: 9,
        minute: 30,
        timezone,
      },
      silentNoReply: true,
    },
    {
      id: "repo-health",
      icon: "health",
      titleKey: "template.repoHealth.title",
      descKey: "template.repoHealth.desc",
      cadenceKey: "template.repoHealth.cadence",
      promptKey: "template.repoHealth.prompt",
      target: {
        kind: "new_thread",
        sessionMode: "per_run",
        cwd: "",
        showInSidebar: false,
      },
      trigger: {
        kind: "daily",
        hour: 9,
        minute: 0,
        timezone,
      },
      silentNoReply: true,
    },
    {
      id: "group-standup",
      icon: "standup",
      titleKey: "template.groupStandup.title",
      descKey: "template.groupStandup.desc",
      cadenceKey: "template.groupStandup.cadence",
      promptKey: "template.groupStandup.prompt",
      target: {
        kind: "group",
        roomId: "",
        mentionMode: "all",
      },
      trigger: {
        kind: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        hour: 10,
        minute: 0,
        timezone,
      },
      silentNoReply: false,
    },
    {
      id: "daily-report",
      icon: "dailyReport",
      titleKey: "template.dailyReport.title",
      descKey: "template.dailyReport.desc",
      cadenceKey: "template.dailyReport.cadence",
      promptKey: "template.dailyReport.prompt",
      target: {
        kind: "new_thread",
        sessionMode: "reuse",
        cwd: "",
        showInSidebar: true,
      },
      trigger: {
        kind: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        hour: 18,
        minute: 0,
        timezone,
      },
      silentNoReply: true,
    },
    {
      id: "weekly-review",
      icon: "weeklyReview",
      titleKey: "template.weeklyReview.title",
      descKey: "template.weeklyReview.desc",
      cadenceKey: "template.weeklyReview.cadence",
      promptKey: "template.weeklyReview.prompt",
      target: {
        kind: "new_thread",
        sessionMode: "per_run",
        cwd: "",
        showInSidebar: false,
      },
      trigger: {
        kind: "weekly",
        weekdays: [5],
        hour: 17,
        minute: 30,
        timezone,
      },
      silentNoReply: true,
    },
    {
      id: "task-watch",
      icon: "watch",
      titleKey: "template.taskWatch.title",
      descKey: "template.taskWatch.desc",
      cadenceKey: "template.taskWatch.cadence",
      promptKey: "template.taskWatch.prompt",
      target: {
        kind: "new_thread",
        sessionMode: "reuse",
        cwd: "",
        showInSidebar: true,
      },
      trigger: {
        kind: "every",
        intervalMinutes: 30,
        timezone,
      },
      silentNoReply: true,
    },
  ];
}
