import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import {
  videoTrackerApi,
  type VideoTrackerJob,
  type VideoTrackerDecisionPayload,
  type VideoTrackerJobPreview,
  type VideoTrackerJobStatus,
} from "@/api/videoTracker";
import { ApiError } from "@/api/client";
import { useToastStore } from "@/components/ui";
import { buildWsUrl } from "@/lib/wsHost";
import { useAuthStore } from "@/stores/authStore";
import {
  projectTrackerReview,
  reviewInstanceIds,
  type TrackerReviewProjection,
  type TrackerReviewScope,
} from "./videoTrackerReviewScope";

const REMOVE_AFTER_DONE_MS = 1500;
const POLL_AFTER_DISCONNECT_MS = 2000;
const SOCKET_CONNECT_TIMEOUT_MS = 5000;
const MAX_POLL_FAILURES = 6;
const MAX_POLL_DELAY_MS = 30000;

export interface VideoTrackerJobState {
  jobId: string;
  taskId: string;
  annotationId: string | null;
  jobKind: "tracking" | "correction";
  correctionFrame?: number | null;
  status: VideoTrackerJobStatus;
  revision?: number;
  fromFrame: number;
  toFrame: number;
  windowProgress?: { current: number; total: number };
  errorMessage?: string | null;
  modelKey: string;
  receivedAt: number;
}

export type TrackerReviewDecision = (
  | {
      instance_ids: string[];
      from_frame: number;
      to_frame: number;
      qc_issue_id?: never;
      candidate_digest?: never;
    }
  | {
      qc_issue_id: string;
      candidate_digest: string;
      instance_ids?: never;
      from_frame?: never;
      to_frame?: never;
    }
) & {
  decision: "accept" | "reject";
  override_manual?: boolean;
};

export interface TrackerReviewDecisionOutcome {
  ok: boolean;
  reason?: string;
}

export interface TrackerStoreState {
  jobs: Record<string, VideoTrackerJobState>;
  candidates: Record<string, VideoTrackerJobPreview>;
  submitting: Record<string, boolean>;
  activeReviewJobId: string | null;
  reviewScopes: Record<string, TrackerReviewScope>;
  activeReview: TrackerReviewProjection | null;
}

export interface TrackerWsPayload {
  type?: string;
  status?: VideoTrackerJobStatus;
  error_message?: string;
  current?: number;
  total?: number;
}

export interface TrackerJobEntry {
  job: VideoTrackerJobState;
  candidate: VideoTrackerJobPreview | null;
  submitting: boolean;
  reviewScope: TrackerReviewScope | null;
  generation: number;
  readRequest: number | null;
  socket: WebSocket | null;
  removeTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollFailures: number;
  pendingWsEvents: TrackerWsPayload[];
}

type Listener = (state: TrackerStoreState) => void;
interface JobOwner {
  taskId: string;
  taskEpoch: number;
  jobId: string;
  generation: number;
}

function isTerminalWsEventType(type: string | undefined): boolean {
  return type === "job_completed" || type === "job_cancelled" || type === "job_failed";
}

function parseWsPayload(evt: MessageEvent): TrackerWsPayload | null {
  try {
    const data = JSON.parse(evt.data);
    if (!data || data.type === "ping") return null;
    return data as TrackerWsPayload;
  } catch {
    return null;
  }
}

function createJobEntry(job: VideoTrackerJobState, generation = 0): TrackerJobEntry {
  return {
    job,
    candidate: null,
    submitting: false,
    reviewScope: null,
    generation,
    readRequest: null,
    socket: null,
    removeTimer: null,
    pollTimer: null,
    pollFailures: 0,
    pendingWsEvents: [],
  };
}

function closeSocketSafely(socket: WebSocket | null): void {
  if (!socket) return;
  try {
    socket.close();
  } catch {
    /* noop */
  }
}

export class TrackerJobStore {
  private entries = new Map<string, TrackerJobEntry>();
  private activeReviewJobId: string | null = null;
  private intentRevision = 0;
  private taskEpoch = 0;
  private requestSequence = 0;
  private listeners = new Set<Listener>();
  private hydrationTasks = new Map<string, Promise<void>>();
  private taskRefCounts = new Map<string, number>();
  private currentTaskId: string | null = null;
  private hydratedTaskId: string | null = null;
  private invalidateAnnotations: (taskId: string) => void = () => {};

  setAnnotationInvalidator(fn: (taskId: string) => void): void {
    this.invalidateAnnotations = fn;
  }

  activeTaskRefCount(): number {
    let total = 0;
    for (const count of this.taskRefCounts.values()) total += count;
    return total;
  }

  retainTask(taskId: string): () => void {
    this.taskRefCounts.set(taskId, (this.taskRefCounts.get(taskId) ?? 0) + 1);
    if (this.currentTaskId !== taskId) {
      this.scopeToTask(taskId);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.taskRefCounts.get(taskId) ?? 0) - 1;
      if (next > 0) {
        this.taskRefCounts.set(taskId, next);
        return;
      }
      this.taskRefCounts.delete(taskId);
      if (this.currentTaskId === taskId) {
        const remainingTaskId = this.taskRefCounts.keys().next().value ?? null;
        this.scopeToTask(remainingTaskId);
      }
    };
  }

  private disposeEntryResources(entry: TrackerJobEntry): void {
    closeSocketSafely(entry.socket);
    entry.socket = null;
    if (entry.removeTimer !== null) {
      clearTimeout(entry.removeTimer);
      entry.removeTimer = null;
    }
    if (entry.pollTimer !== null) {
      clearTimeout(entry.pollTimer);
      entry.pollTimer = null;
    }
    entry.pendingWsEvents.length = 0;
  }

  private snapshot(): TrackerStoreState {
    const jobs: Record<string, VideoTrackerJobState> = {};
    const candidates: Record<string, VideoTrackerJobPreview> = {};
    const submitting: Record<string, boolean> = {};
    const reviewScopes: Record<string, TrackerReviewScope> = {};
    for (const [jobId, entry] of this.entries) {
      jobs[jobId] = entry.job;
      if (entry.candidate) candidates[jobId] = entry.candidate;
      if (entry.submitting) submitting[jobId] = true;
      if (entry.reviewScope) reviewScopes[jobId] = entry.reviewScope;
    }
    return {
      jobs,
      candidates,
      submitting,
      activeReviewJobId: this.activeReviewJobId,
      reviewScopes,
      activeReview: this.activeReview(),
    };
  }

  private activeReview(): TrackerReviewProjection | null {
    const jobId = this.activeReviewJobId;
    const entry = jobId ? this.entries.get(jobId) : undefined;
    return entry?.candidate && entry.reviewScope
      ? projectTrackerReview(entry.candidate, entry.reviewScope, this.taskEpoch)
      : null;
  }

  private reconcileReviewScopes(): void {
    const scopedJobIds: string[] = [];
    for (const jobId of Array.from(this.entries.keys()).sort()) {
      const entry = this.entries.get(jobId);
      if (!entry) continue;
      if (!entry.candidate) {
        entry.reviewScope = null;
        continue;
      }
      const preview = entry.candidate;
      const available = reviewInstanceIds(preview);
      const previous = entry.reviewScope;
      if (previous) {
        const instanceIds = previous.instanceIds.filter((id) => available.includes(id));
        entry.reviewScope =
          instanceIds.length === previous.instanceIds.length
            ? previous
            : { ...previous, instanceIds, intentRevision: ++this.intentRevision };
      } else {
        const frames = preview.results.map((result) => result.frame_index);
        entry.reviewScope = {
          instanceIds: available,
          fromFrame: Math.min(...frames),
          toFrame: Math.max(...frames),
          intentRevision: ++this.intentRevision,
        };
      }
      scopedJobIds.push(jobId);
    }
    if (!this.activeReviewJobId || !this.entries.get(this.activeReviewJobId)?.reviewScope) {
      this.activeReviewJobId = scopedJobIds[0] ?? null;
      if (this.activeReviewJobId) {
        const activeEntry = this.entries.get(this.activeReviewJobId);
        if (activeEntry?.reviewScope) {
          activeEntry.reviewScope = {
            ...activeEntry.reviewScope,
            intentRevision: ++this.intentRevision,
          };
        }
      }
    }
  }

  chooseReviewJob(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry?.reviewScope || this.activeReviewJobId === jobId) return;
    this.activeReviewJobId = jobId;
    entry.reviewScope = { ...entry.reviewScope, intentRevision: ++this.intentRevision };
    this.emit();
  }

  setReviewInstances(instanceIds: string[]): void {
    const review = this.activeReview();
    if (!review) return;
    const entry = this.entries.get(review.jobId);
    if (!entry) return;
    const selected = [...new Set(instanceIds)]
      .filter((id) => review.availableInstanceIds.includes(id))
      .sort();
    if (JSON.stringify(selected) === JSON.stringify(review.scope.instanceIds)) return;
    entry.reviewScope = {
      ...review.scope,
      instanceIds: selected,
      intentRevision: ++this.intentRevision,
    };
    this.emit();
  }

  setReviewWindow(fromFrame: number, toFrame: number): void {
    const review = this.activeReview();
    if (!review || !Number.isFinite(fromFrame) || !Number.isFinite(toFrame)) return;
    const entry = this.entries.get(review.jobId);
    if (!entry) return;
    const clamp = (frame: number) =>
      Math.min(entry.job.toFrame, Math.max(entry.job.fromFrame, Math.trunc(frame)));
    const from = clamp(fromFrame);
    const to = clamp(toFrame);
    if (review.scope.fromFrame === from && review.scope.toFrame === to) return;
    entry.reviewScope = {
      ...review.scope,
      fromFrame: from,
      toFrame: to,
      intentRevision: ++this.intentRevision,
    };
    this.emit();
  }

  isReviewIntentCurrent(intentKey: string): boolean {
    return this.activeReview()?.intentKey === intentKey;
  }

  captureTaskEpoch(taskId: string): number | null {
    return this.currentTaskId === taskId ? this.taskEpoch : null;
  }

  isTaskEpochCurrent(taskId: string, epoch: number | null): boolean {
    return epoch !== null && this.currentTaskId === taskId && this.taskEpoch === epoch;
  }

  private owner(jobId: string): JobOwner | null {
    const entry = this.entries.get(jobId);
    return entry && this.currentTaskId === entry.job.taskId
      ? {
          taskId: entry.job.taskId,
          taskEpoch: this.taskEpoch,
          jobId,
          generation: entry.generation,
        }
      : null;
  }

  private owns(owner: JobOwner): boolean {
    const entry = this.entries.get(owner.jobId);
    return (
      this.isTaskEpochCurrent(owner.taskId, owner.taskEpoch) &&
      entry?.job.taskId === owner.taskId &&
      entry.generation === owner.generation
    );
  }

  private beginRead(jobId: string): { owner: JobOwner; request: number } | null {
    const entry = this.entries.get(jobId);
    const owner = this.owner(jobId);
    if (!entry || !owner || entry.removeTimer !== null) return null;
    const request = ++this.requestSequence;
    entry.readRequest = request;
    return { owner, request };
  }

  private ownsRead(read: { owner: JobOwner; request: number }): boolean {
    return (
      this.owns(read.owner) && this.entries.get(read.owner.jobId)?.readRequest === read.request
    );
  }

  private currentRevision(jobId: string): number {
    const entry = this.entries.get(jobId);
    return Math.max(entry?.job.revision ?? 1, entry?.candidate?.job_revision ?? 1);
  }

  private admitPreview(jobId: string, preview: VideoTrackerJobPreview): boolean {
    const entry = this.entries.get(jobId);
    if (!entry) return false;
    const revision = preview.job_revision ?? 1;
    if (revision < this.currentRevision(jobId)) return false;
    entry.candidate = preview.results.length > 0 ? preview : null;
    return true;
  }

  private beginMutation(jobId: string): JobOwner | null {
    const entry = this.entries.get(jobId);
    if (!entry || !this.owner(jobId) || entry.submitting || entry.removeTimer !== null) return null;
    this.bumpGeneration(jobId);
    this.resetPoll(jobId);
    entry.submitting = true;
    this.emit();
    return this.owner(jobId);
  }

  private finishSubmitting(jobId: string, owner: JobOwner): void {
    if (!this.owns(owner)) return;
    const entry = this.entries.get(jobId);
    if (!entry) return;
    entry.submitting = false;
    const queued = entry.pendingWsEvents.splice(0);
    this.emit();
    if (queued.length === 0 || entry.removeTimer !== null) return;
    for (const payload of queued) {
      const current = this.entries.get(jobId);
      if (!current || current.removeTimer !== null || current.submitting) break;
      const nextStatus = payload.status ?? mapEventToStatus(payload.type, current.job.status);
      if (
        current.job.status === "accepted" ||
        current.job.status === "discarded" ||
        current.job.status === "failed" ||
        (current.job.status === "cancelled" && nextStatus === "cancelled") ||
        (current.job.status === "pending_review" && nextStatus === "pending_review")
      ) {
        continue;
      }
      this.applyWsPayload(jobId, payload);
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.reconcileReviewScopes();
    const s = this.snapshot();
    for (const fn of this.listeners) fn(s);
  }

  addJob(job: VideoTrackerJob, token?: string | null): void {
    if (this.currentTaskId !== job.task_id) this.scopeToTask(job.task_id);
    const existing = this.entries.get(job.id);
    if (existing) {
      existing.generation += 1;
      existing.pollFailures = 0;
      existing.job = toJobState(job);
    } else {
      this.entries.set(job.id, createJobEntry(toJobState(job), 1));
    }
    this.emit();
    useToastStore.getState().push({
      msg: job.job_kind === "correction" ? "Mask 纠错传播已开始" : "AI 追踪已开始",
      sub: `${job.model_key} · F${job.from_frame}-F${job.to_frame}`,
      kind: "",
    });
    if (token) this.connect(job.id, token);
    else this.schedulePoll(job.id);
  }

  restoreReviewable(taskId: string, token?: string | null): Promise<void> {
    if (this.currentTaskId !== taskId) {
      this.scopeToTask(taskId);
    }
    const epoch = this.taskEpoch;
    const hydrationKey = `${epoch}:${taskId}`;
    const pending = this.hydrationTasks.get(hydrationKey);
    if (pending) {
      if (token)
        void pending.then(() => {
          if (!this.isTaskEpochCurrent(taskId, epoch)) return;
          if (this.hydratedTaskId === taskId) this.connectActiveJobs(taskId, token);
          else void this.restoreReviewable(taskId, token);
        });
      return pending;
    }
    if (this.hydratedTaskId === taskId) {
      if (token) this.connectActiveJobs(taskId, token);
      return Promise.resolve();
    }
    const hydration = this.loadReviewable(taskId, epoch, token)
      .then((loaded) => {
        if (loaded && this.isTaskEpochCurrent(taskId, epoch)) this.hydratedTaskId = taskId;
      })
      .finally(() => {
        this.hydrationTasks.delete(hydrationKey);
      });
    this.hydrationTasks.set(hydrationKey, hydration);
    return hydration;
  }

  scopeToTask(taskId: string | null): void {
    if (this.currentTaskId === taskId) return;
    this.currentTaskId = taskId;
    this.taskEpoch += 1;
    this.hydratedTaskId = null;
    let changed = false;
    for (const [jobId, entry] of Array.from(this.entries.entries())) {
      if (entry.job.taskId !== taskId) {
        this.disposeEntryResources(entry);
        this.entries.delete(jobId);
        changed = true;
      }
    }
    if (!changed) return;
    this.emit();
  }

  private async loadReviewable(
    taskId: string,
    epoch: number,
    token?: string | null,
  ): Promise<boolean> {
    const generations = new Map<string, number>();
    const reads = new Map<string, number | null>();
    for (const [jobId, entry] of this.entries) {
      generations.set(jobId, entry.generation);
      reads.set(jobId, entry.readRequest);
    }
    let listingsLoaded = true;
    let reviewable: VideoTrackerJob[] = [];
    try {
      reviewable = (await videoTrackerApi.reviewable(taskId)) ?? [];
    } catch {
      reviewable = [];
      listingsLoaded = false;
    }
    let active: VideoTrackerJob[] = [];
    try {
      active = (await videoTrackerApi.active(taskId)) ?? [];
    } catch {
      active = [];
      listingsLoaded = false;
    }
    const restored = await Promise.all(
      reviewable.map(async (job) => {
        try {
          const preview = await videoTrackerApi.preview(job.id);
          return { job, preview: preview.results?.length ? preview : null };
        } catch {
          return { job, preview: null };
        }
      }),
    );
    if (!this.isTaskEpochCurrent(taskId, epoch)) return false;
    const canRestore = (job: VideoTrackerJob) => {
      const existing = this.entries.get(job.id);
      return (
        job.task_id === taskId &&
        (existing?.removeTimer ?? null) === null &&
        (existing?.generation ?? 0) === (generations.get(job.id) ?? 0) &&
        (existing?.readRequest ?? null) === (reads.get(job.id) ?? null)
      );
    };
    for (const item of restored) {
      if (!item || !canRestore(item.job)) continue;
      const { job, preview } = item;
      const existing = this.entries.get(job.id);
      if (!existing) {
        this.entries.set(job.id, createJobEntry(toJobState(job), 0));
      } else if ((job.revision ?? 1) >= this.currentRevision(job.id)) {
        existing.job = toJobState(job);
      }
      if (preview) this.admitPreview(job.id, preview);
    }
    for (const job of active) {
      if (canRestore(job) && !this.entries.has(job.id)) {
        this.entries.set(job.id, createJobEntry(toJobState(job), 0));
      }
    }
    this.emit();
    for (const item of restored) {
      if (item && !item.preview) this.schedulePoll(item.job.id);
    }
    if (token) {
      for (const job of active) this.connect(job.id, token);
    } else {
      for (const job of active) this.schedulePoll(job.id);
    }
    return listingsLoaded;
  }

  private clearPoll(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry || entry.pollTimer === null) return;
    clearTimeout(entry.pollTimer);
    entry.pollTimer = null;
  }

  private resetPoll(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry) return;
    this.clearPoll(jobId);
    entry.pollFailures = 0;
  }

  private bumpGeneration(jobId: string): number {
    const entry = this.entries.get(jobId);
    if (!entry) return 0;
    entry.generation += 1;
    return entry.generation;
  }

  private schedulePollFailure(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry) return;
    entry.pollFailures += 1;
    const failures = entry.pollFailures;
    if (failures > MAX_POLL_FAILURES) {
      useToastStore.getState().push({
        msg: "AI 追踪状态自动恢复已暂停",
        sub: "作业仍已保留，请手动刷新后重试",
        kind: "warning",
      });
      return;
    }
    const delay = Math.min(
      POLL_AFTER_DISCONNECT_MS * 2 ** Math.max(0, failures - 1),
      MAX_POLL_DELAY_MS,
    );
    this.schedulePoll(jobId, delay);
  }

  private schedulePoll(jobId: string, delay = POLL_AFTER_DISCONNECT_MS): void {
    const entry = this.entries.get(jobId);
    if (!entry || entry.pollTimer !== null) return;
    if (!["queued", "running", "pending_review", "partially_reviewed"].includes(entry.job.status)) {
      return;
    }
    entry.pollTimer = setTimeout(() => {
      const current = this.entries.get(jobId);
      if (current) current.pollTimer = null;
      void this.pollJob(jobId);
    }, delay);
  }

  private async pollJob(jobId: string): Promise<void> {
    const entry = this.entries.get(jobId);
    if (!entry || entry.submitting) return;
    const jobKind = entry.job.jobKind;
    const read = this.beginRead(jobId);
    if (!read) return;
    try {
      const job = await videoTrackerApi.get(jobId);
      const current = this.entries.get(jobId);
      if (!current || !this.ownsRead(read) || (job.revision ?? 1) < this.currentRevision(jobId)) {
        return;
      }
      current.job = toJobState(job);
      this.emit();
      if (job.status === "queued" || job.status === "running") {
        current.pollFailures = 0;
        this.schedulePoll(jobId);
      } else if (job.status === "pending_review" || job.status === "partially_reviewed") {
        await this.enterReview(jobId);
      } else if (job.status === "cancelled" && jobKind !== "correction") {
        await this.enterReview(jobId);
      } else {
        this.scheduleTerminalCleanup(jobId);
      }
    } catch {
      if (this.ownsRead(read)) {
        this.schedulePollFailure(jobId);
      }
    }
  }

  private connect(jobId: string, token: string): void {
    const entry = this.entries.get(jobId);
    const owner = this.owner(jobId);
    if (!entry || !owner || entry.removeTimer !== null || entry.socket !== null) return;
    const url = buildWsUrl(`/ws/video-tracker-jobs/${jobId}`, { token });
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.schedulePoll(jobId);
      return;
    }
    entry.socket = socket;
    const ownsSocket = () => {
      const current = this.entries.get(jobId);
      return (
        this.isTaskEpochCurrent(owner.taskId, owner.taskEpoch) &&
        current?.socket === socket &&
        current.removeTimer === null
      );
    };
    this.schedulePoll(jobId, SOCKET_CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (ownsSocket()) this.resetPoll(jobId);
    };
    socket.onmessage = (evt) => {
      if (!ownsSocket()) return;
      const current = this.entries.get(jobId);
      if (!current) return;
      const payload = parseWsPayload(evt);
      if (!payload) return;
      if (current.submitting) {
        if (isTerminalWsEventType(payload.type)) {
          current.pendingWsEvents.push(payload);
        }
        return;
      }
      this.applyWsPayload(jobId, payload);
    };
    socket.onclose = () => {
      if (!ownsSocket()) return;
      const current = this.entries.get(jobId);
      if (current) current.socket = null;
      this.clearPoll(jobId);
      this.schedulePoll(jobId);
    };
    socket.onerror = () => {
      closeSocketSafely(socket);
    };
  }

  private connectActiveJobs(taskId: string, token: string): void {
    for (const [jobId, entry] of this.entries) {
      if (
        entry.job.taskId === taskId &&
        (entry.job.status === "queued" || entry.job.status === "running")
      ) {
        this.connect(jobId, token);
      }
    }
  }

  private applyWsPayload(jobId: string, payload: TrackerWsPayload): void {
    const entry = this.entries.get(jobId);
    if (!entry) return;
    const cur = entry.job;
    const status: VideoTrackerJobStatus =
      payload.status ?? mapEventToStatus(payload.type, cur.status);
    const next: VideoTrackerJobState = {
      ...cur,
      status,
      errorMessage: payload.error_message ?? cur.errorMessage,
      receivedAt: Date.now(),
    };
    if (typeof payload.current === "number" && typeof payload.total === "number") {
      next.windowProgress = { current: payload.current, total: payload.total };
    }
    entry.job = next;
    this.emit();

    const range = `${cur.modelKey} · F${cur.fromFrame}-F${cur.toFrame}`;
    if (payload.type === "job_completed") {
      this.resetPoll(jobId);
      useToastStore.getState().push({ msg: "AI 追踪完成, 待接受", sub: range, kind: "success" });
      void this.enterReview(jobId);
    } else if (payload.type === "job_cancelled") {
      this.resetPoll(jobId);
      if (cur.jobKind === "correction") {
        entry.candidate = null;
        this.emit();
        useToastStore.getState().push({
          msg: "Mask 纠错传播已取消",
          sub: "人工纠错帧已保留，候选已清除",
          kind: "warning",
        });
        this.scheduleTerminalCleanup(jobId);
      } else {
        useToastStore
          .getState()
          .push({ msg: "AI 追踪已取消 (部分结果待审)", sub: range, kind: "warning" });
        void this.enterReview(jobId);
      }
    } else if (payload.type === "job_failed") {
      this.resetPoll(jobId);
      useToastStore.getState().push({
        msg: "AI 追踪失败",
        sub: payload.error_message ?? cur.errorMessage ?? range,
        kind: "error",
      });
      this.scheduleTerminalCleanup(jobId);
    }
  }

  private async enterReview(jobId: string): Promise<void> {
    const read = this.beginRead(jobId);
    if (!read) return;
    try {
      const preview = await videoTrackerApi.preview(jobId);
      if (!this.ownsRead(read) || !this.admitPreview(jobId, preview)) return;
      if (!preview.results || preview.results.length === 0) {
        this.scheduleTerminalCleanup(jobId);
        return;
      }
      const entry = this.entries.get(jobId);
      if (entry) entry.pollFailures = 0;
      this.emit();
    } catch {
      if (!this.ownsRead(read)) return;
      useToastStore.getState().push({
        msg: "候选预览暂时不可用",
        sub: "作业已保留，可稍后刷新重试",
        kind: "warning",
      });
      this.schedulePollFailure(jobId);
    }
  }

  private pushActionError(action: string, err: unknown): void {
    const status = err instanceof ApiError ? err.status : undefined;
    const detail =
      status === 409
        ? "候选状态已变化 (可能已被处理, 或源标注被删)"
        : err instanceof Error && err.message
          ? err.message
          : "请重试";
    useToastStore.getState().push({
      msg: `${action} AI 追踪候选失败: ${detail}`,
      sub: status ? `HTTP ${status}` : undefined,
      kind: "error",
    });
  }

  async refreshReview(jobId: string): Promise<void> {
    const read = this.beginRead(jobId);
    if (!read) return;
    try {
      const [job, preview] = await Promise.all([
        videoTrackerApi.get(jobId),
        videoTrackerApi.preview(jobId),
      ]);
      const entry = this.entries.get(jobId);
      if (!entry || !this.ownsRead(read)) return;
      const jobIsCurrent = (job.revision ?? 1) >= this.currentRevision(jobId);
      if (jobIsCurrent) {
        entry.job = toJobState(job);
      }
      this.admitPreview(jobId, preview);
      if (jobIsCurrent && ["accepted", "discarded", "failed"].includes(job.status)) {
        this.finishReview(jobId, job.status);
        return;
      }
      this.emit();
    } catch {
      if (!this.ownsRead(read)) return;
      useToastStore.getState().push({
        msg: "刷新 AI 追踪候选失败",
        sub: "当前选择已保留，请稍后重试",
        kind: "error",
      });
    }
  }

  async decide(
    jobId: string,
    selection: TrackerReviewDecision,
  ): Promise<TrackerReviewDecisionOutcome> {
    const entry = this.entries.get(jobId);
    const current = entry?.job;
    const preview = entry?.candidate;
    if (!current || !preview) return { ok: false, reason: "candidate_missing" };
    if (
      selection.instance_ids &&
      (!Number.isInteger(selection.from_frame) ||
        !Number.isInteger(selection.to_frame) ||
        !preview.results.some(
          (result) =>
            selection.instance_ids!.includes(result.instance_id ?? "1") &&
            result.frame_index >= selection.from_frame! &&
            result.frame_index <= selection.to_frame!,
        ))
    ) {
      return { ok: false, reason: "empty_selection" };
    }
    const owner = this.beginMutation(jobId);
    if (!owner) return { ok: false, reason: "request_in_progress" };
    const payload: VideoTrackerDecisionPayload = {
      ...selection,
      expected_source_versions: { ...preview.expected_source_versions },
      job_revision: preview.job_revision ?? current.revision ?? 1,
    };
    try {
      let updated: VideoTrackerJob;
      try {
        updated = await videoTrackerApi.decide(jobId, payload);
      } catch (err) {
        if (!this.owns(owner)) return { ok: false, reason: "stale_request" };
        const detail =
          err instanceof ApiError && err.detailRaw && typeof err.detailRaw === "object"
            ? (err.detailRaw as { reason?: string })
            : undefined;
        const reason = detail?.reason;
        if (reason === "manual_keyframe_protected") return { ok: false, reason };
        if (
          reason === "job_revision_conflict" ||
          reason === "source_version_conflict" ||
          reason === "candidate_decision_conflict"
        ) {
          await this.refreshReview(jobId);
          if (!this.owns(owner)) return { ok: false, reason: "stale_request" };
          useToastStore.getState().push({
            msg: "追踪候选已发生变化",
            sub: "已刷新最新版本，请重新确认选区",
            kind: "warning",
          });
          return { ok: false, reason };
        }
        this.pushActionError(selection.decision === "accept" ? "接受" : "拒绝", err);
        return { ok: false, reason };
      }
      if (!this.owns(owner)) return { ok: false, reason: "stale_request" };
      if (selection.decision === "accept") this.invalidateAnnotations(current.taskId);
      if ((updated.revision ?? 1) < this.currentRevision(jobId)) return { ok: true };
      if (updated.status === "partially_reviewed") {
        const liveEntry = this.entries.get(jobId);
        if (liveEntry) liveEntry.job = toJobState(updated);
        await this.refreshReview(jobId);
        if (!this.owns(owner)) return { ok: false, reason: "stale_request" };
        useToastStore.getState().push({
          msg: selection.decision === "accept" ? "已接受所选追踪候选" : "已拒绝所选追踪候选",
          sub: "仍有候选待审阅",
          kind: "success",
        });
      } else {
        useToastStore.getState().push({
          msg: updated.status === "accepted" ? "追踪候选审阅完成" : "已丢弃全部追踪候选",
          kind: "success",
        });
        this.finishReview(jobId, updated.status);
      }
      return { ok: true };
    } finally {
      this.finishSubmitting(jobId, owner);
    }
  }

  async accept(jobId: string): Promise<void> {
    const owner = this.beginMutation(jobId);
    if (!owner) return;
    try {
      const updated = await videoTrackerApi.accept(jobId);
      if (!this.owns(owner)) return;
      this.invalidateAnnotations(owner.taskId);
      if ((updated.revision ?? 1) < this.currentRevision(jobId)) return;
      useToastStore.getState().push({ msg: "已接受 AI 追踪结果", kind: "success" });
      this.finishReview(jobId, updated.status);
    } catch (err) {
      if (this.owns(owner)) this.pushActionError("接受", err);
    } finally {
      this.finishSubmitting(jobId, owner);
    }
  }

  async discard(jobId: string): Promise<void> {
    const owner = this.beginMutation(jobId);
    if (!owner) return;
    try {
      const updated = await videoTrackerApi.discard(jobId);
      if (!this.owns(owner)) return;
      if ((updated.revision ?? 1) < this.currentRevision(jobId)) return;
      useToastStore.getState().push({ msg: "已丢弃 AI 追踪候选", kind: "" });
      this.finishReview(jobId, updated.status);
    } catch (err) {
      if (this.owns(owner)) this.pushActionError("丢弃", err);
    } finally {
      this.finishSubmitting(jobId, owner);
    }
  }

  private finishReview(jobId: string, status: VideoTrackerJobStatus): void {
    const entry = this.entries.get(jobId);
    if (entry) {
      entry.candidate = null;
      entry.job = { ...entry.job, status, receivedAt: Date.now() };
    }
    this.emit();
    this.scheduleTerminalCleanup(jobId);
  }

  private scheduleTerminalCleanup(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry) return;
    this.bumpGeneration(jobId);
    this.resetPoll(jobId);
    entry.candidate = null;
    entry.submitting = false;
    entry.pendingWsEvents.length = 0;
    if (entry.removeTimer !== null) clearTimeout(entry.removeTimer);
    entry.removeTimer = setTimeout(() => {
      const current = this.entries.get(jobId);
      if (current) {
        this.disposeEntryResources(current);
        this.entries.delete(jobId);
      }
      this.emit();
    }, REMOVE_AFTER_DONE_MS);
    this.emit();
  }

  async cancel(jobId: string): Promise<void> {
    const entry = this.entries.get(jobId);
    const cur = entry?.job;
    const owner = this.beginMutation(jobId);
    if (!cur || !owner) return;
    try {
      const updated = await videoTrackerApi.cancel(jobId);
      if (!this.owns(owner) || (updated.revision ?? 1) < this.currentRevision(jobId)) return;
      const liveEntry = this.entries.get(jobId);
      if (!liveEntry) return;
      liveEntry.job = {
        ...cur,
        status: updated.status,
        errorMessage: updated.error_message ?? cur.errorMessage,
        receivedAt: Date.now(),
      };
      this.emit();
      if (updated.status === "cancelled" && cur.jobKind !== "correction") {
        void this.enterReview(jobId);
      } else if (updated.status === "cancelled") {
        liveEntry.candidate = null;
        if (liveEntry.socket) {
          liveEntry.socket.onclose = null;
          closeSocketSafely(liveEntry.socket);
          liveEntry.socket = null;
        }
        this.emit();
        useToastStore.getState().push({
          msg: "Mask 纠错传播已取消",
          sub: "人工纠错帧已保留，候选已清除",
          kind: "warning",
        });
        this.scheduleTerminalCleanup(jobId);
      } else if (updated.status === "failed") {
        this.scheduleTerminalCleanup(jobId);
      }
    } catch (error) {
      if (!this.owns(owner)) return;
      useToastStore.getState().push({
        msg: cur.jobKind === "correction" ? "取消 Mask 纠错传播失败" : "取消 AI 追踪失败",
        sub: error instanceof Error ? error.message : "请重试",
        kind: "error",
      });
      this.schedulePoll(jobId);
    } finally {
      this.finishSubmitting(jobId, owner);
    }
  }
}

function toJobState(job: VideoTrackerJob): VideoTrackerJobState {
  return {
    jobId: job.id,
    taskId: job.task_id,
    annotationId: job.annotation_id,
    jobKind: job.job_kind ?? "tracking",
    correctionFrame: job.correction_frame,
    status: job.status,
    revision: job.revision,
    fromFrame: job.from_frame,
    toFrame: job.to_frame,
    modelKey: job.model_key,
    errorMessage: job.error_message,
    receivedAt: Date.now(),
  };
}

function mapEventToStatus(
  type: string | undefined,
  prev: VideoTrackerJobStatus,
): VideoTrackerJobStatus {
  switch (type) {
    case "job_started":
    case "job_progress":
    case "frame_result":
      return "running";
    case "job_completed":
      return "pending_review";
    case "job_failed":
      return "failed";
    case "job_cancelled":
      return "cancelled";
    default:
      return prev;
  }
}

const trackerStore = new TrackerJobStore();

export function useVideoTrackerJobs(taskId?: string, enabled = true) {
  const token = useAuthStore((s) => s.token);
  const qc = useQueryClient();
  const [state, setState] = useState<TrackerStoreState>({
    jobs: {},
    candidates: {},
    submitting: {},
    activeReviewJobId: null,
    reviewScopes: {},
    activeReview: null,
  });

  useEffect(() => {
    trackerStore.setAnnotationInvalidator((targetTaskId: string) => {
      qc.invalidateQueries({ queryKey: ["annotations", targetTaskId] });
    });
  }, [qc]);

  useEffect(() => trackerStore.subscribe(setState), []);

  const tokenRef = useRef(token);
  tokenRef.current = token;

  useEffect(() => {
    if (!enabled || !taskId) {
      if (trackerStore.activeTaskRefCount() === 0) {
        trackerStore.scopeToTask(null);
      }
      return;
    }
    return trackerStore.retainTask(taskId);
  }, [taskId, enabled]);

  useEffect(() => {
    if (taskId && enabled) void trackerStore.restoreReviewable(taskId, token);
  }, [taskId, enabled, token]);

  const propagate = useCallback(
    async (
      targetTaskId: string,
      annotationId: string,
      payload: Parameters<typeof videoTrackerApi.propagate>[2],
    ) => {
      const epoch = trackerStore.captureTaskEpoch(targetTaskId);
      const job = await videoTrackerApi.propagate(targetTaskId, annotationId, payload);
      if (trackerStore.isTaskEpochCurrent(targetTaskId, epoch))
        trackerStore.addJob(job, tokenRef.current);
      return job;
    },
    [],
  );

  const track = useCallback(
    async (targetTaskId: string, payload: Parameters<typeof videoTrackerApi.track>[1]) => {
      const epoch = trackerStore.captureTaskEpoch(targetTaskId);
      const job = await videoTrackerApi.track(targetTaskId, payload);
      if (trackerStore.isTaskEpochCurrent(targetTaskId, epoch))
        trackerStore.addJob(job, tokenRef.current);
      return job;
    },
    [],
  );

  const correct = useCallback(
    async (
      targetTaskId: string,
      annotationId: string,
      payload: Parameters<typeof videoTrackerApi.correct>[2],
    ) => {
      const epoch = trackerStore.captureTaskEpoch(targetTaskId);
      const job = await videoTrackerApi.correct(targetTaskId, annotationId, payload);
      if (trackerStore.isTaskEpochCurrent(targetTaskId, epoch))
        trackerStore.addJob(job, tokenRef.current);
      return job;
    },
    [],
  );

  const cancel = useCallback((jobId: string) => trackerStore.cancel(jobId), []);
  const accept = useCallback((jobId: string) => trackerStore.accept(jobId), []);
  const discard = useCallback((jobId: string) => trackerStore.discard(jobId), []);
  const decide = useCallback(
    (jobId: string, selection: TrackerReviewDecision) => trackerStore.decide(jobId, selection),
    [],
  );
  const refreshReview = useCallback((jobId: string) => trackerStore.refreshReview(jobId), []);
  const chooseReviewJob = useCallback((jobId: string) => trackerStore.chooseReviewJob(jobId), []);
  const setReviewInstances = useCallback(
    (ids: string[]) => trackerStore.setReviewInstances(ids),
    [],
  );
  const setReviewWindow = useCallback(
    (from: number, to: number) => trackerStore.setReviewWindow(from, to),
    [],
  );
  const isReviewIntentCurrent = useCallback(
    (key: string) => trackerStore.isReviewIntentCurrent(key),
    [],
  );

  const jobs = state.jobs;
  const candidates = state.candidates;
  const submitting = state.submitting;

  const byAnnotation = useMemo(() => {
    const map: Record<string, VideoTrackerJobState> = {};
    for (const job of Object.values(jobs)) {
      if (!job.annotationId) continue;
      const existing = map[job.annotationId];
      if (!existing || existing.receivedAt < job.receivedAt) {
        map[job.annotationId] = job;
      }
    }
    return map;
  }, [jobs]);

  const candidateByAnnotation = useMemo(() => {
    const map: Record<string, VideoTrackerJobPreview> = {};
    for (const preview of Object.values(candidates)) {
      if (!preview.annotation_id) continue;
      map[preview.annotation_id] = preview;
    }
    return map;
  }, [candidates]);

  return {
    jobs,
    byAnnotation,
    candidates,
    candidateByAnnotation,
    submitting,
    activeReview: state.activeReview,
    chooseReviewJob,
    setReviewInstances,
    setReviewWindow,
    isReviewIntentCurrent,
    propagate,
    track,
    correct,
    cancel,
    accept,
    discard,
    decide,
    refreshReview,
  };
}
