import { apiClient } from "./client";
import type {
  DeleteChannelBindingOut,
  NotificationChannelAdminListOut,
  NotificationChannelAdminOut,
  NotificationChannelProbeOut,
  NotificationChannelRegisterIn,
  NotificationChannelTransitionIn,
  NotificationChannelUpdateIn,
  UserChannelBindingUpsertIn,
  UserNotificationChannelBindingOut,
  UserNotificationChannelListOut,
  UserNotificationChannelOut,
  VerifyChannelAddressOut,
} from "./generated/types.gen";

export type {
  DeleteChannelBindingOut,
  NotificationChannelAdminListOut,
  NotificationChannelAdminOut,
  NotificationChannelProbeOut,
  NotificationChannelRegisterIn,
  NotificationChannelTransitionIn,
  NotificationChannelUpdateIn,
  UserChannelBindingUpsertIn,
  UserNotificationChannelBindingOut,
  UserNotificationChannelListOut,
  UserNotificationChannelOut,
  VerifyChannelAddressOut,
};

export const notificationChannelsApi = {
  listAdmin: async (includeRetired = true): Promise<NotificationChannelAdminOut[]> => {
    const res = await apiClient.get<NotificationChannelAdminListOut>(
      `/admin/notification-channels?include_retired=${includeRetired ? "true" : "false"}`,
    );
    return res.items;
  },
  registerAdmin: (payload: NotificationChannelRegisterIn) =>
    apiClient.silentPost<NotificationChannelAdminOut>("/admin/notification-channels", payload),
  updateAdmin: (channelId: string, payload: NotificationChannelUpdateIn) =>
    apiClient.patch<NotificationChannelAdminOut>(
      `/admin/notification-channels/${encodeURIComponent(channelId)}`,
      payload,
    ),
  probeAdmin: (channelId: string) =>
    apiClient.silentPost<NotificationChannelProbeOut>(
      `/admin/notification-channels/${encodeURIComponent(channelId)}/probe`,
    ),
  enableAdmin: (channelId: string, expectedRevision: number) =>
    apiClient.silentPost<NotificationChannelAdminOut>(
      `/admin/notification-channels/${encodeURIComponent(channelId)}/enable`,
      { expected_revision: expectedRevision } satisfies NotificationChannelTransitionIn,
    ),
  disableAdmin: (channelId: string, expectedRevision: number) =>
    apiClient.silentPost<NotificationChannelAdminOut>(
      `/admin/notification-channels/${encodeURIComponent(channelId)}/disable`,
      { expected_revision: expectedRevision } satisfies NotificationChannelTransitionIn,
    ),
  retireAdmin: (channelId: string, expectedRevision: number) =>
    apiClient.silentPost<NotificationChannelAdminOut>(
      `/admin/notification-channels/${encodeURIComponent(channelId)}/retire`,
      { expected_revision: expectedRevision } satisfies NotificationChannelTransitionIn,
    ),
  listUserChannels: async (): Promise<UserNotificationChannelOut[]> => {
    const res = await apiClient.get<UserNotificationChannelListOut>("/notification-channels");
    return res.items;
  },
  upsertBinding: (channelId: string, payload: UserChannelBindingUpsertIn) =>
    apiClient.put<UserNotificationChannelBindingOut>(
      `/notification-channels/${encodeURIComponent(channelId)}/binding`,
      payload,
    ),
  verifyAddress: (channelId: string) =>
    apiClient.silentPost<VerifyChannelAddressOut>(
      `/notification-channels/${encodeURIComponent(channelId)}/verify-address`,
    ),
  deleteBinding: (channelId: string) =>
    apiClient.silentDelete<DeleteChannelBindingOut>(
      `/notification-channels/${encodeURIComponent(channelId)}/binding`,
    ),
};
