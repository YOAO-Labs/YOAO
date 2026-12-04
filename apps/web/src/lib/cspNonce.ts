export function getCspNonce() {
  if (typeof document !== "undefined") {
    return document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content;
  }
}
