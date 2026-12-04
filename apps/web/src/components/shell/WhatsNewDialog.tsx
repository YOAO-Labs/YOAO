import { lazy, useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { AfterFirstOpen } from "@/components/ui/AfterFirstOpen";
import { authApi } from "@/api/auth";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import {
  appVersion,
  compareSemver,
  loadCurrentReleaseNotes,
  shouldShowReleaseNotes,
  type ReleaseNotes,
} from "@/utils/releaseNotes";

const WhatsNewDialogContent = lazy(() => import("./WhatsNewDialogContent"));

interface WhatsNewUiState {
  manualOpen: boolean;
  openManually: () => void;
  closeUi: () => void;
}

export const useWhatsNewStore = create<WhatsNewUiState>((set) => ({
  manualOpen: false,
  openManually: () => set({ manualOpen: true }),
  closeUi: () => set({ manualOpen: false }),
}));

export function WhatsNewDialog() {
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const manualOpen = useWhatsNewStore((s) => s.manualOpen);
  const closeUi = useWhatsNewStore((s) => s.closeUi);
  const [autoOpen, setAutoOpen] = useState(false);
  const [notes, setNotes] = useState<ReleaseNotes | null>(null);
  const shownRef = useRef<string | null>(null);
  const prevUserIdRef = useRef<string | null | undefined>(undefined);

  const due = Boolean(
    user && shouldShowReleaseNotes(user.preferences?.ui?.changelog_seen_version, appVersion),
  );

  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    prevUserIdRef.current = user?.id ?? null;
    if (!user) {
      shownRef.current = null;
      return;
    }
    if (!due) return;
    if (prevUserId !== null) return;
    const key = `${user.id}:${appVersion}`;
    if (shownRef.current === key) return;
    let alive = true;
    void loadCurrentReleaseNotes()
      .then((loaded) => {
        if (!alive) return;
        shownRef.current = key;
        setNotes(loaded);
        setAutoOpen(true);
      })
      .catch(() => {
        if (!alive) return;
        shownRef.current = key;
        setNotes(null);
        setAutoOpen(true);
      });
    return () => {
      alive = false;
    };
  }, [due, user]);

  useEffect(() => {
    if (!manualOpen) return;
    void loadCurrentReleaseNotes()
      .then((loaded) => setNotes((prev) => prev ?? loaded))
      .catch(() => {});
  }, [manualOpen]);

  const close = useCallback(() => {
    setAutoOpen(false);
    closeUi();
  }, [closeUi]);

  const acknowledge = useCallback(async () => {
    const ownerId = user?.id;
    if (!ownerId || !isCurrentAuthOwner(ownerId)) return;
    const currentUser = useAuthStore.getState().user;
    if (!currentUser || currentUser.id !== ownerId) return;
    if (compareSemver(appVersion, currentUser.preferences?.ui?.changelog_seen_version ?? "") <= 0) {
      return;
    }
    try {
      const preferences = await authApi.updatePreferences({
        ui: { changelog_seen_version: appVersion },
      });
      if (!isCurrentAuthOwner(ownerId)) return;
      const latest = useAuthStore.getState().user;
      if (!latest || latest.id !== ownerId) return;
      setUser({
        ...latest,
        preferences: {
          ...latest.preferences,
          ui: {
            ...latest.preferences?.ui,
            changelog_seen_version: preferences.ui?.changelog_seen_version ?? appVersion,
          },
        },
      });
    } catch {
      // 写入失败保持未读:下次登录再提醒一次,不打断当前操作。
    }
  }, [setUser, user?.id]);

  const open = autoOpen || manualOpen;
  return (
    <AfterFirstOpen open={open}>
      <WhatsNewDialogContent
        open={open}
        notes={notes}
        onClose={close}
        onAcknowledge={() => {
          close();
          void acknowledge();
        }}
      />
    </AfterFirstOpen>
  );
}
