const DATASET_PATH =
  /^\/datasets(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/(?:data|sources|quality|projects|analytics|versions))?)?$/i;

export function safeDatasetReturn(value: string | null | undefined): string | null {
  if (!value || value.length > 8000 || !value.startsWith("/") || value.includes("\\")) return null;
  try {
    const url = new URL(value, "https://dataset.invalid");
    if (url.origin !== "https://dataset.invalid" || !DATASET_PATH.test(url.pathname)) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function storageLocationLink(locationId: string, returnTo: string): string {
  const params = new URLSearchParams({ tab: "locations", location: locationId });
  const safeReturn = safeDatasetReturn(returnTo);
  if (safeReturn) params.set("returnTo", safeReturn);
  return `/storage?${params}`;
}
