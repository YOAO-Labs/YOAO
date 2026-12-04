import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { AdminProjectsDashboard } from "@/pages/Dashboard/AdminProjectsDashboard";
import { DashboardPage } from "@/pages/Dashboard/DashboardPage";
import shell from "@/App.module.css";
import "@/styles/shadcn.css";

const client = new QueryClient();
const projectPageKey = ["projects", "page", { page: 1, page_size: 20 }, null, null];
const Dashboard =
  new URLSearchParams(location.search).get("role") === "project_admin"
    ? DashboardPage
    : AdminProjectsDashboard;

document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
  ? "dark"
  : "light";

function seedProjects(total: number) {
  client.setQueryData(projectPageKey, {
    items: Array.from({ length: total }, (_, index) => ({
      id: `sample-${index}`,
      display_id: `QA-${index + 1}`,
      name: `样例项目 ${index + 1}`,
      data_type: "image",
      owner_name: "示例负责人",
      status: "in_progress",
      completed_tasks: 4,
      total_tasks: 8,
      review_tasks: 2,
    })),
    total,
    page: 1,
    page_size: 20,
    pages: 1,
  });
}

function Fixture() {
  const [long, setLong] = useState(false);
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/dashboard"]}>
        <div className={shell.appShell}>
          <header className="col-span-2 flex items-center px-4">
            <button
              aria-pressed={long}
              onClick={() => {
                seedProjects(long ? 1 : 20);
                setLong(!long);
              }}
            >
              切换内容长度
            </button>
          </header>
          <aside className="w-56 max-[900px]:w-0" />
          <ScrollArea as="main" className={shell.main}>
            <Dashboard />
          </ScrollArea>
        </div>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

seedProjects(1);
createRoot(document.getElementById("root")!).render(<Fixture />);
