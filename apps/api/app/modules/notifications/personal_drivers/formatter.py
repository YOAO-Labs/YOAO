"""Localized message formatting for builtin personal notification channels."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import urljoin

from ..channel_contract import NotificationChannelEnvelope

_EVENT_TITLES_ZH: dict[str, str] = {
    "task.rejected": "任务被退回修改",
    "task.approved": "任务已通过审核",
    "task.reopened": "任务已重新打开",
    "batch.rejected": "批次被驳回",
    "batch.review_reopened": "批次审核已重开",
    "batch.admin_locked": "批次已被管理员锁定",
    "batch.admin_unlocked": "批次已解除锁定",
    "batch.unarchived": "批次已取消归档",
    "export.ready": "数据导出已完成",
    "export.failed": "数据导出失败",
    "job.completed": "后台任务已完成",
    "job.failed": "后台任务失败",
    "job.cancelled": "后台任务已取消",
    "feedback.reply_created": "任务留言有新回复",
    "feedback.status_changed": "任务反馈状态已变更",
    "feedback.comment_mentioned": "任务留言中有人 @ 了你",
    "annotation.comment_mentioned": "标注评论中有人 @ 了你",
    "bug_report.commented": "缺陷单有新评论",
    "bug_report.reopened": "缺陷单已重新打开",
    "bug_report.status_changed": "缺陷单状态已更新",
    "failed_prediction.retry.started": "失败预标注重试已启动",
    "failed_prediction.retry.succeeded": "失败预标注重试成功",
    "failed_prediction.retry.failed": "失败预标注重试失败",
}

_EVENT_TITLES_EN: dict[str, str] = {
    "task.rejected": "Task Rejected",
    "task.approved": "Task Approved",
    "task.reopened": "Task Reopened",
    "batch.rejected": "Batch Rejected",
    "batch.review_reopened": "Batch Review Reopened",
    "batch.admin_locked": "Batch Locked by Admin",
    "batch.admin_unlocked": "Batch Unlocked",
    "batch.unarchived": "Batch Unarchived",
    "export.ready": "Export Ready",
    "export.failed": "Export Failed",
    "job.completed": "Background Job Completed",
    "job.failed": "Background Job Failed",
    "job.cancelled": "Background Job Cancelled",
    "feedback.reply_created": "New Feedback Reply",
    "feedback.status_changed": "Feedback Status Updated",
    "feedback.comment_mentioned": "Mentioned in Task Feedback",
    "annotation.comment_mentioned": "Mentioned in Annotation Comment",
    "bug_report.commented": "New Comment on Bug Report",
    "bug_report.reopened": "Bug Report Reopened",
    "bug_report.status_changed": "Bug Report Status Updated",
    "failed_prediction.retry.started": "Failed Prediction Retry Started",
    "failed_prediction.retry.succeeded": "Failed Prediction Retry Succeeded",
    "failed_prediction.retry.failed": "Failed Prediction Retry Failed",
}


@dataclass(frozen=True)
class FormattedPersonalMessage:
    title: str
    summary: str
    markdown: str
    plain_text: str
    deep_link: str | None


def _pick_str(data: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        val = data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _build_deep_link(data: dict[str, Any], public_base_url: str | None) -> str | None:
    base = (public_base_url or "").strip().rstrip("/")
    if not base or not base.startswith(("http://", "https://")):
        return None
    raw_path = _pick_str(data, "route", "path", "url")
    if raw_path and raw_path.startswith("/"):
        return urljoin(f"{base}/", raw_path.lstrip("/"))
    project_id = _pick_str(data, "project_id")
    task_id = _pick_str(data, "task_id")
    if project_id and task_id:
        return f"{base}/projects/{project_id}/workbench/{task_id}"
    if project_id:
        return f"{base}/projects/{project_id}"
    return f"{base}/notifications"


def format_notification_message(
    envelope: NotificationChannelEnvelope,
    *,
    locale: str = "zh-CN",
    public_base_url: str | None = None,
) -> FormattedPersonalMessage:
    is_en = locale.lower().startswith("en")
    data = envelope.data if isinstance(envelope.data, dict) else {}
    titles = _EVENT_TITLES_EN if is_en else _EVENT_TITLES_ZH
    event_title = titles.get(envelope.event, envelope.event)
    title = f"[YOAO] {event_title}"

    details: list[str] = []
    project_name = _pick_str(data, "project_name")
    if project_name:
        details.append(f"{'Project' if is_en else '项目'}: {project_name}")
    task_title = _pick_str(data, "task_title", "task_name", "item_name")
    if task_title:
        details.append(f"{'Task' if is_en else '任务'}: {task_title}")
    actor_name = _pick_str(data, "actor_name", "sender_name", "author_name")
    if actor_name:
        details.append(f"{'By' if is_en else '操作人'}: {actor_name}")
    excerpt = _pick_str(data, "reason", "comment", "message", "summary", "error")
    if excerpt:
        clipped = excerpt[:220] + ("…" if len(excerpt) > 220 else "")
        details.append(f"{'Detail' if is_en else '说明'}: {clipped}")

    deep_link = _build_deep_link(data, public_base_url)
    summary = " · ".join(details) if details else event_title
    md_lines = [f"### {title}", ""]
    for line in details:
        md_lines.append(f"- {line}")
    if not details:
        md_lines.append(f"- {'Event' if is_en else '事件'}: `{envelope.event}`")
    if deep_link:
        md_lines.append("")
        md_lines.append(
            f"[{'Open in YOAO' if is_en else '前往 YOAO 查看详情'}]({deep_link})"
        )
    markdown = "\n".join(md_lines)
    plain_lines = [title, *details]
    if deep_link:
        plain_lines.append(deep_link)
    return FormattedPersonalMessage(
        title=title,
        summary=summary[:240],
        markdown=markdown,
        plain_text="\n".join(plain_lines),
        deep_link=deep_link,
    )


def format_verification_message(
    *,
    channel_name: str,
    locale: str = "zh-CN",
    public_base_url: str | None = None,
) -> FormattedPersonalMessage:
    is_en = locale.lower().startswith("en")
    title = (
        "[YOAO] Personal Notification Test" if is_en else "[YOAO] 个人通知通道验证消息"
    )
    summary = (
        f"Your personal notification channel ({channel_name}) is verified and ready."
        if is_en
        else f"您的个人免部署通知通道（{channel_name}）已验证成功，可正常接收业务提醒。"
    )
    deep_link = (
        f"{public_base_url.strip().rstrip('/')}/settings?section=notifications"
        if public_base_url
        and public_base_url.strip().startswith(("http://", "https://"))
        else None
    )
    md = f"### {title}\n\n{summary}"
    if deep_link:
        md += f"\n\n[{'Manage notification preferences' if is_en else '管理个人通知偏好'}]({deep_link})"
    return FormattedPersonalMessage(
        title=title,
        summary=summary,
        markdown=md,
        plain_text=f"{title}\n{summary}" + (f"\n{deep_link}" if deep_link else ""),
        deep_link=deep_link,
    )
