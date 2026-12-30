import { isId, safe } from "./desk.ts";

export function routeName(raw: string | null) {
  if (!raw) return "—";
  const path = raw.split(/[?#]/, 1)[0];
  if (!/^\/(?!\/)/.test(path)) return "[链接已隐藏]";
  const parts = path.split("/");
  return parts
    .map((part, i) => {
      if (!part) return "";
      if (
        /^(?:invitations|avatars|inputs|tokens|links|media-cache|original-playback|verify-email|reset-password)$/.test(
          parts[i - 1],
        )
      )
        return "…";
      if (isId(part) || /^[a-z][a-z0-9-]{0,38}$/.test(part) || /^\d{1,6}$/.test(part)) return part;
      return "…";
    })
    .join("/");
}

export function prose(value: string) {
  return safe(
    value
      .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, "[代码块已隐藏]")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/-----BEGIN [^-]+-----[\s\S]*/g, "[已隐藏]")
      .replace(
        /^(?:    |\t|\s*(?:at |Traceback |File "|curl |docker |\{\s*"|\[\s*\{)).+$/gm,
        "[诊断已隐藏]",
      ),
  );
}
