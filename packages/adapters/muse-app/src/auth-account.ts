// SPDX-License-Identifier: LGPL-3.0-or-later

import type { MuseSessionProfile } from "./control-plane.js";

export interface MuseLoginTarget {
  readonly addAsNewSlot?: boolean | undefined;
  readonly expectedSlotId?: string | null | undefined;
  readonly customLabel?: string | undefined;
}

export class MuseReloginError extends Error {}
export class MuseLoginTargetChangedError extends MuseReloginError {}

export function resolveVerifiedAccount(
  input: MuseLoginTarget & { profile: MuseSessionProfile; defaultLabel?: string | undefined },
  saved?: {
    slotId: string;
    viewerId?: string | undefined;
    email?: string | undefined;
    label?: string | undefined;
  },
) {
  if (input.expectedSlotId !== undefined && input.expectedSlotId !== (saved?.slotId ?? null)) {
    throw new MuseLoginTargetChangedError(
      "The active Meta Muse account changed during sign-in. Start again for the current account.",
    );
  }

  const { profile } = input;
  const viewerId = profile.viewerId?.trim();
  const savedId = saved?.viewerId?.trim();
  if (saved) {
    const savedEmail = saved.email?.trim().toLowerCase();
    const matches =
      savedId && viewerId
        ? savedId === viewerId
        : savedEmail && savedEmail === profile.email?.trim().toLowerCase();
    if (!matches) {
      throw new MuseReloginError(
        "Cannot match this Meta Muse session to the saved account. Sign in with that account or use Add Account to save a separate one.",
      );
    }
  }

  const email = profile.email || saved?.email;
  const label =
    input.customLabel?.trim() ||
    saved?.label ||
    input.defaultLabel ||
    email ||
    profile.name ||
    (viewerId ? `Muse (${viewerId.slice(0, 8)})` : "Meta Muse");
  return { viewerId: viewerId || savedId, email, label };
}
