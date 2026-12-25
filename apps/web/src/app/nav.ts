import type { IconName } from "../ui/Icon";

export type Role = "builder" | "tester" | "operator";
export type NavItem = { to: string; label: string; icon: IconName; end?: boolean; count?: number; external?: boolean };
/** `empty` is shown in place of a group's missing items, with the action that fills it. */
export type NavGroup = { label: string; items: NavItem[]; empty?: { text: string; action: { to: string; label: string } } };
export type ShellCampaign = { id: string; slug: string | null; pendingReview: number; connects?: boolean; play?: boolean };

const LEARN: NavGroup = {
  label: "Learn",
  items: [
    { to: "/how-it-runs", label: "How Proba runs", icon: "flask" },
    { to: "https://www.fiber.world/docs", label: "About Fiber", icon: "zap", external: true },
  ],
};

/**
 * The sidebar for each role, in numbered groups. A builder's campaign pages point at the campaign in view (or the
 * last one opened); before the first campaign exists, a card says what creating one opens.
 */
export function navFor(role: Role | undefined, campaign: ShellCampaign | null): NavGroup[] {
  if (role === "builder") {
    if (!campaign)
      return [
        {
          label: "Campaigns",
          items: [{ to: "/build", label: "Campaigns", icon: "layers" }],
          empty: { text: "Create your first campaign to open its overview, review queue, findings, budget, payouts ledger and testers.", action: { to: "/build/new", label: "New campaign" } },
        },
        { label: "Money", items: [{ to: "/wallet", label: "Wallet", icon: "wallet" }] },
        LEARN,
      ];
    const at = (sub: string) => `/build/${campaign.id}${sub ? `/${sub}` : ""}`;
    return [
      {
        label: "Campaigns",
        items: [
          { to: at(""), label: "Overview", icon: "activity", end: true },
          { to: "/build", label: "Campaigns", icon: "layers" },
          { to: at("review"), label: "Review queue", icon: "inbox", count: campaign.pendingReview || undefined },
          ...(campaign.play ? [{ to: at("play"), label: "Google Play test", icon: "calendar" as const }] : []),
          { to: at("findings"), label: "Findings", icon: "bulb" },
          ...(campaign.connects ? [{ to: at("connect"), label: "Connect your app", icon: "link" as const }] : []),
        ],
      },
      {
        label: "Money",
        items: [
          { to: at("fund"), label: "Budget and tranches", icon: "lock" },
          { to: at("payouts"), label: "Payouts ledger", icon: "receipt" },
          { to: "/wallet", label: "Wallet", icon: "wallet" },
        ],
      },
      {
        label: "People",
        items: [{ to: at("testers"), label: "Testers", icon: "users" }, ...(campaign.slug ? [{ to: `/r/${campaign.slug}`, label: "Public report", icon: "globe" as const }] : [])],
      },
      LEARN,
    ];
  }
  if (role === "tester")
    return [
      {
        label: "Testing",
        items: [
          { to: "/overview", label: "Overview", icon: "activity" },
          { to: "/campaigns", label: "Find campaigns", icon: "search" },
          { to: "/tasks", label: "Tasks", icon: "list" },
          { to: "/submissions", label: "Submissions", icon: "inbox" },
        ],
      },
      {
        label: "Money",
        items: [
          { to: "/earnings", label: "My payouts", icon: "coins" },
          { to: "/wallet", label: "Wallet", icon: "wallet" },
        ],
      },
      LEARN,
    ];
  if (role === "operator")
    return [
      {
        label: "Operations",
        items: [
          { to: "/ops", label: "Overview", icon: "server", end: true },
          { to: "/ops/appeals", label: "Appeals", icon: "flag" },
          { to: "/ops/campaigns", label: "Campaigns", icon: "layers" },
          { to: "/ops/tags", label: "Tags", icon: "tag" },
          { to: "/ops/recordings", label: "Delete a file", icon: "trash" },
        ],
      },
      LEARN,
    ];
  return [];
}

/** The phone tab bar: the tester's main destinations. */
export const TESTER_TABS: NavItem[] = [
  { to: "/overview", label: "Overview", icon: "activity" },
  { to: "/campaigns", label: "Find", icon: "search" },
  { to: "/tasks", label: "Tasks", icon: "list" },
  { to: "/earnings", label: "My payouts", icon: "coins" },
  { to: "/wallet", label: "Wallet", icon: "wallet" },
];

export function isActive(pathname: string, item: Pick<NavItem, "to" | "end" | "external">): boolean {
  if (item.external) return false;
  if (item.end || item.to === "/build") return pathname === item.to || (item.to === "/build" && pathname.startsWith("/build/new"));
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/** The numbered group a page belongs to ("01", "Campaigns"), for its page header; null outside the sidebar. */
export function groupOf(pathname: string, groups: NavGroup[]): { n: string; label: string } | null {
  const i = groups.findIndex((g) => g.items.some((item) => isActive(pathname, item)));
  return i < 0 ? null : { n: String(i + 1).padStart(2, "0"), label: groups[i]!.label };
}
