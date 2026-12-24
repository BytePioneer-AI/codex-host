import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import type { NodeViewConstructor } from "prosemirror-view";
import type { ChipAttrs } from "./projection.ts";
import { ReferenceChip } from "./ReferenceChip.tsx";

/** One registry per mounted view. Publish once per reconciliation, not once per chip. */
export class ChipPortals {
  private readonly portals = new Map<HTMLElement, ReactNode>();
  private dirty = false;

  constructor(private readonly render?: (chips: ReactNode) => void) {}

  readonly create: NodeViewConstructor = (node, view) => {
    const chip = node.attrs as ChipAttrs;
    const dom = view.dom.ownerDocument.createElement("span");
    dom.dataset.composerChip = chip.source;
    dom.contentEditable = "false";
    this.portals.set(
      dom,
      createPortal(
        <ReferenceChip
          label={chip.label}
          reference={chip.ref}
          appearance={chip.appearance ?? undefined}
          invalid={chip.invalid}
        />,
        dom,
        String(chip.occurrenceId),
      ),
    );
    this.dirty = true;
    return {
      dom,
      ignoreMutation: () => true,
      destroy: () => {
        this.portals.delete(dom);
        this.dirty = true;
      },
    };
  };

  publish(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.render?.([...this.portals.values()]);
  }
}
