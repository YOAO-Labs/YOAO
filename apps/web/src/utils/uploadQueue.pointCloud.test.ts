import { afterEach, expect, it, vi } from "vitest";

import { putWithProgress } from "./uploadQueue";

afterEach(() => vi.restoreAllMocks());

it("sends the signed Content-Type for a point cloud with no browser MIME", async () => {
  const file = new File(["point cloud"], "frame.laz");
  const setHeader = vi.spyOn(XMLHttpRequest.prototype, "setRequestHeader");
  vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    this.dispatchEvent(new ProgressEvent("load"));
  });

  await putWithProgress("https://storage.test/staged", file, "application/octet-stream", vi.fn());

  expect(setHeader).toHaveBeenCalledWith("Content-Type", "application/octet-stream");
  expect(send).toHaveBeenCalledWith(file);
});
