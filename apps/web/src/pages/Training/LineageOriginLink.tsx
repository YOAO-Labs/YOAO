import { Link } from "react-router-dom";
import { validatedLineageOrigin } from "@/api/modelLineage";

export function LineageOriginLink({
  projectId,
  returnTo,
}: {
  projectId: string;
  returnTo: string | null;
}) {
  const origin = validatedLineageOrigin(projectId, returnTo);
  if (!origin) return null;
  return (
    <Link
      to={origin}
      className="text-xs text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
    >
      查看溯源起点
    </Link>
  );
}
