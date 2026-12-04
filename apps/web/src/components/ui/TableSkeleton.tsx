import { Skeleton } from "@/components/shadcn/ui/skeleton";

export function TableSkeleton({ columns, rows = 6 }: { columns: number; rows?: number }) {
  return Array.from({ length: rows }, (_, row) => (
    <tr key={row} aria-hidden="true" className="h-16">
      {Array.from({ length: columns }, (_, column) => (
        <td key={column}>
          <Skeleton className="h-3 w-2/3 animate-none" />
        </td>
      ))}
    </tr>
  ));
}
