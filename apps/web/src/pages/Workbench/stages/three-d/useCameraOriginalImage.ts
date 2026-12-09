import { useEffect, useState } from "react";
import { originalOwnerKey } from "@/api/originals";
import {
  acquireReadyCameraImageAddress,
  getReadyCameraImageAddressSync,
} from "./pointCloudAssetCache";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";

interface CameraOriginalImageState {
  key: string;
  url?: string;
  width?: number;
  height?: number;
  preDecoded?: boolean;
  failed?: boolean;
}

export function useCameraOriginalImage(
  source: string | null | undefined,
  options: { lane?: "active" | "prefetch" } = {},
): CameraOriginalImageState {
  const lane = options.lane ?? "active";
  const ownerKey = useOriginalAssetOwner();
  const key = JSON.stringify([ownerKey, source]);
  const syncReady = source ? getReadyCameraImageAddressSync(source) : null;
  const [result, setResult] = useState<CameraOriginalImageState>();
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    void acquireReadyCameraImageAddress(source, controller.signal, lane).then(
      (address) => {
        if (controller.signal.aborted || ownerKey !== originalOwnerKey()) {
          address.release();
          return;
        }
        release = address.release;
        setResult({
          key,
          url: address.url,
          width: address.width,
          height: address.height,
          preDecoded: address.width > 0 && address.height > 0,
        });
      },
      () => {
        if (!controller.signal.aborted && ownerKey === originalOwnerKey())
          setResult({ key, failed: true });
      },
    );
    return () => {
      controller.abort();
      release?.();
    };
  }, [key, lane, ownerKey, source]);
  if (result?.key === key) return result;
  if (syncReady) {
    return {
      key,
      url: syncReady.url,
      width: syncReady.width,
      height: syncReady.height,
      preDecoded: syncReady.width > 0 && syncReady.height > 0,
    };
  }
  return { key };
}
