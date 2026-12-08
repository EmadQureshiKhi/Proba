import { createContext, useContext } from "react";
import type { BuilderCampaignDto } from "@proba/shared";
import type { NavGroup } from "./nav";

/** What the shell knows that pages also use: the sidebar groups and, for builders, their campaigns. */
export interface ShellData {
  groups: NavGroup[];
  campaigns: BuilderCampaignDto[];
  campaignId: string | null;
}

export const ShellContext = createContext<ShellData>({ groups: [], campaigns: [], campaignId: null });

export function useShellData(): ShellData {
  return useContext(ShellContext);
}
