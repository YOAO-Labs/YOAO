import { afterEach, describe, expect, it, vi } from "vitest";
import { workbenchPluginsApi } from "./workbenchPlugins";

describe("workbench bundle transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the original file, source and approval fields as browser multipart data for both flows", async () => {
    const requests: Array<{ path: string; body: FormData }> = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).has("content-type")).toBe(false);
      expect(init.body).toBeInstanceOf(FormData);
      requests.push({ path, body: init.body as FormData });
      return Response.json({});
    });
    const source = "https://plugins.example.org/releases/panel.zip";
    const file = new File([new Uint8Array([80, 75, 3, 4])], "panel.zip");
    await workbenchPluginsApi.preflight(file, source);
    await workbenchPluginsApi.install(file, "first-digest", source);
    await workbenchPluginsApi.updatePreflight("install/id", file, source);
    await workbenchPluginsApi.update("install/id", file, "update-digest", true, source);

    const root = "/api/v1/workbench-plugins";
    expect(requests.map(({ path }) => path)).toEqual([
      `${root}/preflight`,
      `${root}/install`,
      `${root}/installations/install%2Fid/update-preflight`,
      `${root}/installations/install%2Fid/update`,
    ]);
    for (const { body } of requests) {
      expect(body.get("bundle")).toBe(file);
      expect(body.get("install_source")).toBe(source);
    }
    expect(requests.map(({ body }) => body.get("expected_preflight_digest"))).toEqual([
      null,
      "first-digest",
      null,
      "update-digest",
    ]);
    expect(requests[3].body.get("confirm_changes")).toBe("true");
  });
});
