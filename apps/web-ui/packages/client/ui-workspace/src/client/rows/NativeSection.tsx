import type { ComponentProps, ReactNode } from "react";
import {
  ThreadSectionActions,
  ThreadSectionNewSessionButton,
  type ThreadSectionManageRequest,
} from "../session-actions/ManageThreadSection.tsx";
import { PinnedSection } from "./PinnedSection.tsx";
import type { SectionHeadingProps } from "./SectionHeading.tsx";
import { isManageableCustomSection } from "./section-dnd.ts";
import type { nativeSectionLayout } from "./WorkspaceBrowser.tsx";

type Props = Omit<
  ComponentProps<typeof PinnedSection>,
  "rows" | "expanded" | "onToggle" | "customSection" | "headingActions" | "children"
> & {
  entry: ReturnType<typeof nativeSectionLayout>[number];
  /** Section-level manage actions from the Host (rename/delete/move) when manageable. */
  manageThreadSection?: (request: ThreadSectionManageRequest) => void;
  /** Start a new session inside this section. */
  onSectionNewSession?: (sectionId: string) => void;
  /** Add a project workspace to this section. */
  onSectionAddProject?: (sectionId: string) => void;
  /** Rendered Workspace groups of this expanded section. */
  groupRows?: ReactNode;
  projectSectionDrop?: (sectionId: string) => SectionHeadingProps["projectDrop"];
  setSectionExpanded: (key: string, expanded: boolean) => void;
};

/** One custom (native) section block: heading actions, expansion toggle, and its workspace rows. */
export function NativeSection({
  entry,
  groupRows,
  projectSectionDrop,
  manageThreadSection,
  onSectionNewSession,
  onSectionAddProject,
  setSectionExpanded,
  ...rowProps
}: Props) {
  const { key, section, rows, expanded } = entry;
  return (
    <PinnedSection
      {...rowProps}
      rows={rows}
      customSection={{ key, section, projectDrop: projectSectionDrop?.(section.id) }}
      headingActions={
        (manageThreadSection || onSectionNewSession) &&
        isManageableCustomSection(section) && (
          <>
            {manageThreadSection && (
              <ThreadSectionActions
                section={section}
                request={manageThreadSection}
                onAddProject={onSectionAddProject}
                t={rowProps.t}
              />
            )}
            {onSectionNewSession && (
              <ThreadSectionNewSessionButton
                section={section}
                onStart={onSectionNewSession}
                t={rowProps.t}
              />
            )}
          </>
        )
      }
      expanded={expanded}
      onToggle={() => setSectionExpanded(key, !expanded)}
    >
      {groupRows}
    </PinnedSection>
  );
}
