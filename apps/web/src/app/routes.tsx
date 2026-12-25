import { Suspense, lazy, type ComponentType, type ReactNode } from "react";
import { Navigate, type RouteObject } from "react-router";
import { AppShell, RouteError } from "./AppShell";
import { RequireRole } from "./guards";
import { Landing } from "../pages/landing/Landing";
import { SignIn, SignUp } from "../pages/Auth";
import { NotFound } from "../pages/NotFound";

const named = <T, K extends keyof T>(loader: () => Promise<T>, name: K) => lazy(async () => ({ default: (await loader())[name] as unknown as ComponentType }));

const Market = named(() => import("../pages/Market"), "Market");
const HowItRuns = named(() => import("../pages/HowItRuns"), "HowItRuns");
const OpsAppeals = named(() => import("../pages/OpsAppeals"), "OpsAppeals");
const OpsCampaigns = named(() => import("../pages/OpsCampaigns"), "OpsCampaigns");
const OpsTags = named(() => import("../pages/OpsTags"), "OpsTags");
const OpsRecordings = named(() => import("../pages/OpsRecordings"), "OpsRecordings");
const BuilderHome = named(() => import("../pages/builder/BuilderHome"), "BuilderHome");
const TemplatePicker = named(() => import("../pages/builder/TemplatePicker"), "TemplatePicker");
const CampaignEditor = named(() => import("../pages/builder/CampaignEditor"), "CampaignEditor");
const Funding = named(() => import("../pages/builder/Funding"), "Funding");
const Dashboard = named(() => import("../pages/builder/Dashboard"), "Dashboard");
const ConnectApp = named(() => import("../pages/builder/ConnectApp"), "ConnectApp");
const ReviewQueue = named(() => import("../pages/builder/ReviewQueue"), "ReviewQueue");
const Findings = named(() => import("../pages/builder/Findings"), "Findings");
const PlayTest = named(() => import("../pages/builder/PlayTest"), "PlayTest");
const Payouts = named(() => import("../pages/builder/Payouts"), "Payouts");
const Testers = named(() => import("../pages/builder/Testers"), "Testers");
const Settings = named(() => import("../pages/Settings"), "Settings");
const CampaignCard = named(() => import("../pages/tester/CampaignCard"), "CampaignCard");
const Onboarding = named(() => import("../pages/tester/Onboarding"), "Onboarding");
const Tasks = named(() => import("../pages/tester/Tasks"), "Tasks");
const Overview = named(() => import("../pages/tester/Overview"), "Overview");
const StepRunner = named(() => import("../pages/tester/StepRunner"), "StepRunner");
const Submissions = named(() => import("../pages/tester/Submissions"), "Submissions");
const Earnings = named(() => import("../pages/tester/Earnings"), "Earnings");
const WalletPage = named(() => import("../pages/WalletPage"), "WalletPage");
const Report = named(() => import("../pages/Report"), "Report");
const Ops = named(() => import("../pages/Ops"), "Ops");
// The Fiber kill-test driver loads fiber-js, so it stays in its own chunk.
const LabPage = named(() => import("../lab/LabPage"), "LabPage");

const builder = (el: ReactNode) => <RequireRole role="builder">{el}</RequireRole>;
const builderOrOperator = (el: ReactNode) => (
  <RequireRole role="builder" operators>
    {el}
  </RequireRole>
);
const testerOnly = (el: ReactNode) => <RequireRole role="tester">{el}</RequireRole>;

export const routes: RouteObject[] = [
  {
    path: "/lab/killtest",
    element: (
      <Suspense fallback={null}>
        <LabPage />
      </Suspense>
    ),
  },
  {
    element: <AppShell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Landing /> },
      { path: "signup", element: <SignUp /> },
      { path: "signin", element: <SignIn /> },
      { path: "how-it-runs", element: <HowItRuns /> },
      { path: "campaigns", element: <Market /> },
      { path: "mocked", element: <Navigate to="/how-it-runs" replace /> },
      { path: "build", element: builder(<BuilderHome />) },
      { path: "build/new", element: builder(<TemplatePicker />) },
      { path: "build/new/:template", element: builder(<CampaignEditor />) },
      { path: "build/:id/edit", element: builder(<CampaignEditor />) },
      { path: "build/:id/fund", element: builder(<Funding />) },
      { path: "build/:id/connect", element: builder(<ConnectApp />) },
      { path: "build/:id/review", element: builderOrOperator(<ReviewQueue />) },
      { path: "build/:id/play", element: builder(<PlayTest />) },
      { path: "build/:id/findings", element: builderOrOperator(<Findings />) },
      { path: "build/:id/payouts", element: builder(<Payouts />) },
      { path: "build/:id/testers", element: builder(<Testers />) },
      { path: "build/:id", element: builder(<Dashboard />) },
      { path: "c/:slug", element: <CampaignCard /> },
      { path: "c/:slug/welcome", element: testerOnly(<Onboarding />) },
      { path: "overview", element: testerOnly(<Overview />) },
      { path: "tasks", element: testerOnly(<Tasks />) },
      { path: "tasks/:campaignId/:stepId", element: testerOnly(<StepRunner />) },
      { path: "submissions", element: testerOnly(<Submissions />) },
      { path: "earnings", element: testerOnly(<Earnings />) },
      { path: "wallet", element: <RequireRole>{<WalletPage />}</RequireRole> },
      { path: "settings", element: <RequireRole>{<Settings />}</RequireRole> },
      { path: "r/:slug", element: <Report /> },
      { path: "ops", element: <RequireRole role="operator">{<Ops />}</RequireRole> },
      { path: "ops/appeals", element: <RequireRole role="operator">{<OpsAppeals />}</RequireRole> },
      { path: "ops/campaigns", element: <RequireRole role="operator">{<OpsCampaigns />}</RequireRole> },
      { path: "ops/tags", element: <RequireRole role="operator">{<OpsTags />}</RequireRole> },
      { path: "ops/recordings", element: <RequireRole role="operator">{<OpsRecordings />}</RequireRole> },
      { path: "*", element: <NotFound /> },
    ],
  },
];
