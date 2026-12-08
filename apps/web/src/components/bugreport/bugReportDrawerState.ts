import type { BugReportDetail, BugReportResponse } from "@/api/bug-reports";

export interface PendingAttachment {
  id: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
}

export type BugStatusFilter = "all" | "open" | "fixed" | "closed";

export type DrawerViewState =
  | {
      view: "list";
      reports: BugReportResponse[];
      loading: boolean;
      loadingMore: boolean;
      nextCursor: string | null;
      hasMore: boolean;
      loadError: string | null;
      query: string;
      statusFilter: BugStatusFilter;
    }
  | {
      view: "create";
      title: string;
      desc: string;
      severity: string;
      submitting: boolean;
      screenshotBlob: Blob | null;
      screenshotEditing: boolean;
      pendingAttachments: PendingAttachment[];
      screenshotUploadFail: string | null;
    }
  | {
      view: "detail";
      bugId: string;
      detail: BugReportDetail | null;
      loading: boolean;
      loadError: string | null;
      commentBody: string;
      postingComment: boolean;
      deleting: boolean;
    }
  | {
      view: "edit";
      editId: string;
      title: string;
      desc: string;
      severity: string;
      submitting: boolean;
    };

export const INITIAL_DRAWER_STATE: DrawerViewState = {
  view: "list",
  reports: [],
  loading: false,
  loadingMore: false,
  nextCursor: null,
  hasMore: false,
  loadError: null,
  query: "",
  statusFilter: "all",
};

export type DrawerAction =
  | { type: "RESET_FOR_SESSION" }
  | { type: "RESET_TRANSIENT_FLAGS" }
  | { type: "OPEN_LIST" }
  | { type: "LIST_LOAD_START" }
  | {
      type: "LIST_LOAD_SUCCESS";
      reports: BugReportResponse[];
      nextCursor?: string | null;
      hasMore?: boolean;
    }
  | { type: "LIST_LOAD_ERROR"; error: string }
  | { type: "LIST_LOAD_END" }
  | { type: "LIST_LOAD_MORE_START" }
  | {
      type: "LIST_LOAD_MORE_SUCCESS";
      reports: BugReportResponse[];
      nextCursor: string | null;
      hasMore: boolean;
    }
  | { type: "LIST_LOAD_MORE_END" }
  | { type: "LIST_SET_QUERY"; query: string }
  | { type: "LIST_SET_STATUS_FILTER"; statusFilter: BugStatusFilter }
  | { type: "OPEN_CREATE" }
  | { type: "SET_TITLE"; title: string }
  | { type: "SET_DESC"; desc: string }
  | { type: "SET_SEVERITY"; severity: string }
  | { type: "CREATE_ADD_ATTACHMENTS"; attachments: PendingAttachment[] }
  | { type: "CREATE_REMOVE_ATTACHMENT"; id: string }
  | { type: "CREATE_SET_SCREENSHOT_EDITOR"; blob: Blob | null; editing: boolean }
  | { type: "CREATE_SET_UPLOAD_FAIL"; message: string | null }
  | { type: "CREATE_SUBMIT_START" }
  | { type: "CREATE_SUBMIT_END" }
  | { type: "DETAIL_LOAD_START"; bugId: string }
  | { type: "DETAIL_LOAD_SUCCESS"; detail: BugReportDetail }
  | { type: "DETAIL_LOAD_ERROR"; bugId: string; error: string }
  | { type: "DETAIL_SET_COMMENT_BODY"; body: string }
  | { type: "DETAIL_POST_COMMENT_START" }
  | { type: "DETAIL_POST_COMMENT_SENT" }
  | { type: "DETAIL_POST_COMMENT_END" }
  | { type: "DETAIL_REFRESH_SUCCESS"; detail: BugReportDetail }
  | { type: "DETAIL_DELETE_START" }
  | { type: "DETAIL_DELETE_END" }
  | { type: "OPEN_EDIT"; report: BugReportDetail }
  | { type: "EDIT_SUBMIT_START" }
  | { type: "EDIT_SUBMIT_END" };

export function bugReportDrawerReducer(
  state: DrawerViewState,
  action: DrawerAction,
): DrawerViewState {
  switch (action.type) {
    case "RESET_FOR_SESSION":
      return INITIAL_DRAWER_STATE;

    case "RESET_TRANSIENT_FLAGS": {
      if (state.view === "create") {
        if (!state.submitting && state.screenshotUploadFail === null) return state;
        return { ...state, submitting: false, screenshotUploadFail: null };
      }
      if (state.view === "edit") {
        if (!state.submitting) return state;
        return { ...state, submitting: false };
      }
      if (state.view === "detail") {
        if (!state.postingComment && !state.deleting) return state;
        return { ...state, postingComment: false, deleting: false };
      }
      return state;
    }

    case "OPEN_LIST":
      return {
        view: "list",
        reports: state.view === "list" ? state.reports : [],
        loading: false,
        loadingMore: false,
        nextCursor: state.view === "list" ? state.nextCursor : null,
        hasMore: state.view === "list" ? state.hasMore : false,
        loadError: null,
        query: state.view === "list" ? state.query : "",
        statusFilter: state.view === "list" ? state.statusFilter : "all",
      };

    case "LIST_LOAD_START":
      return state.view === "list" ? { ...state, loading: true, loadError: null } : state;

    case "LIST_LOAD_SUCCESS":
      return state.view === "list"
        ? {
            ...state,
            reports: action.reports,
            nextCursor: action.nextCursor ?? null,
            hasMore: action.hasMore ?? false,
            loading: false,
            loadingMore: false,
            loadError: null,
          }
        : state;

    case "LIST_LOAD_ERROR":
      return state.view === "list"
        ? { ...state, loading: false, loadingMore: false, loadError: action.error }
        : state;

    case "LIST_LOAD_END":
      return state.view === "list" ? { ...state, loading: false, loadingMore: false } : state;

    case "LIST_LOAD_MORE_START":
      return state.view === "list" && !state.loadingMore ? { ...state, loadingMore: true } : state;

    case "LIST_LOAD_MORE_SUCCESS": {
      if (state.view !== "list") return state;
      const seen = new Set(state.reports.map((item) => item.id));
      const merged = [...state.reports];
      for (const item of action.reports) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      return {
        ...state,
        reports: merged,
        nextCursor: action.nextCursor,
        hasMore: action.hasMore,
        loadingMore: false,
      };
    }

    case "LIST_LOAD_MORE_END":
      return state.view === "list" ? { ...state, loadingMore: false } : state;

    case "LIST_SET_QUERY":
      return state.view === "list" ? { ...state, query: action.query } : state;

    case "LIST_SET_STATUS_FILTER":
      return state.view === "list" ? { ...state, statusFilter: action.statusFilter } : state;

    case "OPEN_CREATE":
      return {
        view: "create",
        title: "",
        desc: "",
        severity: "medium",
        submitting: false,
        screenshotBlob: null,
        screenshotEditing: false,
        pendingAttachments: [],
        screenshotUploadFail: null,
      };

    case "SET_TITLE":
      return state.view === "create" || state.view === "edit"
        ? { ...state, title: action.title }
        : state;

    case "SET_DESC":
      return state.view === "create" || state.view === "edit"
        ? { ...state, desc: action.desc }
        : state;

    case "SET_SEVERITY":
      return state.view === "create" || state.view === "edit"
        ? { ...state, severity: action.severity }
        : state;

    case "CREATE_ADD_ATTACHMENTS":
      return state.view === "create"
        ? {
            ...state,
            pendingAttachments: [...state.pendingAttachments, ...action.attachments],
            screenshotUploadFail: null,
          }
        : state;

    case "CREATE_REMOVE_ATTACHMENT":
      return state.view === "create"
        ? {
            ...state,
            pendingAttachments: state.pendingAttachments.filter((item) => item.id !== action.id),
          }
        : state;

    case "CREATE_SET_SCREENSHOT_EDITOR":
      return state.view === "create"
        ? {
            ...state,
            screenshotBlob: action.blob,
            screenshotEditing: action.editing,
          }
        : state;

    case "CREATE_SET_UPLOAD_FAIL":
      return state.view === "create" ? { ...state, screenshotUploadFail: action.message } : state;

    case "CREATE_SUBMIT_START":
      return state.view === "create" && !state.submitting ? { ...state, submitting: true } : state;

    case "CREATE_SUBMIT_END":
      return state.view === "create" ? { ...state, submitting: false } : state;

    case "DETAIL_LOAD_START": {
      const preserveComment = state.view === "detail" && state.bugId === action.bugId;
      return {
        view: "detail",
        bugId: action.bugId,
        detail: null,
        loading: true,
        loadError: null,
        commentBody: preserveComment ? state.commentBody : "",
        postingComment: false,
        deleting: false,
      };
    }

    case "DETAIL_LOAD_SUCCESS":
      return state.view === "detail" && state.bugId === action.detail.id
        ? {
            ...state,
            detail: action.detail,
            loading: false,
            loadError: null,
          }
        : state;

    case "DETAIL_LOAD_ERROR":
      return state.view === "detail" && state.bugId === action.bugId
        ? {
            ...state,
            detail: null,
            loading: false,
            loadError: action.error,
          }
        : state;

    case "DETAIL_SET_COMMENT_BODY":
      return state.view === "detail" ? { ...state, commentBody: action.body } : state;

    case "DETAIL_POST_COMMENT_START":
      return state.view === "detail" && !state.postingComment
        ? { ...state, postingComment: true }
        : state;

    case "DETAIL_POST_COMMENT_SENT":
      return state.view === "detail" ? { ...state, commentBody: "" } : state;

    case "DETAIL_POST_COMMENT_END":
      return state.view === "detail" ? { ...state, postingComment: false } : state;

    case "DETAIL_REFRESH_SUCCESS":
      return state.view === "detail" && state.bugId === action.detail.id
        ? { ...state, detail: action.detail }
        : state;

    case "DETAIL_DELETE_START":
      return state.view === "detail" && !state.deleting ? { ...state, deleting: true } : state;

    case "DETAIL_DELETE_END":
      return state.view === "detail" ? { ...state, deleting: false } : state;

    case "OPEN_EDIT":
      return {
        view: "edit",
        editId: action.report.id,
        title: action.report.title,
        desc: action.report.description,
        severity: action.report.severity,
        submitting: false,
      };

    case "EDIT_SUBMIT_START":
      return state.view === "edit" && !state.submitting ? { ...state, submitting: true } : state;

    case "EDIT_SUBMIT_END":
      return state.view === "edit" ? { ...state, submitting: false } : state;
  }
}
