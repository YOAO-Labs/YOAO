import { describe, expect, it } from "vitest";
import { ROLE_PAGE_ACCESS } from "@/constants/permissions";
import type { PlatformRole } from "@/types";
import {
  ACCOUNT_DESTINATIONS,
  buildSectionTreeItems,
  getPluginMarketNavigation,
  getSystemRailMeta,
  getVisibleNavSections,
  NAV,
  navSectionsForRole,
  pluginMarketSectionPath,
  resolveSidebarRoutePanel,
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
    expect(pluginMarketSectionPath("instances", "project_admin")).toBe("/plugins?tab=instances");
    expect(pluginMarketSectionPath("instances", "employee")).toBe("/plugins");
    expect(pluginMarketSectionPath("instances", "viewer")).toBe("/plugins");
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
