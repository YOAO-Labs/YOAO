import { describe, expect, it } from "vitest";
import { ROLE_PAGE_ACCESS } from "@/constants/permissions";
import type { PlatformRole } from "@/types";
import {
  ACCOUNT_DESTINATIONS,
  buildSectionTreeItems,
  buildSystemTreeItems,
  getPluginMarketNavigation,
  getSettingsNavigation,
  getSystemRailMeta,
  getVisibleNavSections,
  isStorageNavVisible,
  NAV,
  navSectionsForRole,
  pluginMarketSectionPath,
  resolveSidebarRoutePanel,
  settingsSectionPath,
} from "./navigation";

const ALL_ROLES: readonly PlatformRole[] = ["super_admin", "project_admin", "employee", "viewer"];

function getPluginsSection(role: PlatformRole) {
  const section = getVisibleNavSections(role, ROLE_PAGE_ACCESS[role]).find(
    (entry) => entry.id === "plugins",
  );
  if (!section) {
    throw new Error(`Expected plugins section to be visible for ${role}`);
  }
  return section;
}

describe("plugin market primary rail navigation", () => {
  it("promotes plugins to the primary rail with puzzle icon and removes it from ACCOUNT_DESTINATIONS", () => {
    expect(NAV.plugins.icon).toBe("puzzle");
    expect(ACCOUNT_DESTINATIONS.some((dest) => dest.page === "plugins")).toBe(false);

    for (const role of ALL_ROLES) {
      const sections = navSectionsForRole(role);
      const pluginsSection = sections[sections.length - 1];
      expect(pluginsSection).toEqual({
        id: "plugins",
        icon: "puzzle",
        shortLabel: "插件",
        label: "插件市场",
        items: ["plugins"],
      });
    }
  });

  it("restores flatSettingsOnly for employee and viewer while keeping system menu for admins", () => {
    expect(getSystemRailMeta("employee", ROLE_PAGE_ACCESS.employee)).toEqual({
      title: "设置",
      shortLabel: "设置",
      defaultPath: "/settings",
      flatSettingsOnly: true,
    });
    expect(getSystemRailMeta("viewer", ROLE_PAGE_ACCESS.viewer)).toEqual({
      title: "设置",
      shortLabel: "设置",
      defaultPath: "/settings",
      flatSettingsOnly: true,
    });
    expect(
      getSystemRailMeta("project_admin", ROLE_PAGE_ACCESS.project_admin)?.flatSettingsOnly,
    ).toBe(false);
    expect(getSystemRailMeta("super_admin", ROLE_PAGE_ACCESS.super_admin)?.flatSettingsOnly).toBe(
      false,
    );
  });

  it("resolves /plugins to the plugins primary section panel for all roles", () => {
    for (const role of ALL_ROLES) {
      const allowedPages = ROLE_PAGE_ACCESS[role];
      const sections = getVisibleNavSections(role, allowedPages);
      const panel = resolveSidebarRoutePanel({
        pathname: "/plugins",
        role,
        allowedPages,
        sections,
      });

      expect(panel.kind).toBe("section");
      if (panel.kind === "section") {
        expect(panel.section.id).toBe("plugins");
        expect(panel.section.icon).toBe("puzzle");
      }
    }
  });

  it("builds role-specific plugin market section paths", () => {
    expect(pluginMarketSectionPath("plugins", "super_admin")).toBe("/plugins");
    expect(pluginMarketSectionPath("instances", "super_admin")).toBe("/plugins?tab=governance");
    expect(pluginMarketSectionPath("deployers", "super_admin")).toBe("/plugins/deployers");
    expect(pluginMarketSectionPath("instances", "project_admin")).toBe("/plugins?tab=instances");
    expect(pluginMarketSectionPath("deployers", "project_admin")).toBe("/plugins");
    expect(pluginMarketSectionPath("instances", "employee")).toBe("/plugins");
    expect(pluginMarketSectionPath("instances", "viewer")).toBe("/plugins");
  });

  it("exposes /remote-nodes below /training in the ai section only for super_admin", () => {
    const saAi = getVisibleNavSections("super_admin", ROLE_PAGE_ACCESS.super_admin).find(
      (s) => s.id === "ai",
    );
    expect(saAi?.items.map((item) => item.path)).toEqual([
      "/ai-pre",
      "/model-market",
      "/training",
      "/remote-nodes",
    ]);
    for (const role of ["project_admin", "employee", "viewer"] as const) {
      const aiSection = getVisibleNavSections(role, ROLE_PAGE_ACCESS[role]).find(
        (s) => s.id === "ai",
      );
      expect(aiSection?.items.some((item) => item.path === "/remote-nodes") ?? false).toBe(false);
    }
  });

  it("builds super_admin plugin market navigation and sidebar items across URL states", () => {
    const section = getPluginsSection("super_admin");

    const catalogNav = getPluginMarketNavigation("super_admin", "");
    expect(catalogNav.selected.key).toBe("plugins");
    expect(catalogNav.hasSelectedPlugin).toBe(false);
    expect(
      buildSectionTreeItems({
        section,
        pathname: "/plugins",
        search: "",
        role: "super_admin",
        reviewCount: 0,
        preAnnotatedTotal: 0,
        failedTotal: 0,
      }),
    ).toEqual([
      {
        id: "plugins-plugins",
        label: "插件",
        icon: "blocks",
        to: "/plugins",
        active: true,
        allowReselect: false,
        replace: false,
      },
      {
        id: "plugins-instances",
        label: "实例",
        icon: "shield",
        to: "/plugins?tab=governance",
        active: false,
        allowReselect: false,
        replace: false,
      },
      {
        id: "plugins-deployers",
        label: "部署器",
        icon: "cpu",
        to: "/plugins/deployers",
        active: false,
        allowReselect: false,
        replace: false,
      },
    ]);

    expect(
      buildSectionTreeItems({
        section,
        pathname: "/plugins/deployers",
        search: "",
        role: "super_admin",
        reviewCount: 0,
        preAnnotatedTotal: 0,
        failedTotal: 0,
      }),
    ).toEqual([
      {
        id: "plugins-plugins",
        label: "插件",
        icon: "blocks",
        to: "/plugins",
        active: false,
        allowReselect: false,
        replace: false,
      },
      {
        id: "plugins-instances",
        label: "实例",
        icon: "shield",
        to: "/plugins?tab=governance",
        active: false,
        allowReselect: false,
        replace: false,
      },
      {
        id: "plugins-deployers",
        label: "部署器",
        icon: "cpu",
        to: "/plugins/deployers",
        active: true,
        allowReselect: false,
        replace: false,
      },
    ]);

    for (const search of ["?tab=governance", "?tab=instances"]) {
      const nav = getPluginMarketNavigation("super_admin", search);
      expect(nav.selected.key).toBe("instances");
      expect(nav.hasSelectedPlugin).toBe(false);
      expect(
        buildSectionTreeItems({
          section,
          pathname: "/plugins",
          search,
          role: "super_admin",
          reviewCount: 0,
          preAnnotatedTotal: 0,
          failedTotal: 0,
        }),
      ).toEqual([
        {
          id: "plugins-plugins",
          label: "插件",
          icon: "blocks",
          to: "/plugins",
          active: false,
          allowReselect: false,
          replace: false,
        },
        {
          id: "plugins-instances",
          label: "实例",
          icon: "shield",
          to: "/plugins?tab=governance",
          active: true,
          allowReselect: false,
          replace: false,
        },
        {
          id: "plugins-deployers",
          label: "部署器",
          icon: "cpu",
          to: "/plugins/deployers",
          active: false,
          allowReselect: false,
          replace: false,
        },
      ]);
    }

    const detailSearch = "?plugin=libreyolo&pTab=setup";
    const detailNav = getPluginMarketNavigation("super_admin", detailSearch);
    expect(detailNav.selected.key).toBe("plugins");
    expect(detailNav.hasSelectedPlugin).toBe(true);
    expect(
      buildSectionTreeItems({
        section,
        pathname: "/plugins",
        search: detailSearch,
        role: "super_admin",
        reviewCount: 0,
        preAnnotatedTotal: 0,
        failedTotal: 0,
      }),
    ).toEqual([
      {
        id: "plugins-plugins",
        label: "插件",
        icon: "blocks",
        to: "/plugins",
        active: true,
        allowReselect: true,
        replace: false,
      },
      {
        id: "plugins-instances",
        label: "实例",
        icon: "shield",
        to: "/plugins?tab=governance",
        active: false,
        allowReselect: true,
        replace: false,
      },
      {
        id: "plugins-deployers",
        label: "部署器",
        icon: "cpu",
        to: "/plugins/deployers",
        active: false,
        allowReselect: true,
        replace: false,
      },
    ]);

    const offRouteItems = buildSectionTreeItems({
      section,
      pathname: "/dashboard",
      search: detailSearch,
      role: "super_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    expect(offRouteItems.every((item) => !item.active && !item.allowReselect)).toBe(true);
  });

  it("builds project_admin plugin market navigation with layers icon and instances tab routing", () => {
    const section = getPluginsSection("project_admin");

    expect(
      buildSectionTreeItems({
        section,
        pathname: "/plugins",
        search: "",
        role: "project_admin",
        reviewCount: 0,
        preAnnotatedTotal: 0,
        failedTotal: 0,
      }),
    ).toEqual([
      {
        id: "plugins-plugins",
        label: "插件",
        icon: "blocks",
        to: "/plugins",
        active: true,
        allowReselect: false,
        replace: false,
      },
      {
        id: "plugins-instances",
        label: "实例",
        icon: "layers",
        to: "/plugins?tab=instances",
        active: false,
        allowReselect: false,
        replace: false,
      },
    ]);

    expect(getPluginMarketNavigation("project_admin", "?tab=governance").selected.key).toBe(
      "plugins",
    );

    const instancesItems = buildSectionTreeItems({
      section,
      pathname: "/plugins",
      search: "?tab=instances",
      role: "project_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    expect(instancesItems[0].active).toBe(false);
    expect(instancesItems[1].active).toBe(true);
    expect(instancesItems[1].to).toBe("/plugins?tab=instances");

    const detailItems = buildSectionTreeItems({
      section,
      pathname: "/plugins",
      search: "?plugin=libreyolo&pTab=setup",
      role: "project_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    expect(detailItems[0].active).toBe(true);
    expect(detailItems[0].allowReselect).toBe(true);
    expect(detailItems[1].active).toBe(false);
    expect(detailItems[1].allowReselect).toBe(true);
  });

  it("limits employee and viewer plugin market navigation to the 插件 view", () => {
    for (const role of ["employee", "viewer"] as const) {
      const section = getPluginsSection(role);

      for (const search of ["", "?tab=governance", "?tab=instances"]) {
        const nav = getPluginMarketNavigation(role, search);
        expect(nav.sections).toEqual([{ key: "plugins", label: "插件", icon: "blocks" }]);
        expect(nav.selected.key).toBe("plugins");
        expect(nav.hasSelectedPlugin).toBe(false);
        expect(
          buildSectionTreeItems({
            section,
            pathname: "/plugins",
            search,
            role,
            reviewCount: 0,
            preAnnotatedTotal: 0,
            failedTotal: 0,
          }),
        ).toEqual([
          {
            id: "plugins-plugins",
            label: "插件",
            icon: "blocks",
            to: "/plugins",
            active: true,
            allowReselect: false,
            replace: false,
          },
        ]);
      }

      expect(
        buildSectionTreeItems({
          section,
          pathname: "/plugins",
          search: "?plugin=libreyolo&pTab=setup",
          role,
          reviewCount: 0,
          preAnnotatedTotal: 0,
          failedTotal: 0,
        }),
      ).toEqual([
        {
          id: "plugins-plugins",
          label: "插件",
          icon: "blocks",
          to: "/plugins",
          active: true,
          allowReselect: true,
          replace: false,
        },
      ]);
    }
  });
});

describe("independent settings navigation", () => {
  it("builds independent settings paths and strips legacy section params", () => {
    expect(settingsSectionPath("profile")).toBe("/settings/profile");
    expect(settingsSectionPath("apikeys")).toBe("/settings/apikeys");
    expect(settingsSectionPath("notifications")).toBe("/settings/notifications");
    expect(settingsSectionPath("system", "?section=system&tab=runtime", "#baseline")).toBe(
      "/settings/system?tab=runtime#baseline",
    );
  });

  it("resolves active settings section from pathname and legacy query and highlights sidebar items", () => {
    expect(getSettingsNavigation("super_admin", "", "/settings/notifications").selected.key).toBe(
      "notifications",
    );
    expect(getSettingsNavigation("super_admin", "?section=apikeys", "/settings").selected.key).toBe(
      "apikeys",
    );
    expect(getSettingsNavigation("employee", "", "/settings/system").selected.key).toBe("profile");

    const employeeItems = buildSystemTreeItems({
      pathname: "/settings/notifications",
      search: "",
      role: "employee",
      allowedPages: ROLE_PAGE_ACCESS.employee,
      flatSettingsOnly: true,
    });
    expect(
      employeeItems.map((item) => ({ id: item.id, to: item.to, active: item.active })),
    ).toEqual([
      { id: "sys-set-profile", to: "/settings/profile", active: false },
      { id: "sys-set-apikeys", to: "/settings/apikeys", active: false },
      { id: "sys-set-notifications", to: "/settings/notifications", active: true },
    ]);

    const adminItems = buildSystemTreeItems({
      pathname: "/settings/system",
      search: "?tab=runtime",
      role: "super_admin",
      allowedPages: ROLE_PAGE_ACCESS.super_admin,
      flatSettingsOnly: false,
    });
    const settingsGroup = adminItems.find((item) => item.id === "sys-settings");
    expect(settingsGroup?.active).toBe(true);
    expect(
      settingsGroup?.children?.map((item) => ({ id: item.id, to: item.to, active: item.active })),
    ).toEqual([
      { id: "sys-set-profile", to: "/settings/profile", active: false },
      { id: "sys-set-apikeys", to: "/settings/apikeys", active: false },
      { id: "sys-set-notifications", to: "/settings/notifications", active: false },
      { id: "sys-set-system", to: "/settings/system?tab=runtime", active: true },
    ]);
  });
});

describe("independent dataset detail navigation", () => {
  it("resolves /datasets/:datasetId/* to a dedicated dataset context panel while keeping assets list static", () => {
    const allowedPages = ROLE_PAGE_ACCESS.super_admin;
    const sections = getVisibleNavSections("super_admin", allowedPages);
    const assetsSection = sections.find((entry) => entry.id === "assets");
    if (!assetsSection) throw new Error("Expected assets section");

    expect(
      resolveSidebarRoutePanel({
        pathname: "/datasets",
        role: "super_admin",
        allowedPages,
        sections,
      }),
    ).toEqual({ kind: "section", section: assetsSection });

    expect(
      resolveSidebarRoutePanel({
        pathname: "/datasets/ds-1/analytics",
        role: "super_admin",
        allowedPages,
        sections,
        datasetId: "ds-1",
      }),
    ).toEqual({ kind: "dataset", datasetId: "ds-1" });

    const items = buildSectionTreeItems({
      section: assetsSection,
      pathname: "/datasets",
      search: "",
      role: "super_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    const datasetItem = items.find((item) => item.id === "nav-datasets");
    expect(datasetItem).toEqual({
      id: "nav-datasets",
      label: "数据集",
      icon: "layers",
      to: "/datasets",
      active: true,
    });
    expect(datasetItem?.children).toBeUndefined();
  });
});

describe("workspace overview navigation", () => {
  it("places 平台概览 first in 工作区 for all roles and resolves /overview to the workspace panel", () => {
    for (const role of ALL_ROLES) {
      const allowedPages = ROLE_PAGE_ACCESS[role];
      const sections = getVisibleNavSections(role, allowedPages);
      const workspaceSection = sections.find((entry) => entry.id === "workspace");
      if (!workspaceSection) {
        throw new Error(`Expected workspace section for ${role}`);
      }
      expect(workspaceSection.items[0]).toEqual(NAV.overview);

      const panel = resolveSidebarRoutePanel({
        pathname: "/overview",
        role,
        allowedPages,
        sections,
      });
      expect(panel).toEqual({ kind: "section", section: workspaceSection });
    }
  });

  it("keeps nav-overview distinct from nav-dashboard across roles including employee mode tree", () => {
    const adminWorkspace = getVisibleNavSections("super_admin", ROLE_PAGE_ACCESS.super_admin)[0];
    const adminItems = buildSectionTreeItems({
      section: adminWorkspace,
      pathname: "/overview",
      search: "",
      role: "super_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    expect(adminItems[0]).toEqual({
      id: "nav-overview",
      label: "平台概览",
      icon: "home",
      to: "/overview",
      active: true,
    });
    expect(adminItems[1]).toEqual({
      id: "nav-dashboard",
      label: "项目管理",
      icon: "folderKanban",
      to: "/dashboard",
      active: false,
    });

    const employeeWorkspace = getVisibleNavSections("employee", ROLE_PAGE_ACCESS.employee)[0];
    const employeeItems = buildSectionTreeItems({
      section: employeeWorkspace,
      pathname: "/dashboard",
      search: "?mode=review",
      role: "employee",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    expect(employeeItems[0]).toEqual({
      id: "nav-overview",
      label: "平台概览",
      icon: "home",
      to: "/overview",
      active: false,
    });
    expect(employeeItems[0].children).toBeUndefined();
    expect(employeeItems[1].id).toBe("nav-dashboard");
    expect(employeeItems[1].active).toBe(true);
    expect(employeeItems[1].children?.find((sub) => sub.id === "emp-review")?.active).toBe(true);
  });
});

describe("storage management role layering and desktop visibility boundary", () => {
  it("shows full storage tree for super_admin and only locations + video-failures for project_admin", () => {
    const superAssets = getVisibleNavSections("super_admin", ROLE_PAGE_ACCESS.super_admin).find(
      (entry) => entry.id === "assets",
    );
    if (!superAssets) throw new Error("Expected assets section for super_admin");
    const superItems = buildSectionTreeItems({
      section: superAssets,
      pathname: "/storage",
      search: "?tab=locations",
      role: "super_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    const superStorage = superItems.find((item) => item.id === "nav-storage");
    expect(superStorage?.children?.map((c) => c.id)).toEqual([
      "storage-locations",
      "storage-agents",
      "storage-bindings",
      "storage-migration",
      "storage-usage",
      "storage-video-failures",
    ]);

    const projectAdminAssets = getVisibleNavSections(
      "project_admin",
      ROLE_PAGE_ACCESS.project_admin,
    ).find((entry) => entry.id === "assets");
    if (!projectAdminAssets) throw new Error("Expected assets section for project_admin");
    const projectAdminItems = buildSectionTreeItems({
      section: projectAdminAssets,
      pathname: "/storage",
      search: "?tab=locations",
      role: "project_admin",
      reviewCount: 0,
      preAnnotatedTotal: 0,
      failedTotal: 0,
    });
    const projectAdminStorage = projectAdminItems.find((item) => item.id === "nav-storage");
    expect(projectAdminStorage?.children?.map((c) => c.id)).toEqual([
      "storage-locations",
      "storage-video-failures",
    ]);
  });

  it("hides storage navigation in desktop mode and for non-admin roles", () => {
    expect(isStorageNavVisible("super_admin")).toBe(true);
    expect(isStorageNavVisible("project_admin")).toBe(true);
    expect(isStorageNavVisible("employee")).toBe(false);
    expect(isStorageNavVisible("viewer")).toBe(false);
    expect(isStorageNavVisible("super_admin", { desktopMode: true })).toBe(false);
    expect(isStorageNavVisible("project_admin", { desktopMode: true })).toBe(false);
  });
});
