import { create } from "zustand";
import { toast, type ExternalToast } from "sonner";

import { copyToClipboard } from "@/lib/clipboard";

const duration = { success: 3500, warning: 4500, error: 6000, "": 3500 };

interface ToastData {
  msg: string;
  sub?: string;
  kind?: keyof typeof duration;
  retry?: () => boolean;
}

function pushToast({ msg, sub, kind = "", retry }: ToastData): void {
  if (retry) {
    toast.error(msg, {
      description: sub,
      duration: Infinity,
      closeButton: true,
      action: {
        label: "重试",
        onClick: (event) => {
          if (!retry()) event.preventDefault();
        },
      },
    });
    return;
  }

  const options: ExternalToast = { description: sub, duration: duration[kind] };
  if (kind === "error" || (kind !== "success" && sub)) {
    options.action = {
      label: "复制详情",
      onClick: async (event) => {
        event.preventDefault();
        const copied = await copyToClipboard(sub ? `${msg}\n${sub}` : msg);
        if (copied) toast.success("已复制完整错误信息");
        else toast.error("复制失败，请检查浏览器剪贴板权限");
      },
    };
  }
  const show = kind ? toast[kind] : toast;
  show(msg, options);
}

export const useToastStore = create(() => ({ push: pushToast }));
