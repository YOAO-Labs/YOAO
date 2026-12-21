import type { ConsoleMessage, Page, Request, Response } from "@playwright/test";
import {
  imageWorkbenchAborts,
  isExpectedRequestAbort,
  type AbortAllowRule,
  type RequestErrorSignal,
} from "./request-errors";

type Write = { method: string; path: string; body: unknown };
const pathOf = (url: string) => new URL(url).pathname;

export function observeImageWorkbench(
  page: Page,
  fixture: { taskId: string; writes: Write[] },
  extraAborts: readonly AbortAllowRule[] = [],
) {
  const errors: RequestErrorSignal[] = [];
  const task = `/api/v1/tasks/${fixture.taskId}`;
  const backgroundReads = new Set([
    `${task}/predictions`,
    `${task}/participant-presence`,
    `${task}/scene-timeline`,
    "/api/v1/async-jobs",
  ]);
  const finishedReads = new Set<string>();
  const failedRequests = new Map<RequestErrorSignal, Request>();
  const onError = (error: Error) => {
    errors.push({ kind: "page", message: error.message });
  };
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error")
      errors.push({
        kind: "console",
        message: message.text(),
        path: message.location().url ? pathOf(message.location().url) : undefined,
      });
  };
  const onResponse = (response: Response) => {
    const path = pathOf(response.url());
    if (response.status() >= 400 && path.startsWith("/api/v1/"))
      errors.push({
        kind: "http",
        path,
        message: String(response.status()),
        method: response.request().method(),
      });
  };
  const onFinished = (request: Request) => {
    if (
      request.method() === "GET" &&
      backgroundReads.has(pathOf(request.url())) &&
      request.existingResponse()?.ok()
    )
      finishedReads.add(request.url());
  };
  const onFailed = (request: Request) => {
    const path = pathOf(request.url());
    if (!path.startsWith("/api/v1/")) return;
    const signal: RequestErrorSignal = {
      kind: "request",
      path,
      method: request.method(),
      message: request.failure()?.errorText ?? "unknown",
      status: request.existingResponse()?.status(),
    };
    errors.push(signal);
    failedRequests.set(signal, request);
  };
  const onRequest = (request: Request) => {
    const path = pathOf(request.url());
    if (
      request.method() !== "GET" &&
      /^\/api\/v1\/tasks\/[^/]+\/(annotations|ai-mask-candidates\/accept)(\/|$)/.test(path)
    )
      fixture.writes.push({ method: request.method(), path, body: request.postDataJSON() });
  };
  page.on("pageerror", onError);
  page.on("console", onConsole);
  page.on("response", onResponse);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  page.on("request", onRequest);
  return {
    errors,
    failedRequests,
    expectedAbort(error: RequestErrorSignal) {
      if (isExpectedRequestAbort(error, imageWorkbenchAborts, extraAborts)) return true;
      if (error.kind !== "request" || error.message !== "net::ERR_ABORTED") return false;
      if (error.method === "DELETE" && error.path === `${task}/lock`) return error.status === 204;
      const request = failedRequests.get(error);
      return (
        request !== undefined && request.method() === "GET" && finishedReads.has(request.url())
      );
    },
    dispose() {
      page.off("pageerror", onError);
      page.off("console", onConsole);
      page.off("response", onResponse);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
      page.off("request", onRequest);
    },
  };
}
