import { expect, it } from "vitest";
import { safeDatasetReturn, storageLocationLink } from "./storageNavigation";

it("only returns to dataset surfaces while retaining filter/source/scan context", () => {
  const target =
    "/datasets/11111111-1111-1111-1111-111111111111?tab=sources&source=s&scan=r&page=3";
  expect(safeDatasetReturn(target)).toBe(target);
  const subRouteTarget =
    "/datasets/11111111-1111-1111-1111-111111111111/sources?source=s&scan=r&source_tab=history";
  expect(safeDatasetReturn(subRouteTarget)).toBe(subRouteTarget);
  expect(
    safeDatasetReturn("/datasets/11111111-1111-1111-1111-111111111111/analytics?stats_project=p1"),
  ).toBe("/datasets/11111111-1111-1111-1111-111111111111/analytics?stats_project=p1");
  expect(safeDatasetReturn("/datasets/11111111-1111-1111-1111-111111111111/unknown")).toBeNull();
  for (const value of [
    "https://evil.test/datasets",
    "//evil.test/datasets",
    "/\\evil.test/datasets",
    "/settings",
    "/datasets/../settings",
    "/datasets/not-an-id",
  ]) {
    expect(safeDatasetReturn(value)).toBeNull();
  }
  const link = new URL(storageLocationLink("location", target), "https://local.test");
  expect(link.searchParams.get("returnTo")).toBe(target);
  expect(link.searchParams.get("location")).toBe("location");
});

it("drops unsafe returnTo values from storageLocationLink", () => {
  const link = new URL(
    storageLocationLink("location-1", "https://evil.test/datasets"),
    "https://local.test",
  );
  expect(link.searchParams.get("location")).toBe("location-1");
  expect(link.searchParams.get("returnTo")).toBeNull();
});
