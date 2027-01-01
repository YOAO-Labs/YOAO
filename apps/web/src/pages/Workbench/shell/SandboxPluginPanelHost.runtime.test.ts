import { Blob } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { URL } from "node:url";
import { runInNewContext } from "node:vm";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const html = readFileSync(
  resolve(import.meta.dirname, "../../../../public/plugin-sandbox.html"),
  "utf8",
);
const source = html.match(/<script>([\s\S]*?)<\/script>/)![1];

interface WorkerRequest {
  type: string;
  requestId?: number;
  payload?: Record<string, unknown>;
}

async function startSandbox(requestIds: boolean) {
  vi.useFakeTimers();
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const win = frame.contentWindow!;
  const doc = frame.contentDocument!;
  const root = doc.createElement("div");
  root.id = "root";
  doc.body.appendChild(root);
  const requests: WorkerRequest[] = [];
  const terminate = vi.fn();
  const workers: TestWorker[] = [];
  class TestWorker {
    onmessage!: (event: MessageEvent) => void;
    constructor() {
      workers.push(this);
    }
    postMessage(message: WorkerRequest) {
      requests.push(message);
    }
    terminate = terminate;
  }
  runInNewContext(source, {
    window: win,
    document: doc,
    Worker: TestWorker,
    Blob,
    URL,
    TextEncoder,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
  });
  const scope = { sessionId: "single-context", epoch: 1, handshakeNonce: "nonce" };
  const channel = new MessageChannel();
  const responses: WorkerRequest[] = [];
  channel.port1.onmessage = (event) => responses.push(event.data);
  win.dispatchEvent(
    new MessageEvent("message", {
      source: win.parent,
      ports: [channel.port2],
      data: { type: "host:connect", ...scope },
    }),
  );
  const scriptSource = "self.onmessage = () => {};";
  const scriptSha256 = createHash("sha256").update(scriptSource).digest("hex");
  channel.port1.postMessage({
    type: "host:init",
    ...scope,
    payload: { scriptSource, scriptSha256 },
  });
  await vi.waitFor(() => expect(requests[0]?.type).toBe("host:init"), { interval: 1 });
  const [worker] = workers;
  const reply = (data: WorkerRequest) => worker.onmessage(new MessageEvent("message", { data }));
  reply({ type: "worker:ready", payload: { request_ids: requestIds } });
  channel.port1.postMessage({
    type: "host:context",
    ...scope,
    payload: { summary: { items: [] } },
  });
  await vi.waitFor(() => expect(requests[1]?.type).toBe("host:context"), { interval: 1 });
  const render = (value: string, requestId?: number) =>
    reply({
      type: "worker:render",
      requestId,
      payload: {
        protocol: "yoao-sandbox-ui/v1",
        root: {
          type: "stack",
          children: [
            { type: "input", label: "筛选", input_type: "search", event_id: "query", value },
            { type: "button", label: "清空", event_id: "clear" },
          ],
        },
      },
    });
  return { requests, responses, render, reply, root, doc, terminate };
}

afterEach(() => {
  for (const frame of document.querySelectorAll("iframe")) {
    frame.contentWindow?.dispatchEvent(new Event("pagehide"));
    frame.remove();
  }
  vi.useRealTimers();
});

describe("sandbox bootstrap", () => {
  it.each(["context", "event"])(
    "terminates a legacy worker stuck processing a %s after ready",
    async (where) => {
      const { root, requests, responses, render, terminate } = await startSandbox(false);
      if (where === "event") {
        render("");
        fireEvent.click(root.querySelector("button")!);
        expect(requests[2]?.payload).toMatchObject({ event_id: "clear" });
      }
      vi.advanceTimersByTime(3000);
      expect(terminate).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        () =>
          expect(responses).toContainEqual(
            expect.objectContaining({
              type: "sandbox:error",
              payload: { message: "worker_response_timeout" },
            }),
          ),
        { interval: 1 },
      );
      render("late");
      expect(root.childElementCount).toBe(0);
    },
  );

  it("keeps the focused input, caret and composition across queued worker renders", async () => {
    const { root, doc, requests, render, terminate } = await startSandbox(true);
    render("", 1);
    const input = root.querySelector("input")!;
    input.focus();
    fireEvent.input(input, { target: { value: "a" } });
    fireEvent.input(input, { target: { value: "ab" } });
    input.setSelectionRange(1, 1);
    render("a", 2);
    expect(input.value).toBe("ab");
    render("ab", 3);
    expect(doc.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    fireEvent.input(input, { target: { value: "abc" } });
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: "abcshi" }, isComposing: true });
    render("abc", 4);
    expect(input.value).toBe("abcshi");
    expect(requests).toHaveLength(5);
    fireEvent.compositionEnd(input, { target: { value: "abc市" } });
    fireEvent.input(input, { target: { value: "abc市" } });
    expect(requests).toHaveLength(6);
    expect(requests[5].payload).toEqual({ event_id: "query", value: "abc市" });
    render("abc市", 5);
    expect(doc.activeElement).toBe(input);
    expect(input.value).toBe("abc市");
    expect(terminate).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on the selected field as the worker changes adjacent controls", async () => {
    const { root, doc, reply, requests } = await startSandbox(true);
    const draw = (requestId: number, value: string) =>
      reply({
        type: "worker:render",
        requestId,
        payload: {
          protocol: "yoao-sandbox-ui/v1",
          root: {
            type: "stack",
            children: [
              ...(value === "all" ? [{ type: "text", text: "全部结果" }] : []),
              {
                type: "select",
                event_id: "scope",
                label: "范围",
                value,
                options: [
                  { value: "current", label: "当前项" },
                  { value: "all", label: "全部" },
                ],
              },
            ],
          },
        },
      });
    draw(1, "current");
    const select = root.querySelector("select")!;
    select.focus();
    fireEvent.change(select, { target: { value: "all" } });
    expect(requests[2]?.payload).toMatchObject({ event_id: "scope", value: "all" });
    draw(2, "all");
    expect(doc.activeElement).toBe(root.querySelector("select"));
    expect(root.querySelector("select")?.value).toBe("all");
  });

  it("does not let a replayed request satisfy the deadline for a later UI event", async () => {
    const { root, render, terminate } = await startSandbox(true);
    render("", 1);
    fireEvent.click(root.querySelector("button")!);
    render("forged", 1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(root.childElementCount).toBe(0);
  });

  it("ends an unresponsive SDK worker even after it returned a tree", async () => {
    const { render, requests, terminate } = await startSandbox(true);
    render("", 1);
    vi.advanceTimersByTime(5000);
    expect(requests[2]).toMatchObject({ type: "host:ping" });
    vi.advanceTimersByTime(3000);
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});
