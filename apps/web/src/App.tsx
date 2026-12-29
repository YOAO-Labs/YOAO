import { useEffect, lazy, useRef, useState, Suspense } from "react";
import { Link, Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router-dom";
import { createWorkbenchImageRead, WorkbenchImageReadContext } from "@/hooks/workbenchImageRead";
import { WorkbenchOpening } from "@/components/routing/WorkbenchOpening";
import { buttonVariants } from "@/components/shadcn/ui/button";
import type { WorkbenchMode } from "@/pages/Workbench/modes/types";
import { useUserPreferences } from "@/pages/Workbench/state/useUserPreferences";
const WhatsNewDialog = lazy(() =>
  import("@/components/shell/WhatsNewDialog").then((m) => ({ default: m.WhatsNewDialog })),
);
import { useNotificationSocket } from "@/hooks/useNotificationSocket";
import { useHeartbeat } from "@/hooks/useHeartbeat";
import { Toaster } from "@/components/shadcn/ui/sonner";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { useDecisionDialogStore } from "@/components/ui/decisionDialog";
import { AuthLayout } from "@/pages/Login/AuthLayout";
import { LoginPage } from "@/pages/Login/LoginPage";
const ForgotPasswordPage = lazy(() =>
  import("@/pages/Login/ForgotPasswordPage").then((m) => ({ default: m.ForgotPasswordPage })),
);
const ResetPasswordPage = lazy(() =>
  import("@/pages/Login/ResetPasswordPage").then((m) => ({ default: m.ResetPasswordPage })),
);
const VerifyEmailPage = lazy(() =>
  import("@/pages/Login/VerifyEmailPage").then((m) => ({ default: m.VerifyEmailPage })),
);
const RegisterPage = lazy(() =>
  import("@/pages/Register/RegisterPage").then((m) => ({ default: m.RegisterPage })),
);
import { UnauthorizedPage } from "@/pages/Unauthorized/UnauthorizedPage";

const AppShell = lazy(() =>
  import("@/components/shell/AppShell").then((m) => ({ default: m.AppShell })),
);

const DashboardPage = lazy(() =>
  import("@/pages/Dashboard/DashboardPage").then((m) => ({ default: m.DashboardPage })),
);
const AdminDashboard = lazy(() =>
  import("@/pages/Dashboard/AdminDashboard").then((m) => ({ default: m.AdminDashboard })),
);
const ProjectOverview = lazy(() =>
  import("@/pages/Dashboard/ProjectOverview").then((m) => ({ default: m.ProjectOverview })),
);
const AdminProjectsDashboard = lazy(() =>
  import("@/pages/Dashboard/AdminProjectsDashboard").then((m) => ({
    default: m.AdminProjectsDashboard,
  })),
);
const ViewerDashboard = lazy(() =>
  import("@/pages/Dashboard/ViewerDashboard").then((m) => ({ default: m.ViewerDashboard })),
);
const EmployeeDashboard = lazy(() =>
  import("@/pages/Dashboard/EmployeeDashboard").then((m) => ({ default: m.EmployeeDashboard })),
);

import { useQueryClient } from "@tanstack/react-query";
import { loadWorkbenchPage, startWorkbenchRoutePrefetch } from "@/utils/workbenchBootstrap";

const WorkbenchPage = lazy(loadWorkbenchPage);
const UsersPage = lazy(() =>
  import("@/pages/Users/UsersPage").then((m) => ({ default: m.UsersPage })),
);
const ReviewPage = lazy(() =>
  import("@/pages/Review/ReviewPage").then((m) => ({ default: m.ReviewPage })),
);
const AnnotatePage = lazy(() =>
  import("@/pages/Annotate/AnnotatePage").then((m) => ({ default: m.AnnotatePage })),
);
const DatasetDetailPage = lazy(() =>
  import("@/pages/Datasets/DatasetDetailPage").then((m) => ({ default: m.DatasetDetailPage })),
);
const DatasetsPage = lazy(() =>
  import("@/pages/Datasets/DatasetsPage").then((m) => ({ default: m.DatasetsPage })),
);
const StoragePage = lazy(() =>
  import("@/pages/Storage/StoragePage").then((m) => ({ default: m.StoragePage })),
);
const ProjectSettingsPage = lazy(() =>
  import("@/pages/Projects/ProjectSettingsPage").then((m) => ({ default: m.ProjectSettingsPage })),
);
const ProjectSettingsRoute = lazy(() =>
  import("@/pages/Projects/ProjectSettingsRoute").then((m) => ({
    default: m.ProjectSettingsRoute,
  })),
);
const ProjectLearningPage = lazy(() =>
  import("@/pages/Projects/ProjectLearningRoute").then((m) => ({ default: m.ProjectLearningPage })),
);
const ProjectLearningExperimentsPage = lazy(() =>
  import("@/pages/Projects/ProjectLearningExperimentsPage").then((m) => ({
    default: m.ProjectLearningExperimentsPage,
  })),
);
const ProjectLearningDataPage = lazy(() =>
  import("@/pages/Projects/ProjectLearningDataPage").then((m) => ({
    default: m.ProjectLearningDataPage,
  })),
);
const ProjectLearningModelsPage = lazy(() =>
  import("@/pages/Projects/ProjectLearningModelsPage").then((m) => ({
    default: m.ProjectLearningModelsPage,
  })),
);
const ProjectLearningAutomationPage = lazy(() =>
  import("@/pages/Projects/ProjectLearningAutomationPage").then((m) => ({
    default: m.ProjectLearningAutomationPage,
  })),
);
const TrainingCreatePage = lazy(() =>
  import("@/pages/Training/TrainingCreatePage").then((m) => ({ default: m.TrainingCreatePage })),
);
const TrainingComparisonPage = lazy(() =>
  import("@/pages/Training/TrainingComparisonPage").then((m) => ({
    default: m.TrainingComparisonPage,
  })),
);
const TrainingExperimentPage = lazy(() =>
  import("@/pages/Training/TrainingExperimentPage").then((m) => ({
    default: m.TrainingExperimentPage,
  })),
);
const TrainingDatasetPage = lazy(() =>
  import("@/pages/Training/TrainingDatasetPage").then((m) => ({ default: m.TrainingDatasetPage })),
);
const TrainingModelPage = lazy(() =>
  import("@/pages/Training/TrainingModelPage").then((m) => ({ default: m.TrainingModelPage })),
);
const ModelLineagePage = lazy(() =>
  import("@/pages/Training/ModelLineagePage").then((m) => ({ default: m.ModelLineagePage })),
);
const SampleEvaluationPage = lazy(() =>
  import("@/pages/Training/SampleEvaluationPage").then((m) => ({
    default: m.SampleEvaluationPage,
  })),
);
const SampleEvaluationCreatePage = lazy(() =>
  import("@/pages/Training/SampleEvaluationCreate").then((m) => ({
    default: m.SampleEvaluationCreatePage,
  })),
);
const TrainingPage = lazy(() =>
  import("@/pages/Training/TrainingPage").then((m) => ({ default: m.TrainingPage })),
);
const RemoteNodesPage = lazy(() =>
  import("@/pages/RemoteNodes/RemoteNodesPage").then((m) => ({ default: m.RemoteNodesPage })),
);
const ActiveLearningPage = lazy(() =>
  import("@/pages/Training/ActiveLearningPage").then((m) => ({ default: m.ActiveLearningPage })),
);
const ActiveLearningCreatePage = lazy(() =>
  import("@/pages/Training/ActiveLearningCreate").then((m) => ({
    default: m.ActiveLearningCreatePage,
  })),
);
const ActiveLearningRoundPage = lazy(() =>
  import("@/pages/Training/ActiveLearningRound").then((m) => ({
    default: m.ActiveLearningRoundPage,
  })),
);
const ProjectDataManagerPage = lazy(() =>
  import("@/pages/Projects/ProjectDataManagerPage").then((m) => ({
    default: m.ProjectDataManagerPage,
  })),
);
const ProjectDataManagerRoute = lazy(() =>
  import("@/pages/Projects/ProjectDataManagerRoute").then((m) => ({
    default: m.ProjectDataManagerRoute,
  })),
);
const ProjectDataManagerOverviewPage = lazy(() =>
  import("@/pages/Projects/ProjectDataManagerOverviewPage").then((m) => ({
    default: m.ProjectDataManagerOverviewPage,
  })),
);
const ProjectDataManagerMembersPage = lazy(() =>
  import("@/pages/Projects/ProjectDataManagerMembersPage").then((m) => ({
    default: m.ProjectDataManagerMembersPage,
  })),
);
const ProjectTemplatesPage = lazy(() =>
  import("@/pages/ProjectTemplates/ProjectTemplatesPage").then((m) => ({
    default: m.ProjectTemplatesPage,
  })),
);
const AuditPage = lazy(() =>
  import("@/pages/Audit/AuditPage").then((m) => ({ default: m.AuditPage })),
);
const BugsPage = lazy(() => import("@/pages/Bugs/BugsPage").then((m) => ({ default: m.BugsPage })));
const BugReportDrawer = lazy(() =>
  import("@/components/bugreport/BugReportDrawer").then((m) => ({ default: m.BugReportDrawer })),
);
const SettingsRoute = lazy(() =>
  import("@/pages/Settings/SettingsRoute").then((m) => ({ default: m.SettingsRoute })),
);
const SettingsProfilePage = lazy(() =>
  import("@/pages/Settings/SettingsProfilePage").then((m) => ({
    default: m.SettingsProfilePage,
  })),
);
const SettingsApiKeysPage = lazy(() =>
  import("@/pages/Settings/SettingsApiKeysPage").then((m) => ({
    default: m.SettingsApiKeysPage,
  })),
);
const SettingsNotificationsPage = lazy(() =>
  import("@/pages/Settings/SettingsNotificationsPage").then((m) => ({
    default: m.SettingsNotificationsPage,
  })),
);
const SettingsSystemPage = lazy(() =>
  import("@/pages/Settings/SettingsSystemPage").then((m) => ({
    default: m.SettingsSystemPage,
  })),
);
const PluginMarketPage = lazy(() =>
  import("@/pages/PluginMarket/PluginMarketPage").then((m) => ({ default: m.PluginMarketPage })),
);
const PluginDeployersPage = lazy(() =>
  import("@/pages/PluginMarket/PluginDeployersPage").then((m) => ({
    default: m.PluginDeployersPage,
  })),
);
const ActiveThemePluginHost = lazy(() =>
  import("@/pages/PluginMarket/ActiveThemePluginHost").then((m) => ({
    default: m.ActiveThemePluginHost,
  })),
);
const ModelMarketPage = lazy(() =>
  import("@/pages/ModelMarket/ModelMarketPage").then((m) => ({ default: m.ModelMarketPage })),
);
const AIPreAnnotatePage = lazy(() =>
  import("@/pages/AIPreAnnotate/AIPreAnnotatePage").then((m) => ({ default: m.default })),
);
const AIPreAnnotateLayout = lazy(() =>
  import("@/pages/AIPreAnnotate/AIPreAnnotateLayout").then((m) => ({ default: m.default })),
);
const AIPreAnnotateJobsPage = lazy(() =>
  import("@/pages/AIPreAnnotate/AIPreAnnotateJobsPage").then((m) => ({ default: m.default })),
);
const GlobalPipelineLibraryPage = lazy(() =>
  import("@/pages/AIPreAnnotate/GlobalPipelineLibraryPage").then((m) => ({ default: m.default })),
);
const GlobalFailuresImportPage = lazy(() =>
  import("@/pages/AIPreAnnotate/GlobalFailuresImportPage").then((m) => ({ default: m.default })),
);
const ProjectPreannotatePage = lazy(() =>
  import("@/pages/AIPreAnnotate/ProjectPreannotatePage").then((m) => ({
    default: m.ProjectPreannotatePage,
  })),
);
const AdminPeoplePage = lazy(() =>
  import("@/pages/Admin/AdminPeoplePage").then((m) => ({ default: m.AdminPeoplePage })),
);
const AnalyticsPage = lazy(() =>
  import("@/pages/Admin/AnalyticsPage").then((m) => ({ default: m.AnalyticsPage })),
);
const SystemHealthPage = lazy(() =>
  import("@/pages/Admin/SystemHealthPage").then((m) => ({ default: m.SystemHealthPage })),
);
const MyPerformancePage = lazy(() =>
  import("@/pages/Me/MyPerformancePage").then((m) => ({ default: m.MyPerformancePage })),
);
const ReviewQueueStatesPage = import.meta.env.DEV
  ? lazy(() =>
      import("@/states/review-queue/ReviewQueueStatesPage").then((m) => ({
        default: m.ReviewQueueStatesPage,
      })),
    )
  : null;
import { RequireAuth } from "@/components/routing/RequireAuth";
import { RequirePagePermission } from "@/components/routing/RequirePagePermission";
import { RequireProjectAccess } from "@/components/routing/RequireProjectAccess";
import { useAuthStore } from "@/stores/authStore";
import { usePermissions } from "@/hooks/usePermissions";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useFabAutoHideDriver } from "@/stores/fabRevealStore";
import { initBugReportCapture, patchFetchForBugCapture } from "@/utils/bugReportCapture";
import { PageLoader } from "@/components/PageLoader";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import { NAV } from "@/components/shell/navigation";
import {
  currentWorkbenchReturnTo,
  NARROW_WORKBENCH_QUERY,
  resolveWorkbenchReturnTo,
} from "@/utils/workbenchNavigation";
import { DiscussionDraftProvider } from "@/pages/Workbench/state/DiscussionDraftProvider";
import { useAuthenticatedDiscussionSession } from "@/pages/Workbench/state/useAuthenticatedDiscussionSession";
import { DesktopBridgeHost } from "@/components/desktop/DesktopBridgeHost";
import { InfraReturnBoundary } from "@/components/routing/InfraReturnBoundary";
import styles from "./App.module.css";

function DashboardRouter() {
  const { role } = usePermissions();
  switch (role) {
    case "super_admin":
      return <AdminProjectsDashboard />;
    case "project_admin":
      return <DashboardPage />;
    case "employee":
      return <EmployeeDashboard />;
    case "viewer":
      return <ViewerDashboard />;
    default:
      return <DashboardPage />;
  }
}

function OverviewRoute() {
  const { role } = usePermissions();
  return role === "super_admin" ? <AdminDashboard /> : <ProjectOverview />;
}

function RedirectWithSearch({ to }: { to: string }) {
  const { search } = useLocation();
  return <Navigate to={`${to}${search}`} replace />;
}

function LazyAppShell() {
  return (
    <Suspense fallback={<PageLoader />}>
      <AppShell />
    </Suspense>
  );
}

function DecisionQueueAuthBoundary() {
  const ownerId = useAuthStore((s) => s.user?.id ?? null);
  const prevOwnerRef = useRef(ownerId);
  useEffect(() => {
    if (prevOwnerRef.current === ownerId) return;
    prevOwnerRef.current = ownerId;
    useDecisionDialogStore.getState().cancelAll();
  }, [ownerId]);
  return null;
}

function WorkbenchRoute({ mode = "annotate" }: { mode?: WorkbenchMode }) {
  const { id } = useParams();
  const { search } = useLocation();
  const sessionId = useAuthStore((s) => s.sessionId);
  const isPersonal = useAuthStore((s) => s.user?.edition === "personal");
  const narrow = useMediaQuery(NARROW_WORKBENCH_QUERY);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!id || narrow || (mode === "review" && isPersonal)) return;
    return startWorkbenchRoutePrefetch(queryClient, { projectId: id, mode, search });
  }, [id, isPersonal, mode, narrow, queryClient, search]);

  if (mode === "review" && isPersonal) {
    return <Navigate to="/unauthorized" replace />;
  }

  return (
    <RequireProjectAccess capability={mode === "review" ? "review.write" : "annotation.write"}>
      <WorkbenchEntry key={JSON.stringify([id, sessionId, mode])} mode={mode} />
    </RequireProjectAccess>
  );
}

function TeamOnlyAuthRoute({ children }: { children: React.ReactNode }) {
  const isPersonal = useAuthStore((s) => s.user?.edition === "personal");
  if (isPersonal) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

function WorkbenchEntry({ mode }: { mode: WorkbenchMode }) {
  const narrow = useMediaQuery(NARROW_WORKBENCH_QUERY);
  const [entered, setEntered] = useState(!narrow);
  if (!entered && !narrow) setEntered(true);
  return entered ? <FullScreenWorkbench mode={mode} /> : <NarrowWorkbenchEntry mode={mode} />;
}

function FullScreenWorkbench({ mode }: { mode: WorkbenchMode }) {
  useUserPreferences();
  const [imageRead] = useState(createWorkbenchImageRead);
  const { search } = useLocation();
  useEffect(() => imageRead.cancel, [imageRead]);
  useEffect(() => {
    imageRead.discardUnless(new URLSearchParams(search).get("task"));
  }, [imageRead, search]);
  const bugDrawerOpen = useBugDrawerStore((s) => s.open);
  const bugDrawerFocusId = useBugDrawerStore((s) => s.focusBugId);
  const closeBugDrawer = useBugDrawerStore((s) => s.close);

  useEffect(() => {
    patchFetchForBugCapture();
    initBugReportCapture();
  }, []);
  useEffect(() => {
    document.documentElement.dataset.density = "workbench";
    return () => {
      delete document.documentElement.dataset.density;
    };
  }, []);
  useHeartbeat();
  useFabAutoHideDriver();

  return (
    <div className={styles.fullScreenWorkbench} data-density="workbench">
      <WorkbenchImageReadContext.Provider value={imageRead}>
        <WorkbenchOpening mode={mode} />
        <Suspense fallback={<PageLoader />}>
          <WorkbenchPage mode={mode} />
        </Suspense>
      </WorkbenchImageReadContext.Provider>
      <Toaster />
      <DecisionDialogHost />
      {bugDrawerOpen && (
        <Suspense fallback={null}>
          <BugReportDrawer
            open={bugDrawerOpen}
            focusBugId={bugDrawerFocusId}
            onClose={closeBugDrawer}
          />
        </Suspense>
      )}
    </div>
  );
}

function NarrowWorkbenchEntry({ mode }: { mode: WorkbenchMode }) {
  const { id } = useParams();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const batch = params.get("batch");
  const queue = new URLSearchParams();
  if (batch) {
    if (mode === "review" && id) queue.set("project", id);
    queue.set("batch", batch);
  }
  const fallback = `/${mode}${batch ? `?${queue}` : ""}`;
  const backTarget = resolveWorkbenchReturnTo(
    params.get("returnTo"),
    currentWorkbenchReturnTo(location),
    fallback,
  );
  const queueLabel = mode === "review" ? "返回审核队列" : "返回标注队列";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  return (
    <main
      aria-labelledby="workbench-entry-title"
      className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-4 px-(--sc-pad-page-x) py-(--sc-pad-empty-y) text-foreground"
    >
      <h1
        id="workbench-entry-title"
        ref={heading}
        tabIndex={-1}
        className="text-heading font-semibold"
      >
        {mode === "review" ? "请在桌面端打开审核画布" : "请在桌面端打开标注画布"}
      </h1>
      <p className="text-sm text-muted-foreground">
        当前窗口不足 768 像素宽，画布尚未打开。将窗口加宽至至少 768 像素，或在电脑上打开此链接。
      </p>
      <Link to={backTarget} replace className={buttonVariants()}>
        {backTarget === fallback ? queueLabel : "返回来源页面"}
      </Link>
    </main>
  );
}

export function App() {
  const discussionSession = useAuthenticatedDiscussionSession();
  useNotificationSocket();
  return (
    <DiscussionDraftProvider {...discussionSession}>
      <DecisionQueueAuthBoundary />
      <DesktopBridgeHost />
      <Suspense fallback={null}>
        <WhatsNewDialog />
        <ActiveThemePluginHost />
      </Suspense>
      <Routes>
        <Route element={<AuthLayout />}>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/register"
            element={
              <TeamOnlyAuthRoute>
                <Suspense fallback={null}>
                  <RegisterPage />
                </Suspense>
              </TeamOnlyAuthRoute>
            }
          />
          <Route
            path="/forgot-password"
            element={
              <TeamOnlyAuthRoute>
                <Suspense fallback={null}>
                  <ForgotPasswordPage />
                </Suspense>
              </TeamOnlyAuthRoute>
            }
          />
          <Route
            path="/reset-password"
            element={
              <TeamOnlyAuthRoute>
                <Suspense fallback={null}>
                  <ResetPasswordPage />
                </Suspense>
              </TeamOnlyAuthRoute>
            }
          />
          <Route
            path="/verify-email"
            element={
              <TeamOnlyAuthRoute>
                <Suspense fallback={null}>
                  <VerifyEmailPage />
                </Suspense>
              </TeamOnlyAuthRoute>
            }
          />
        </Route>
        {ReviewQueueStatesPage && (
          <Route
            path="/states/review-queue"
            element={
              <Suspense fallback={null}>
                <ReviewQueueStatesPage />
              </Suspense>
            }
          />
        )}

        <Route
          path="/projects/:id/annotate"
          element={
            <RequireAuth>
              <WorkbenchRoute />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/review"
          element={
            <RequireAuth>
              <WorkbenchRoute mode="review" />
            </RequireAuth>
          }
        />
        <Route
          element={
            <RequireAuth>
              <LazyAppShell />
            </RequireAuth>
          }
        >
          <Route
            path="/projects/:id/data-manager"
            element={
              <RequireProjectAccess capability="project.read">
                <Outlet />
              </RequireProjectAccess>
            }
          >
            <Route index element={<ProjectDataManagerRoute />} />
            <Route path="overview" element={<ProjectDataManagerOverviewPage />} />
            <Route path="data" element={<ProjectDataManagerPage />} />
            <Route path="members" element={<ProjectDataManagerMembersPage />} />
            <Route path="*" element={<Navigate replace to="data" />} />
          </Route>
          <Route index element={<Navigate to={NAV.overview.path} replace />} />
          <Route path="/dashboard" element={<DashboardRouter />} />
          <Route path={NAV.overview.path} element={<OverviewRoute />} />
          <Route path="/projects" element={<RedirectWithSearch to="/dashboard" />} />
          <Route
            path="/admin/people"
            element={
              <RequirePagePermission pageKey="admin-people">
                <AdminPeoplePage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/admin/analytics"
            element={
              <RequirePagePermission pageKey="admin-analytics">
                <AnalyticsPage />
              </RequirePagePermission>
            }
          />
          <Route path="/health" element={<RedirectWithSearch to="/admin/health" />} />
          <Route
            path="/admin/health"
            element={
              <RequirePagePermission pageKey="admin-health">
                <SystemHealthPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/me/performance"
            element={
              <RequirePagePermission pageKey="my-performance">
                <MyPerformancePage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/review"
            element={
              <RequirePagePermission pageKey="review">
                <ReviewPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/annotate"
            element={
              <RequirePagePermission pageKey="annotate">
                <AnnotatePage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/users"
            element={
              <RequirePagePermission pageKey="users">
                <UsersPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/datasets/:datasetId/:section"
            element={
              <RequirePagePermission pageKey="datasets">
                <DatasetDetailPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/datasets/:datasetId"
            element={
              <RequirePagePermission pageKey="datasets">
                <DatasetDetailPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/datasets"
            element={
              <RequirePagePermission pageKey="datasets">
                <DatasetsPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/storage"
            element={
              <RequirePagePermission pageKey="storage">
                <StoragePage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/ai-pre"
            element={
              <RequirePagePermission pageKey="ai-pre">
                <AIPreAnnotateLayout />
              </RequirePagePermission>
            }
          >
            <Route index element={<AIPreAnnotatePage />} />
            <Route path="pipelines" element={<GlobalPipelineLibraryPage />} />
            <Route
              path="pipelines/new"
              element={<GlobalPipelineLibraryPage initialPanelMode="create" />}
            />
            <Route
              path="pipelines/:pipelineId/edit"
              element={<GlobalPipelineLibraryPage initialPanelMode="edit" />}
            />
            <Route path="jobs" element={<AIPreAnnotateJobsPage />} />
            <Route path="failures" element={<GlobalFailuresImportPage />} />
          </Route>
          <Route
            path="/model-market"
            element={
              <RequirePagePermission pageKey="model-market">
                <ModelMarketPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/model-market/video-jobs"
            element={<Navigate to="/ai-pre/jobs?tab=video" replace />}
          />
          <Route
            path="/training"
            element={
              <RequirePagePermission pageKey="training">
                <TrainingPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/audit"
            element={
              <RequirePagePermission pageKey="audit">
                <AuditPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/bugs"
            element={
              <RequirePagePermission pageKey="bugs">
                <BugsPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/settings"
            element={
              <RequirePagePermission pageKey="settings">
                <SettingsRoute />
              </RequirePagePermission>
            }
          />
          <Route
            path="/settings/profile"
            element={
              <RequirePagePermission pageKey="settings">
                <SettingsProfilePage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/settings/apikeys"
            element={
              <RequirePagePermission pageKey="settings">
                <SettingsApiKeysPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/settings/notifications"
            element={
              <RequirePagePermission pageKey="settings">
                <SettingsNotificationsPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/settings/system"
            element={
              <RequirePagePermission pageKey="settings">
                <SettingsSystemPage />
              </RequirePagePermission>
            }
          />
          <Route
            path="/projects/:id/preannotate"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectPreannotatePage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/preannotate/pipeline/new"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectPreannotatePage
                  forcedSection="pipeline"
                  initialPipelineModalMode="create"
                />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/preannotate/pipeline/:pipelineId/edit"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectPreannotatePage forcedSection="pipeline" initialPipelineModalMode="edit" />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/preannotate/:section"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectPreannotatePage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/settings"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectSettingsRoute />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/settings/:section"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectSettingsPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/lineage/:kind/:nodeId"
            element={
              <RequireProjectAccess capability="project.manage">
                <ModelLineagePage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/active-learning/:roundId"
            element={
              <RequireProjectAccess capability="project.manage">
                <ActiveLearningRoundPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/active-learning"
            element={
              <RequireProjectAccess capability="project.manage">
                <ActiveLearningPage />
              </RequireProjectAccess>
            }
          >
            <Route path="new" element={<ActiveLearningCreatePage />} />
          </Route>
          <Route
            path="/projects/:id/learning/evaluations/:evaluationId"
            element={
              <RequireProjectAccess capability="project.manage">
                <SampleEvaluationPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/evaluations"
            element={
              <RequireProjectAccess capability="project.manage">
                <SampleEvaluationPage />
              </RequireProjectAccess>
            }
          >
            <Route path="new" element={<SampleEvaluationCreatePage />} />
          </Route>
          <Route
            path="/projects/:id/learning/compare"
            element={
              <RequireProjectAccess capability="project.manage">
                <TrainingComparisonPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/experiments/:runId"
            element={
              <RequireProjectAccess capability="project.manage">
                <TrainingExperimentPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/experiments"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectLearningExperimentsPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/data/:datasetId"
            element={
              <RequireProjectAccess capability="project.manage">
                <TrainingDatasetPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/data"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectLearningDataPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/models/:modelId"
            element={
              <RequireProjectAccess capability="project.manage">
                <TrainingModelPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/models"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectLearningModelsPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning/automation"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectLearningAutomationPage />
              </RequireProjectAccess>
            }
          />
          <Route
            path="/projects/:id/learning"
            element={
              <RequireProjectAccess capability="project.manage">
                <ProjectLearningPage />
              </RequireProjectAccess>
            }
          >
            <Route path="new" element={<TrainingCreatePage />} />
          </Route>
          <Route element={<InfraReturnBoundary key={discussionSession.sessionId} />}>
            <Route
              path="/plugins"
              element={
                <RequirePagePermission pageKey="plugins">
                  <PluginMarketPage />
                </RequirePagePermission>
              }
            />
            <Route
              path="/plugins/deployers"
              element={
                <RequirePagePermission pageKey="plugins">
                  <PluginDeployersPage />
                </RequirePagePermission>
              }
            />
            <Route
              path="/remote-nodes"
              element={
                <RequirePagePermission pageKey="remote-nodes">
                  <RemoteNodesPage />
                </RequirePagePermission>
              }
            />
          </Route>
          <Route
            path="/project-templates"
            element={
              <RequirePagePermission pageKey="project-templates">
                <ProjectTemplatesPage />
              </RequirePagePermission>
            }
          />
          <Route path="/unauthorized" element={<UnauthorizedPage />} />
          <Route path="*" element={<Navigate to={NAV.overview.path} replace />} />
        </Route>
      </Routes>
    </DiscussionDraftProvider>
  );
}
