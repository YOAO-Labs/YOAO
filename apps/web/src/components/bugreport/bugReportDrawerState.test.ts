import { describe, expect, it } from "vitest";
import type { BugReportDetail } from "@/api/bug-reports";
import {
  bugReportDrawerReducer,
  INITIAL_DRAWER_STATE,
  type DrawerViewState,
} from "./bugReportDrawerState";

const sampleDetail: BugReportDetail = {
  id: "bug-1",
  display_id: "B-1",
  title: "Broken button",
  description: "Cannot click",
  severity: "high",
  status: "new",
  route: "/projects",
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
  reopen_count: 0,
  attachments: [],
  comments: [],
} as unknown as BugReportDetail;

describe("bugReportDrawerState", () => {
  it("isolates list, create, detail, and edit payloads and ignores out-of-view actions", () => {
    let state: DrawerViewState = INITIAL_DRAWER_STATE;
    expect(bugReportDrawerReducer(state, { type: "SET_TITLE", title: "ignored" })).toBe(state);

    state = bugReportDrawerReducer(state, { type: "OPEN_CREATE" });
    expect(state.view).toBe("create");
    state = bugReportDrawerReducer(state, { type: "SET_TITLE", title: "Crash" });
    state = bugReportDrawerReducer(state, { type: "CREATE_SUBMIT_START" });
    expect(state.view === "create" && state.submitting).toBe(true);

    state = bugReportDrawerReducer(state, { type: "RESET_TRANSIENT_FLAGS" });
    expect(state.view === "create" && state.title === "Crash" && !state.submitting).toBe(true);
  });

  it("ignores stale detail load responses for a different bugId", () => {
    let state: DrawerViewState = bugReportDrawerReducer(INITIAL_DRAWER_STATE, {
      type: "DETAIL_LOAD_START",
      bugId: "bug-2",
    });
    expect(
      bugReportDrawerReducer(state, { type: "DETAIL_LOAD_SUCCESS", detail: sampleDetail }),
    ).toBe(state);

    state = bugReportDrawerReducer(state, {
      type: "DETAIL_LOAD_ERROR",
      bugId: "bug-2",
      error: "加载失败",
    });
    expect(state).toMatchObject({
      view: "detail",
      bugId: "bug-2",
      loading: false,
      loadError: "加载失败",
    });
  });

  it("transitions cleanly from detail to edit and enforces edit/delete reentrancy flags", () => {
    let state: DrawerViewState = bugReportDrawerReducer(INITIAL_DRAWER_STATE, {
      type: "DETAIL_LOAD_START",
      bugId: "bug-1",
    });
    state = bugReportDrawerReducer(state, { type: "DETAIL_LOAD_SUCCESS", detail: sampleDetail });
    state = bugReportDrawerReducer(state, { type: "DETAIL_DELETE_START" });
    expect(bugReportDrawerReducer(state, { type: "DETAIL_DELETE_START" })).toBe(state);

    state = bugReportDrawerReducer(state, { type: "OPEN_EDIT", report: sampleDetail });
    expect(state).toMatchObject({
      view: "edit",
      editId: "bug-1",
      title: "Broken button",
      submitting: false,
    });
    state = bugReportDrawerReducer(state, { type: "EDIT_SUBMIT_START" });
    expect(bugReportDrawerReducer(state, { type: "EDIT_SUBMIT_START" })).toBe(state);
  });

  it("supports list search, status filtering, and deduplicated load-more pagination", () => {
    const first = { ...sampleDetail, id: "bug-1", display_id: "B-1" };
    const second = { ...sampleDetail, id: "bug-2", display_id: "B-2", status: "fixed" };

    let state = bugReportDrawerReducer(INITIAL_DRAWER_STATE, {
      type: "LIST_LOAD_SUCCESS",
      reports: [first],
      nextCursor: "cursor-1",
      hasMore: true,
    });
    state = bugReportDrawerReducer(state, { type: "LIST_SET_QUERY", query: "B-2" });
    state = bugReportDrawerReducer(state, {
      type: "LIST_SET_STATUS_FILTER",
      statusFilter: "fixed",
    });
    state = bugReportDrawerReducer(state, { type: "LIST_LOAD_MORE_START" });
    state = bugReportDrawerReducer(state, {
      type: "LIST_LOAD_MORE_SUCCESS",
      reports: [first, second],
      nextCursor: null,
      hasMore: false,
    });

    expect(state).toMatchObject({
      view: "list",
      query: "B-2",
      statusFilter: "fixed",
      hasMore: false,
      nextCursor: null,
      loadingMore: false,
    });
    expect(state.view === "list" && state.reports.map((r) => r.id)).toEqual(["bug-1", "bug-2"]);
  });
});
