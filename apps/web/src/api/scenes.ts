import { apiClient } from "./client";
import type { TrajectoryResponse } from "@yoao/api-types";

export const scenesApi = {
  getTrajectory: (sceneId: string, init?: RequestInit) =>
    apiClient.get<TrajectoryResponse>(`/scenes/${sceneId}/trajectory`, init),
};
