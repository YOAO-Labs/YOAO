import { useEffect, useRef, useState } from "react";
import { originalOwnerKey } from "@/api/originals";
import {
  acquireCameraDisplayBitmap,
  acquireReadyCameraImageAddress,
  getCameraDisplayBitmapSync,
  getReadyCameraImageAddressSync,
} from "./pointCloudAssetCache";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";

interface CameraOriginalImageState {
  key: string;
  retained?: boolean;
  url?: string;
  width?: number;
  height?: number;
  preDecoded?: boolean;
  failed?: boolean;
}

export interface CameraDisplayBitmapState {
  key: string;
  source: string | null;
  bitmap?: ImageBitmap;
  naturalWidth?: number;
  naturalHeight?: number;
  failed?: boolean;
}

export function useCameraDisplayBitmap(
  source: string | null | undefined,
  options: {
    lane?: "active" | "prefetch";
    maxWidth?: number;
    naturalWidth?: number | null;
    naturalHeight?: number | null;
  } = {},
): CameraDisplayBitmapState {
  const lane = options.lane ?? "active";
  const maxWidth = options.maxWidth;
  const naturalWidth = options.naturalWidth ?? null;
  const naturalHeight = options.naturalHeight ?? null;
  const ownerKey = useOriginalAssetOwner();
  const key = JSON.stringify([ownerKey, source ?? null, maxWidth ?? null]);
  const syncReady = source ? getCameraDisplayBitmapSync(source, { maxWidth }) : null;
  const [result, setResult] = useState<CameraDisplayBitmapState>();
  const retainedLeaseRef = useRef<{ ownerKey: string; release: () => void } | null>(null);
  const renderedRef = useRef<{ key: string; bitmap?: ImageBitmap } | null>(null);

  const currentOutput: CameraDisplayBitmapState =
    result?.key === key
      ? result
      : syncReady && source
        ? {
            key,
            source,
            bitmap: syncReady.bitmap,
            naturalWidth: syncReady.naturalWidth,
            naturalHeight: syncReady.naturalHeight,
          }
        : { key, source: source ?? null };
  renderedRef.current = { key: currentOutput.key, bitmap: currentOutput.bitmap };

  useEffect(() => {
    if (retainedLeaseRef.current && retainedLeaseRef.current.ownerKey !== ownerKey) {
      retainedLeaseRef.current.release();
      retainedLeaseRef.current = null;
    }
  }, [ownerKey]);

  useEffect(
    () => () => {
      retainedLeaseRef.current?.release();
      retainedLeaseRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!source) {
      retainedLeaseRef.current?.release();
      retainedLeaseRef.current = null;
      return;
    }
    const controller = new AbortController();
    void acquireCameraDisplayBitmap(source, {
      signal: controller.signal,
      lane,
      maxWidth,
      naturalWidth,
      naturalHeight,
    }).then(
      (acquired) => {
        if (controller.signal.aborted || ownerKey !== originalOwnerKey()) {
          acquired.release();
          return;
        }
        const prev = retainedLeaseRef.current;
        retainedLeaseRef.current = { ownerKey, release: acquired.release };
        prev?.release();
        if (renderedRef.current?.key === key && renderedRef.current.bitmap === acquired.bitmap) {
          return;
        }
        setResult({
          key,
          source,
          bitmap: acquired.bitmap,
          naturalWidth: acquired.naturalWidth,
          naturalHeight: acquired.naturalHeight,
        });
      },
      () => {
        if (!controller.signal.aborted && ownerKey === originalOwnerKey()) {
          setResult({ key, source, failed: true });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [key, lane, maxWidth, naturalHeight, naturalWidth, ownerKey, source]);

  return currentOutput;
}

export function useCameraOriginalImage(
  source: string | null | undefined,
  options: { lane?: "active" | "prefetch"; retainPrevious?: boolean } = {},
): CameraOriginalImageState {
  const lane = options.lane ?? "active";
  const retainPrevious = options.retainPrevious ?? false;
  const ownerKey = useOriginalAssetOwner();
  const key = JSON.stringify([ownerKey, source]);
  const syncReady = source ? getReadyCameraImageAddressSync(source) : null;
  const [result, setResult] = useState<CameraOriginalImageState>();
  const retainedLeaseRef = useRef<{ ownerKey: string; release: () => void } | null>(null);
  const lastReadyRef = useRef<{ ownerKey: string; state: CameraOriginalImageState } | null>(null);

  useEffect(() => {
    if (retainedLeaseRef.current && retainedLeaseRef.current.ownerKey !== ownerKey) {
      retainedLeaseRef.current.release();
      retainedLeaseRef.current = null;
    }
    if (lastReadyRef.current && lastReadyRef.current.ownerKey !== ownerKey) {
      lastReadyRef.current = null;
    }
  }, [ownerKey]);

  useEffect(
    () => () => {
      retainedLeaseRef.current?.release();
      retainedLeaseRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!source) {
      retainedLeaseRef.current?.release();
      retainedLeaseRef.current = null;
      lastReadyRef.current = null;
      return;
    }
    const controller = new AbortController();
    void acquireReadyCameraImageAddress(source, controller.signal, lane).then(
      (address) => {
        if (controller.signal.aborted || ownerKey !== originalOwnerKey()) {
          address.release();
          return;
        }
        const prev = retainedLeaseRef.current;
        retainedLeaseRef.current = { ownerKey, release: address.release };
        prev?.release();
        const nextState: CameraOriginalImageState = {
          key,
          url: address.url,
          width: address.width,
          height: address.height,
          preDecoded: address.width > 0 && address.height > 0,
        };
        lastReadyRef.current = { ownerKey, state: nextState };
        setResult(nextState);
      },
      () => {
        if (!controller.signal.aborted && ownerKey === originalOwnerKey()) {
          setResult({ key, failed: true });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [key, lane, ownerKey, source]);

  if (result?.key === key) return result;
  if (syncReady) {
    const syncState: CameraOriginalImageState = {
      key,
      url: syncReady.url,
      width: syncReady.width,
      height: syncReady.height,
      preDecoded: syncReady.width > 0 && syncReady.height > 0,
    };
    lastReadyRef.current = { ownerKey, state: syncState };
    return syncState;
  }
  if (
    retainPrevious &&
    lastReadyRef.current?.ownerKey === ownerKey &&
    lastReadyRef.current.state.url
  ) {
    return { ...lastReadyRef.current.state, retained: true };
  }
  return { key };
}
