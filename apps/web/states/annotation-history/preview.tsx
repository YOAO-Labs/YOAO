import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useSearchParams } from "react-router-dom";
import { ChevronDown, CornerDownRight, FileImage } from "lucide-react";
import { AnnotationHistoryTimeline } from "@/components/AnnotationHistoryTimeline";
import { initThemeFromStorage } from "@/hooks/useTheme";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@/styles/shadcn.css";
import { defaultScene, groups, states } from "./fixtures";
import "./preview.css";

function Preview() {
  const [params, setParams] = useSearchParams();
  const [hidden, setHidden] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const stateId = params.get("__state");
  const active = states.find(({ id }) => id === stateId) ?? defaultScene;
  const activeButton = useRef<HTMLButtonElement>(null);

  function selectState(id: string) {
    if (id === active.id) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("__state", id);
        return next;
      },
      { preventScrollReset: true },
    );
  }

  useLayoutEffect(() => {
    const list = nav.current;
    const button = activeButton.current;
    if (!list || !button || !list.clientHeight) return;
    if (list.contains(document.activeElement)) button.focus({ preventScroll: true });
    const bounds = list.getBoundingClientRect();
    const item = button.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top - 6;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom + 6;
  }, [active.id, hidden]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        (e.target instanceof HTMLElement &&
          (e.target.isContentEditable || e.target.closest("input,textarea,select")))
      )
        return;
      if (e.key.toLowerCase() === "h") {
        if (!e.repeat) setHidden((value) => !value);
      } else {
        const step =
          e.key === "ArrowRight" || e.key === "ArrowDown"
            ? 1
            : e.key === "ArrowLeft" || e.key === "ArrowUp"
              ? -1
              : 0;
        if (!step) return;
        selectState(states[(states.indexOf(active) + step + states.length) % states.length].id);
      }
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="state-page" data-switcher={hidden ? "hidden" : "visible"}>
      <div className="state-layout">
        <nav ref={nav} className="state-switcher" aria-label="演示状态">
          {groups.map((group, i) => (
            <div
              className="state-switcher-group"
              key={group.label}
              role="group"
              aria-labelledby={`group-${i}`}
            >
              <span className="state-switcher-heading" id={`group-${i}`}>
                <CornerDownRight size={12} aria-hidden="true" />
                {group.label}
              </span>
              {group.states.map(({ id, label }) => (
                <button
                  type="button"
                  key={id}
                  ref={active.id === id ? activeButton : undefined}
                  data-state={id}
                  aria-pressed={id === active.id}
                  onClick={() => selectState(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          ))}
          <small className="switcher-keys">方向键切换 · H 隐藏</small>
        </nav>
        <div className="state-switcher-select">
          <select
            aria-label="演示状态"
            value={active.id}
            onChange={(e) => selectState(e.target.value)}
          >
            {groups.map(({ label, states }) => (
              <optgroup key={label} label={label}>
                {states.map((state) => (
                  <option key={state.id} value={state.id}>
                    {state.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <ChevronDown size={12} aria-hidden="true" />
        </div>
        <section className="state-stage" data-density="workbench" aria-labelledby="history-title">
          <header className="stage-header">
            <p className="text-xs text-muted-foreground">街景标注 / 东港路口</p>
            <h1 id="history-title" className="mt-2 text-xl font-semibold">
              标注历史
            </h1>
            <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
              <FileImage size={14} aria-hidden="true" />
              crossing_0042.jpg
            </p>
          </header>
          <div className="timeline-preview">
            <AnnotationHistoryTimeline
              key={active.props.scopeLabel}
              {...active.props}
              onRetry={() => selectState("loading")}
            />
          </div>
        </section>
      </div>
    </div>
  );
}

initThemeFromStorage();
createRoot(document.getElementById("root")!).render(
  <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <Preview />
  </BrowserRouter>,
);
