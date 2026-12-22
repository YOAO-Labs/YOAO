import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminInferenceDataChannelsApi,
  inferenceDataChannelDetailQueryKey,
  inferenceDataChannelsListQueryKey,
} from "./adminInferenceDataChannels";
import { apiClient } from "./client";

describe("adminInferenceDataChannelsApi", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches a single instance channel via encoded registry_id and forwards AbortSignal", async () => {
    const spy = vi.spyOn(apiClient, "silentGet").mockResolvedValueOnce({
      registry_id: "reg/1",
    });
    const controller = new AbortController();

    await adminInferenceDataChannelsApi.getChannel("reg/1", controller.signal);

    expect(spy).toHaveBeenCalledWith("/admin/inference-data-channels/reg%2F1", {
      signal: controller.signal,
    });
  });

  it("keeps overview list and per-instance detail query keys distinct", () => {
    const listTrue = inferenceDataChannelsListQueryKey(true);
    const listFalse = inferenceDataChannelsListQueryKey(false);
    const detailA = inferenceDataChannelDetailQueryKey("reg-a");
    const detailB = inferenceDataChannelDetailQueryKey("reg-b");

    expect(listTrue).not.toEqual(listFalse);
    expect(detailA).not.toEqual(detailB);
    expect(detailA).not.toEqual(listTrue);
  });
});
