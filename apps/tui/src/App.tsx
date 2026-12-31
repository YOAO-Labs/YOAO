import {
  computed,
  effect,
  keymap,
  mount,
  signal,
  Storage,
  Text,
  View,
  windowSize,
  type WheelEvent,
} from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import process from "process";
import { Client } from "./client.ts";
import * as keyring from "./runtime/keyring.ts";
import { Profiles } from "./runtime/profiles.ts";
import { downloader } from "./runtime/download.ts";
import { plain } from "./runtime/session.ts";
import { dataOf, projectAreas } from "./features/browser.ts";
import { sidebar } from "./ui/sidebar.tsx";
import { pageActions, shortcut, shortcuts, type Action, type HelpLine } from "./ui/actions.ts";
import { canManageAI } from "./features/ai-access.ts";
import { searchField } from "./features/controls.ts";
import { roleLabel } from "./features/insights-fields.ts";
import {
  accent,
  cellWidth,
  contextLine,
  danger,
  focusedFacts,
  heading,
  infoLines,
  muted,
  selected,
  table,
  warning,
  wrap,
} from "./ui/table.ts";
import { ChartDeck, InspectorVisual, toneText } from "./ui/charts.tsx";
import { RowTable } from "./ui/grid.tsx";
import { rowVisual, truncateCells, visualBudget } from "./ui/visuals.ts";

const inspectorWidth = 42;

function App() {
  const chartsCollapsed = signal(false);
  const chartIndex = signal(0);
  let lastVisualRef: unknown;
  const client = new Client(
    new Profiles(Storage, keyring),
    () => {
      const nextVisual = client.display?.visual;
      if (nextVisual !== lastVisualRef) {
        lastVisualRef = nextVisual;
        chartIndex.set(0);
      }
      state.set(client);
    },
    downloader(process.dataDir, process.run),
  );
  const state = signal(client, { equals: false });
  const panel = computed(() => state().panel);
  const page = () => state().display;
  const dataset = computed(page);
  const browsing = () => ["browse", "search", "options", "prompt", "info"].includes(panel());
  const overlayPanel = computed(() => {
    const p = panel();
    if (p === "options" || p === "prompt" || p === "info") return p;
    if ((p === "servers" || p === "delete") && state().connected && !!dataset()) return p;
    return null;
  });
  const showingBackdrop = () => browsing() || !!overlayPanel();
  const viewport = () => Math.floor(windowSize().width / 8);
  let lastMenu: Client["sidebar"];
  const menu = computed(() => {
    if (dataset()?.kind === "confirm") {
      lastMenu = undefined;
      return;
    }
    if (panel() === "browse") {
      lastMenu = client.sidebar;
      return lastMenu;
    }
    if (overlayPanel() || panel() === "search") return lastMenu;
    lastMenu = undefined;
    return;
  });
  const nav = sidebar(client, menu, viewport);
  const width = nav.width;
  const height = () => Math.floor(windowSize().height / 16);
  const compact = () => width() < 60 || height() < 18;
  const signingIn = () => !browsing() && panel() !== "servers" && panel() !== "delete";
  const usingKey = () => state().method === "key";
  const step = () => (panel() === "address" ? 1 : panel() === "email" || usingKey() ? 2 : 3);
  const currentVisual = computed(() =>
    panel() === "browse" || !!overlayPanel() ? dataset()?.visual : undefined,
  );
  const budget = computed(() =>
    visualBudget(width(), height(), currentVisual(), chartsCollapsed()),
  );
  const overlayRows = () => Math.max(4, height() - (compact() ? 8 : 10));
  const rows = () =>
    Math.max(
      1,
      height() -
        (compact() ? 6 : 8) -
        (panel() === "browse" || !!overlayPanel() ? budget().reservedRows : 0),
    );
  const selectionCount = computed(() => {
    const view = page();
    return view?.kind === "confirm" &&
      view.command.kind !== "mutation" &&
      view.target?.kind === "tasks"
      ? view.target.marked.size
      : 0;
  });
  const savedFile = computed(() => {
    const view = page();
    return view?.kind === "job" ? view.file : undefined;
  });
  const offset = computed(() => page()?.offset ?? 0);
  const counts = computed(() => {
    const current = page();
    if (!current) return "";
    if (current.kind === "desk" && current.counts) return current.counts;
    const total =
      current.total === null
        ? current.kind === "desk"
          ? ""
          : "总数未知"
        : `共 ${current.total} 条`;
    return compact() || current.total === current.items.length
      ? total
      : `本页 ${current.items.length} 条${total ? "  ·  " + total : ""}`;
  });
  const tableWidth = computed(() => nav.width(state().help === "browse"));
  const split = () => tableWidth() >= 108 && (dataset()?.items[0]?.facts.length ?? 0) > 1;
  const model = computed(() =>
    table(dataset(), tableWidth() - (split() ? inspectorWidth : 0), offset()),
  );
  const tabs = computed(() => (state().extra ? [] : projectAreas(state().screen)));
  const selectedRow = () => {
    const p = page();
    return p?.items.length ? `${p.row + 1} / ${p.items.length}` : "";
  };
  const identity = computed(() => {
    const actor = state().actor;
    return actor ? `${actor.name} · ${roleLabel(actor.role)}` : "";
  });
  const hostShort = computed(() => {
    const raw = state().url;
    return raw ? raw.replace(/^https?:\/\//, "") : "";
  });
  const blocked = computed(() => {
    const p = page();
    return p?.kind === "confirm" &&
      (p.command.kind === "assignment" || p.command.kind === "mutation")
      ? (p.command.blocked ?? "")
      : "";
  });
  const visibleTableRows = computed(() => {
    const tabRows = tabs().length > 0 ? (compact() ? 1 : 2) : 0;
    const bannerRows = (blocked() ? 1 : 0) + (selectionCount() > 0 ? 1 : 0) + (savedFile() ? 1 : 0);
    const summaryRow = !split() && !!page()?.items.length ? 1 : 0;
    return Math.max(1, rows() - 2 - tabRows - bannerRows - summaryRow);
  });
  const canGoBack = computed(
    () =>
      panel() === "browse" &&
      !!page() &&
      page()?.kind !== "projects" &&
      page()?.kind !== "confirm" &&
      !nav.drawer(),
  );
  const breadcrumbs = computed<string[]>(() => {
    if (!browsing() || state().help === "servers") return ["连接管理"];
    if (state().extra?.kind === "job") return ["作业中心", plain(page()?.title ?? "作业详情")];
    if (state().extra?.kind === "jobList") return ["作业中心", plain(page()?.title ?? "作业列表")];
    if (state().extra?.kind === "desk") {
      const current = page();
      if (current?.kind === "desk" && current.parent)
        return ["管理", plain(current.parent.title), plain(current.title)];
      return ["协作与管理", plain(current?.title ?? "")].filter(Boolean);
    }
    const data = dataOf(state().screen);
    if (data) {
      const cur = page();
      return cur && cur.title !== data.project.title
        ? ["项目", plain(data.project.title), plain(cur.title)]
        : ["项目", plain(data.project.title)];
    }
    return ["管理终端"];
  });
  const location = computed(() => {
    const crumbs = breadcrumbs();
    return compact() ? (crumbs.at(-1) ?? "管理终端") : crumbs.join(" / ");
  });
  const selectedVisual = computed(() => rowVisual(page()));
  const selectedHeading = computed(() => {
    const p = page();
    if (!p || !p.items.length) return "";
    const row = p.items[p.row];
    const firstCol = p.columns[0]?.[0];
    const title =
      row?.values.title ??
      row?.values.name ??
      row?.values.display_id ??
      row?.values.label ??
      (firstCol ? row?.values[firstCol] : "");
    return plain(String(title ?? ""));
  });
  const preview = computed<
    Array<{ label: string; value: string; group?: string; showGroup?: boolean }>
  >(() => {
    const p = page();
    if (!p) return [];
    const facts = focusedFacts(p);
    if (!split()) {
      const first = facts[0];
      const next = facts[1];
      if (!first) return [];
      if (!next || cellWidth(first.label + first.value + next.label + next.value) + 18 > width())
        return [first];
      return [first, next];
    }
    const vis = selectedVisual();
    const visualCost =
      (vis?.progress ? 2 : 0) + (vis?.breakdown?.length ?? 0) + (vis?.sparkline ? 6 : 0);
    const visible = [];
    let budgetLines = Math.max(2, rows() - 3 - visualCost);
    let lastGroup: string | undefined;
    for (const fact of facts) {
      const groupHeading = fact.group && fact.group !== lastGroup ? 1 : 0;
      const valueLines = cellWidth(fact.value) > inspectorWidth - 6 ? 2 : 1;
      budgetLines -= groupHeading + 1 + valueLines;
      if (budgetLines < 0) break;
      visible.push({ ...fact, showGroup: !!groupHeading });
      if (fact.group) lastGroup = fact.group;
    }
    return visible;
  });
  const options = computed(() => {
    const current = state().picker;
    if (!current) return [];
    const count = Math.max(1, Math.min(14, overlayRows() - 3));
    const start = Math.min(
      Math.max(0, current.row - Math.floor(count / 2)),
      Math.max(0, current.menu.items.length - count),
    );
    return current.menu.items.slice(start, start + count).map((item, i) => ({
      label: plain(item.label),
      hint: plain(item.hint ?? ""),
      row: start + i,
      selected: current.row === start + i,
    }));
  });
  const managesAI = () => !!state().actor && canManageAI(state().actor!);
  const commands = computed(() => pageActions(page(), managesAI()));
  const toolbar = computed(() =>
    commands().filter(([key]) => key !== "space" && (key !== "i" || !page()?.items.length)),
  );
  const lines = computed<HelpLine[]>(() => {
    if (panel() !== "info") return [];
    const pageWidth = Math.max(1, Math.min(88, viewport() - 10));
    if (state().help === "servers" || state().help === "options")
      return panelActions().map((action) => [action]);
    if (state().help)
      return shortcuts(page(), pageWidth, commands(), managesAI(), browseControls());
    const all = infoLines(page(), pageWidth);
    const project = dataOf(state().screen)?.project;
    return project && !state().extra && cellWidth(location() + identity()) + 16 > width()
      ? [...wrap(project.title, pageWidth), ...all]
      : all;
  });
  const info = computed(() => {
    const all = lines();
    const visibleLimit = Math.max(3, Math.min(16, height() - 12));
    client.infoLimit = Math.max(0, all.length - visibleLimit);
    const start = Math.min(state().infoLine, client.infoLimit);
    const end = Math.min(start + visibleLimit, all.length);
    return {
      range: `${start + 1}–${end} / ${all.length}`,
      visible: all.slice(start, end),
      previous: start > 0,
      more: end < all.length,
    };
  });
  const connections = computed(() => {
    const count = Math.max(1, Math.min(12, overlayRows() - 4));
    const first = Math.max(0, state().selection - count + 1);
    return state()
      .profiles.items.slice(first, first + count)
      .map((p, i) => ({
        alias: p.alias || p.url,
        url: p.url,
        account: p.account,
        status: p.id === client.currentId ? "当前连接" : p.saved ? "待验证" : "需登录",
        isCurrent: p.id === client.currentId,
        saved: p.saved,
        method: p.method === "key" ? "API Key" : "邮箱",
        text: `${p.alias || p.url}  ·  ${p.account}  ·  ${p.id === client.currentId ? "当前连接" : p.saved ? "待验证" : "需登录"}`,
        row: first + i,
        active: first + i === client.selection,
      }));
  });
  const keys = [
    "escape",
    "tab",
    "shift+tab",
    "shift+/",
    "up",
    "down",
    "left",
    "right",
    "pageup",
    "pagedown",
    "enter",
    "a",
    "d",
    "e",
    "u",
    "y",
    "r",
    "c",
    "l",
    "/",
    "f1",
    "f2",
    "f3",
    "f4",
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "[",
    "]",
    "i",
    "f",
    "s",
    "x",
    "v",
    "p",
    "j",
    "g",
    "w",
    "m",
    "h",
    "b",
    "o",
    "k",
    "n",
    "t",
    "z",
    "space",
  ];
  function toggleCharts() {
    if (panel() !== "browse") return;
    if (!currentVisual()) return;
    chartsCollapsed.set(!chartsCollapsed());
  }
  function cycleChart() {
    const list = currentVisual()?.charts ?? [];
    if (list.length <= 1) return;
    if (chartsCollapsed()) {
      chartsCollapsed.set(false);
      return;
    }
    chartIndex.set((chartIndex() + 1) % list.length);
  }
  function showHelp() {
    void client.key("?");
  }
  function handle(key: string) {
    if (key === "shift+/" || key === "f1") return showHelp();
    if (key === "tab" || key === "shift+tab") return nav.focus();
    if (key === "f2" && menu()) return nav.toggle();
    if (nav.active() && !client.busy) {
      if (key === "escape") nav.blur();
      return;
    }
    if (key === "t" && panel() === "browse" && currentVisual()) return toggleCharts();
    if (key === "z" && panel() === "browse" && (currentVisual()?.charts?.length ?? 0) > 1)
      return cycleChart();
    if (key === "]" && (!page()?.items.length || !model().more)) return;
    const pageSize =
      panel() === "info"
        ? Math.max(3, Math.min(16, height() - 12))
        : panel() === "options"
          ? options().length
          : panel() === "servers"
            ? connections().length
            : visibleTableRows();
    void client.key(key, Math.max(1, pageSize));
  }
  effect(() => {
    const bindings = nav.active() ? ["tab", "shift+tab", "escape", "f1", "f2", "shift+/"] : keys;
    const remove = bindings.map((key) =>
      keymap.bind(key, () => handle(key), {
        when: key === "escape" || /^f[1-4]$/.test(key) ? "always" : "notEditing",
        forFocus: true,
        overFocused: true,
        repeat: ["up", "down", "pageup", "pagedown"].includes(key),
      }),
    );
    return () => remove.forEach((unbind) => unbind());
  });
  function quit() {
    if (!client.submitting) process.exit(0);
  }
  keymap.bind("q", quit, { when: "notEditing" });

  function press(key: string) {
    if (client.submitting || (client.busy && key !== "escape")) return;
    if (key === "escape" && nav.active() && !client.busy) return nav.blur();
    nav.blur();
    if (key === "q") return quit();
    handle(key);
  }
  function wheel({ delta }: WheelEvent) {
    if (delta.y) handle(delta.y > 0 ? "down" : "up");
  }
  function buttons(items: () => Action[], showKeys = false, fromHelp = false) {
    return (
      <View class="flex-row flex-wrap">
        <Each of={items()} key="index">
          {(item) => {
            const isPrimary = () => item()[0] === "y" || item()[0] === "enter";
            const isDanger = () => item()[0] === "d";
            const tone = () =>
              item()[0] === "y" ? warning : isDanger() ? danger : isPrimary() ? heading : accent;
            return (
              <Button
                class="hover:bg-cyan-950"
                focusable={false}
                accessibilityLabel={item()[1]}
                onPress={() => {
                  const [key] = item();
                  if (fromHelp) showHelp();
                  press(key);
                }}
              >
                <Text class={tone()}>
                  {showKeys ? ` ${shortcut(item()[0])} ${item()[1]} ` : ` ${item()[1]} `}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    );
  }
  function field(title: string, value: string, submitLabel: string, masked = false) {
    let draft = value;
    return (
      <View class="flex-col">
        <Text class={heading}>{`› ${title}`}</Text>
        {}
        <View class="flex-row">
          <View class="flex-1 bg-muted/20 focus-within:bg-cyan-200">
            <Input
              class="text-foreground px-2"
              accessibilityLabel={title}
              autoFocus
              masked={masked}
              autoComplete="off"
              selectTextOnFocus={!masked}
              autoCapitalize="none"
              autoCorrect={false}
              defaultValue={value}
              submitBehavior="submit"
              onChange={({ value }) => {
                draft = value;
              }}
              onSubmit={({ text }) => {
                void client.submit(text);
              }}
            />
          </View>
          <Button
            class="hover:bg-cyan-950"
            focusable={false}
            accessibilityLabel={submitLabel}
            onPress={() => {
              void client.submit(draft);
            }}
          >
            <Text class={heading}>{` Enter ${submitLabel} `}</Text>
          </Button>
        </View>
      </View>
    );
  }
  const canHelp = () =>
    !state().busy && (!!state().help || ["servers", "options", "browse"].includes(panel()));
  const panelActions = computed<Action[]>(() => {
    if (state().busy) return [["escape", "取消读取"]];
    switch (state().help ?? panel()) {
      case "delete":
        return [
          ["escape", "取消"],
          ["y", "确认移除"],
        ];
      case "servers": {
        const actions: Action[] = [];
        if (state().chosen)
          actions.push(["enter", "连接"], ["e", "改名"], ["u", "改地址"], ["d", "移除"]);
        actions.push(["a", "新增"]);
        if (state().connected) actions.push(["escape", "返回"]);
        actions.push(["q", "退出"]);
        return actions;
      }
      case "options":
        return [
          ["escape", "返回"],
          ["enter", "确定"],
          ["up", "上一项"],
          ["down", "下一项"],
        ];
      case "browse":
        return page()?.kind === "confirm" ? commands() : [];
      case "alias":
      case "search":
      case "prompt":
        return [["escape", "取消"]];
      case "info":
        return [["escape", "返回"]];
      default:
        return [
          ["f2", usingKey() ? "用邮箱" : "用 API Key"],
          ["escape", "返回"],
        ];
    }
  });
  const paging = computed<Action[]>(() => {
    const items: Action[] = [];
    let previous = false,
      more = false;
    if (panel() === "info") {
      previous = info().previous;
      more = info().more;
    } else if (panel() === "options") {
      previous = (options()[0]?.row ?? 0) > 0;
      more = (options().at(-1)?.row ?? 0) + 1 < (state().picker?.menu.items.length ?? 0);
    } else if (panel() === "servers") {
      previous = (connections()[0]?.row ?? 0) > 0;
      more = (connections().at(-1)?.row ?? 0) + 1 < state().profiles.items.length;
    }
    if (previous) items.push(["pageup", "上一屏"]);
    if (more) items.push(["pagedown", "下一屏"]);
    return items;
  });
  const browseControls = computed<Action[]>(() => {
    const p = page();
    if (!p) return [];
    const actions: Action[] = [];
    if (p.history.length) actions.push(["left", "‹ 上页"]);
    if (p.hasMore) actions.push(["right", "下页 ›"]);
    if (p.offset) actions.push(["[", "‹ 前列"]);
    if (model().more) actions.push(["]", "后列 ›"]);
    return actions;
  });
  const pagination = computed(() => {
    const p = page();
    const text = p ? ` 第 ${p.history.length + 1} 页  ·  ${counts()}` : "";
    const controls = browseControls();
    const stacked = cellWidth(text) + 18 + controls.length * 9 > viewport();
    return { text, stacked };
  });
  function feedback() {
    return (
      <If when={!!state().error || !!state().busy}>
        <Text>
          <Text class={state().error ? danger : accent}>{state().error ? "✕ " : "◌ "}</Text>
          <Text class={state().error ? danger : ""}>{plain(state().error || state().busy)}</Text>
        </Text>
      </If>
    );
  }
  void client.start(process.env);
  return (
    <View class="flex-1 flex-col">
      <If when={!signingIn()}>
        <View class={compact() ? "flex-row px-2" : "flex-row px-2 mb-4"}>
          <Text class={heading}>{"◆ YOAO "}</Text>
          {nav.header()}
          <If when={canGoBack()}>
            <Button
              class="hover:bg-cyan-950"
              focusable={false}
              accessibilityLabel="返回上一页"
              onPress={() => press("escape")}
            >
              <Text class={accent}>{" ‹ 返回 "}</Text>
            </Button>
          </If>
          <Text class={muted}>{" │ "}</Text>
          <Text class="flex-1 font-semibold" style={{ numberOfLines: 1 }}>
            {location()}
          </Text>
          <If when={state().connected && !compact()}>
            <If when={!!menu() && viewport() >= 96}>
              <Button
                class="hover:bg-cyan-950"
                focusable={false}
                accessibilityLabel="全局搜索"
                onPress={() => press("k")}
              >
                <Text class={muted}>{" [k 全局搜索] "}</Text>
              </Button>
            </If>
            <If when={cellWidth(hostShort() + identity() + location()) + 48 <= viewport()}>
              <Text class={muted}>{` ${hostShort()} │ `}</Text>
            </If>
            <If when={!!menu()} else={<Text style={{ numberOfLines: 1 }}>{`${identity()} `}</Text>}>
              <Button
                class="hover:bg-cyan-950"
                focusable={false}
                accessibilityLabel="连接管理"
                onPress={() => press("c")}
              >
                <Text style={{ numberOfLines: 1 }}>
                  <Text class="text-emerald-400">{"● "}</Text>
                  <Text class={accent}>{`${identity()} `}</Text>
                </Text>
              </Button>
            </If>
          </If>
        </View>
      </If>
      <If when={(panel() === "servers" || panel() === "delete") && !overlayPanel()}>
        <View class="flex-1 items-center justify-center px-2" onWheel={wheel}>
          <View
            class={
              compact()
                ? "flex-col flex-1"
                : "flex-col border border-border rounded-lg px-4 py-4 gap-4"
            }
            style={{ width: Math.min(82, Math.max(40, viewport() - 4)) * 8 }}
          >
            <View class="flex-row">
              <Text
                class={`${heading} flex-1`}
              >{`连接管理 · ${state().profiles.items.length} 个已保存连接`}</Text>
              <If when={state().connected}>
                <Text class="text-emerald-400">{"● 已连接"}</Text>
              </If>
            </View>
            <If when={panel() === "servers" && !state().busy}>
              <View class="flex-row">{buttons(panelActions, true)}</View>
            </If>
            <If when={state().connected && !state().currentId}>
              <Text class={accent}>{` 当前临时连接  ${state().url}  ·  ${identity()}`}</Text>
            </If>
            <If when={!connections().length}>
              <Text class={muted}>{" 尚无已保存的连接，按 a 新增服务器"}</Text>
            </If>
            <View class="flex-col">
              <Each of={connections()}>
                {(item) => (
                  <Button
                    class="hover:bg-cyan-950"
                    focusable={false}
                    disabled={panel() !== "servers" || !!state().busy}
                    accessibilityLabel={item().text}
                    selected={item().active}
                    onPress={() => client.selectServer(item().row)}
                  >
                    <View class={item().active ? `flex-row ${selected}` : "flex-row"}>
                      <Text class={item().active ? heading : muted}>
                        {item().active ? " ▎ " : "   "}
                      </Text>
                      <Text
                        class={
                          item().isCurrent ? "text-emerald-400" : item().saved ? accent : muted
                        }
                      >
                        {item().isCurrent ? "● " : item().saved ? "◐ " : "○ "}
                      </Text>
                      <Text class="flex-1" style={{ numberOfLines: 1 }}>
                        {`${item().alias}  ·  ${item().account}`}
                      </Text>
                      <Text class={muted}>{` ${item().method} · ${item().status} `}</Text>
                    </View>
                  </Button>
                )}
              </Each>
            </View>
            <If when={!!state().chosen}>
              <Text class={muted} style={{ numberOfLines: 1 }}>
                {` ${state().chosen?.method === "key" ? "API Key" : "邮箱登录"}  ·  ${state().chosen?.url ?? ""}`}
              </Text>
            </If>
            <If when={panel() === "delete"}>
              <Text
                class={warning}
              >{` ▲ 确认移除 ${state().chosen?.url} 的本地连接记录与凭据？`}</Text>
            </If>
          </View>
        </View>
      </If>
      <If when={signingIn()}>
        <View class="flex-1 items-center justify-center">
          <View
            class={
              compact() ? "flex-col" : "flex-col border border-cyan-700 rounded-lg px-6 py-4 gap-4"
            }
            style={{ width: Math.min(68, Math.max(40, width() - 2)) * 8 }}
          >
            <View class="flex-row">
              <Text class={heading}>{"◆ YOAO"}</Text>
              <Text class="flex-1 font-semibold">
                {`  │  ${panel() === "alias" ? "编辑连接别名" : "管理终端登录"}`}
              </Text>
              <If when={panel() !== "alias"}>
                <Text class={accent}>{`步骤 ${step()} / ${usingKey() ? 2 : 3}`}</Text>
              </If>
            </View>
            <If when={panel() !== "alias" && !state().busy}>
              <View class="flex-row">
                <Button
                  class="hover:bg-cyan-950"
                  focusable={false}
                  accessibilityLabel="邮箱和密码登录"
                  selected={!usingKey()}
                  onPress={() => {
                    if (usingKey()) press("f2");
                  }}
                >
                  <Text class={!usingKey() ? `${selected} text-cyan-300` : muted}>
                    {!usingKey() ? " ● 邮箱密码 " : " ○ 邮箱密码 "}
                  </Text>
                </Button>
                <Text class={muted}>{"  "}</Text>
                <Button
                  class="hover:bg-cyan-950"
                  focusable={false}
                  accessibilityLabel="API Key 登录"
                  selected={usingKey()}
                  onPress={() => {
                    if (!usingKey()) press("f2");
                  }}
                >
                  <Text class={usingKey() ? `${selected} text-cyan-300` : muted}>
                    {usingKey() ? " ● API Key " : " ○ API Key "}
                  </Text>
                </Button>
              </View>
            </If>
            <If when={panel() === "alias"}>
              {field("连接别名", client.chosen?.alias ?? "", "保存")}
            </If>
            <If when={panel() !== "alias"}>
              <If when={panel() !== "address" || !!state().busy}>
                <View class="flex-col">
                  <Text class={muted} style={{ numberOfLines: 2 }}>{`服务器：${state().url}`}</Text>
                  <If when={panel() === "secret" && !usingKey()}>
                    <Text
                      class={muted}
                      style={{ numberOfLines: 1 }}
                    >{`账号：${state().email}`}</Text>
                  </If>
                </View>
              </If>
              <If when={!state().busy}>
                <View class="flex-col">
                  <If when={panel() === "address"}>
                    {field("服务器地址", client.url, "继续")}
                    <Text class={muted}>
                      {compact()
                        ? "远程用 HTTPS，本机可用 HTTP。"
                        : "填写平台根地址（无需 /api/v1）。远程使用 HTTPS，本机可用 HTTP。"}
                    </Text>
                  </If>
                  <If when={panel() === "email"}>{field("邮箱", client.email, "继续")}</If>
                  <If when={panel() === "secret" && !usingKey()}>
                    {field("密码", "", "登录", true)}
                  </If>
                  <If when={panel() === "secret" && usingKey()}>
                    {field("API Key", "", "登录", true)}
                  </If>
                </View>
              </If>
            </If>
            {feedback()}
            <If when={panel() !== "alias" && !state().busy}>
              <View class="flex-col">
                <View class="flex-row flex-wrap">
                  <Button
                    class="hover:bg-cyan-950"
                    focusable={false}
                    role="checkbox"
                    accessibilityState={{ checked: state().remember }}
                    disabled={!state().canToggleRemember}
                    accessibilityLabel="记住服务器"
                    onPress={() => press("f3")}
                  >
                    <Text>
                      <Text class={heading}>{state().canToggleRemember ? "F3 " : ""}</Text>
                      {`${state().remember ? "☑" : "☐"} 记住服务器   `}
                    </Text>
                  </Button>
                  <If
                    when={state().profiles.secure && state().remember}
                    else={<Text class={muted}>仅本次登录</Text>}
                  >
                    <Button
                      class="hover:bg-cyan-950"
                      focusable={false}
                      role="checkbox"
                      accessibilityState={{ checked: state().persist }}
                      accessibilityLabel="保持登录"
                      onPress={() => press("f4")}
                    >
                      <Text>
                        <Text class={heading}>{"F4 "}</Text>
                        {`${state().persist ? "☑" : "☐"} 保持登录`}
                      </Text>
                    </Button>
                  </If>
                </View>
                <Text class={muted}>
                  {state().profiles.secure && state().remember
                    ? "不保存密码。共享主机请勿保持登录。"
                    : "退出后需重新登录，不保存密码或密钥。"}
                </Text>
              </View>
            </If>
            {buttons(panelActions, true)}
          </View>
        </View>
      </If>
      <If when={showingBackdrop()}>
        <View class="flex-1 flex-row">
          {nav.body(() => ({ host: hostShort(), onServers: () => press("c") }))}
          <If when={!nav.drawer()}>
            <View class="flex-1 flex-col px-2">
              <If when={tabs().length > 0 && (panel() === "browse" || !!overlayPanel())}>
                <View class={compact() ? "flex-row flex-wrap" : "flex-row flex-wrap mb-4"}>
                  <Each of={tabs()} key="index">
                    {(tab) => (
                      <Button
                        class="hover:bg-cyan-950"
                        focusable={false}
                        accessibilityLabel={tab().label}
                        selected={tab().active}
                        onPress={() => press(tab().key)}
                      >
                        <Text class={tab().active ? `${selected} text-cyan-300` : muted}>
                          {` ${tab().key} ${tab().label} `}
                        </Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </If>
              <If when={!!blocked() && (panel() === "browse" || !!overlayPanel())}>
                <Text class={warning}>{` ▲ ${blocked()}`}</Text>
              </If>
              <If when={selectionCount() > 0}>
                <Text class={warning}>
                  {` ▲ 仅处理已勾选的 ${selectionCount()} 个任务，请核对后再确认`}
                </Text>
              </If>
              <If when={!!savedFile()}>
                <Text class="text-emerald-400">{` ✓ 已保存到运行终端程序的主机：${savedFile()}`}</Text>
              </If>
              <View class="flex-1 flex-col">
                <If
                  when={panel() === "search"}
                  else={
                    <View class="flex-col">
                      <View class="flex-row">
                        <Text class="flex-1 font-semibold" style={{ numberOfLines: 1 }}>
                          {` ${contextLine(page())}`}
                        </Text>
                        <If when={!!currentVisual() && !compact()}>
                          <Button
                            class="hover:bg-cyan-950"
                            focusable={false}
                            accessibilityLabel="切换图表显示"
                            onPress={toggleCharts}
                          >
                            <Text class={muted}>
                              {chartsCollapsed() ? " ▸ 图表(t) " : " ▾ 图表(t) "}
                            </Text>
                          </Button>
                        </If>
                        <Text class={accent}>{`${selectedRow()} `}</Text>
                      </View>
                      <If when={page()?.kind !== "confirm"}>
                        <View class="flex-row">{buttons(toolbar)}</View>
                      </If>
                    </View>
                  }
                >
                  {field(
                    searchField(client.screen)?.label ?? "搜索",
                    searchField(client.screen)?.value ?? "",
                    "搜索",
                  )}
                </If>
                <If when={panel() === "browse" || !!overlayPanel()}>
                  <ChartDeck
                    visual={currentVisual}
                    budget={budget}
                    width={width}
                    collapsed={chartsCollapsed}
                    activeIndex={chartIndex}
                    onToggle={toggleCharts}
                    onSelectChart={(idx) => chartIndex.set(idx)}
                  />
                </If>
                <View class="flex-1 flex-row">
                  <If when={!!page()}>
                    <RowTable
                      model={model}
                      selectedRow={() => page()?.row ?? 0}
                      visibleRows={visibleTableRows}
                      empty={() => page()?.empty ?? ""}
                      sortable={() =>
                        panel() === "browse" && commands().some(([key]) => key === "s")
                      }
                      disabled={() => !!overlayPanel()}
                      onSort={() => press("s")}
                      onRowPress={(row, clicks, mark) => {
                        nav.blur();
                        void client.pressRow(row, clicks, mark);
                      }}
                      onWheel={wheel}
                    />
                  </If>
                  <If when={split()}>
                    <View
                      class="flex-col border-l border-border px-2"
                      style={{ width: inspectorWidth * 8 }}
                    >
                      <View class="flex-row mb-4">
                        <Text class={`${heading} flex-1`} style={{ numberOfLines: 1 }}>
                          {` ${selectedHeading() || "所选记录"}`}
                        </Text>
                        <If when={!!selectedVisual()?.badge}>
                          <Text class={toneText(selectedVisual()?.badge?.tone)}>
                            {`${selectedVisual()?.badge?.glyph} ${selectedVisual()?.badge?.label} `}
                          </Text>
                        </If>
                        <If when={panel() === "browse"}>{buttons(() => [["i", "展开"]], true)}</If>
                      </View>
                      <InspectorVisual visual={selectedVisual} panelWidth={inspectorWidth - 2} />
                      <Each of={preview()} key="index">
                        {(fact) => (
                          <View class="flex-col">
                            <If when={fact().showGroup}>
                              <Text class={`${muted} font-semibold`} style={{ numberOfLines: 1 }}>
                                {` ─ ${plain(fact().group ?? "")}`}
                              </Text>
                            </If>
                            <Text class={accent} style={{ numberOfLines: 1 }}>
                              {` ${plain(fact().label)}`}
                            </Text>
                            <Text style={{ numberOfLines: 2 }}>{` ${plain(fact().value)}`}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
                <If
                  when={
                    !split() && !!page()?.items.length && (panel() === "browse" || !!overlayPanel())
                  }
                >
                  <Button
                    class="flex-row hover:bg-cyan-950"
                    focusable={false}
                    accessibilityLabel="展开完整字段"
                    onPress={() => press("i")}
                  >
                    <Text class={heading}>{" i 详情 "}</Text>
                    <If when={!!selectedVisual()?.badge}>
                      <Text class={toneText(selectedVisual()?.badge?.tone)}>
                        {`${selectedVisual()?.badge?.glyph} ${selectedVisual()?.badge?.label} · `}
                      </Text>
                    </If>
                    <Text class="flex-1" style={{ numberOfLines: 1 }}>
                      {preview()
                        .map((f) =>
                          plain(
                            compact() && cellWidth(f.label + f.value) + 14 > width()
                              ? f.value
                              : `${f.label} ${f.value}`,
                          ),
                        )
                        .join("  ·  ")}
                    </Text>
                  </Button>
                </If>
              </View>
            </View>
          </If>
        </View>
      </If>
      <If when={!!overlayPanel() && overlayPanel() !== "prompt"}>
        <Dialog
          open={true}
          animation="none"
          closeOnEscape={false}
          closeOnBackdropPress={true}
          autoFocus={false}
          accessibilityLabel={
            overlayPanel() === "options"
              ? plain(state().picker?.menu.title ?? "选项")
              : overlayPanel() === "info"
                ? state().help
                  ? "快捷键与命令"
                  : "完整字段与明细"
                : "连接管理"
          }
          onOpenChange={({ open, reason }) => {
            if (!open && reason === "backdropPress" && !state().busy) press("escape");
          }}
          class="w-full items-center bg-transparent"
          style={{ paddingTop: 32 }}
        >
          <If when={overlayPanel() === "options"}>
            <View
              class="flex-col bg-background border border-cyan-700 rounded-lg px-4 py-4 gap-4"
              style={{ width: Math.min(76, Math.max(40, viewport() - 6)) * 8 }}
              onWheel={wheel}
            >
              <View class="flex-row">
                <Text class={`${heading} flex-1`} style={{ numberOfLines: 1 }}>
                  {plain(state().picker?.menu.title ?? "")}
                </Text>
                <Text class={muted}>
                  {`${(state().picker?.row ?? 0) + 1} / ${state().picker?.menu.items.length ?? 0}`}
                </Text>
              </View>
              <View class="flex-col">
                <Each of={options()} key="index">
                  {(option) => (
                    <Button
                      class="hover:bg-cyan-950"
                      focusable={false}
                      disabled={!!state().busy}
                      accessibilityLabel={option().label}
                      selected={option().selected}
                      onPress={() => {
                        void client.pressOption(option().row);
                      }}
                    >
                      <View class={option().selected ? `flex-row ${selected}` : "flex-row"}>
                        <Text class={option().selected ? heading : muted}>
                          {option().selected ? " ▎ " : "   "}
                        </Text>
                        <Text
                          class={option().selected ? "flex-1 font-semibold" : "flex-1"}
                          style={{ numberOfLines: option().selected ? undefined : 1 }}
                        >
                          {option().label}
                        </Text>
                        <If when={!!option().hint && !compact() && viewport() >= 84}>
                          <Text class={muted} style={{ numberOfLines: 1 }}>
                            {`  ${truncateCells(option().hint, 24)}`}
                          </Text>
                        </If>
                      </View>
                    </Button>
                  )}
                </Each>
              </View>
              <If when={!!state().picker?.menu.items[state().picker?.row ?? 0]?.hint}>
                <Text class={accent} style={{ numberOfLines: 2 }}>
                  {` ${plain(state().picker?.menu.items[state().picker?.row ?? 0]?.hint ?? "")}`}
                </Text>
              </If>
              <View class="flex-row">{buttons(() => [["escape", "关闭"], ...paging()], true)}</View>
            </View>
          </If>
          <If when={overlayPanel() === "info"}>
            <View
              class="flex-col bg-background border border-cyan-700 rounded-lg px-4 py-4"
              style={{ width: Math.min(94, Math.max(42, viewport() - 6)) * 8 }}
              onWheel={wheel}
            >
              <View class="flex-row mb-4">
                <Text class={`${heading} flex-1`}>
                  {state().help
                    ? page()?.kind === "confirm"
                      ? "确认说明"
                      : "快捷键与命令 · 点击执行"
                    : "完整字段与明细"}
                </Text>
                <Text class={muted}>{`${info().range} 行`}</Text>
              </View>
              <Each of={info().visible} key="index">
                {(line) => (
                  <If
                    when={typeof line() === "string"}
                    else={buttons(() => line() as Action[], true, true)}
                  >
                    <Text class="px-2">{line() as string}</Text>
                  </If>
                )}
              </Each>
              <View class="flex-row mt-4">
                {buttons(() => [["escape", "关闭"], ...paging()], true)}
              </View>
            </View>
          </If>
          <If when={overlayPanel() === "servers" || overlayPanel() === "delete"}>
            <View
              class="flex-col bg-background border border-cyan-700 rounded-lg px-4 py-4 gap-4"
              style={{ width: Math.min(82, Math.max(42, viewport() - 6)) * 8 }}
              onWheel={wheel}
            >
              <View class="flex-row">
                <Text
                  class={`${heading} flex-1`}
                >{`连接管理 · ${state().profiles.items.length} 个已保存连接`}</Text>
                <Text class="text-emerald-400">{"● 已连接"}</Text>
              </View>
              <If when={panel() === "servers" && !state().busy}>
                <View class="flex-row">{buttons(panelActions, true)}</View>
              </If>
              <If when={state().connected && !state().currentId}>
                <Text class={accent}>{` 当前临时连接  ${state().url}  ·  ${identity()}`}</Text>
              </If>
              <If when={!connections().length}>
                <Text class={muted}>{" 尚无已保存的连接，按 a 新增服务器"}</Text>
              </If>
              <View class="flex-col">
                <Each of={connections()}>
                  {(item) => (
                    <Button
                      class="hover:bg-cyan-950"
                      focusable={false}
                      disabled={panel() !== "servers" || !!state().busy}
                      accessibilityLabel={item().text}
                      selected={item().active}
                      onPress={() => client.selectServer(item().row)}
                    >
                      <View class={item().active ? `flex-row ${selected}` : "flex-row"}>
                        <Text class={item().active ? heading : muted}>
                          {item().active ? " ▎ " : "   "}
                        </Text>
                        <Text
                          class={
                            item().isCurrent ? "text-emerald-400" : item().saved ? accent : muted
                          }
                        >
                          {item().isCurrent ? "● " : item().saved ? "◐ " : "○ "}
                        </Text>
                        <Text class="flex-1" style={{ numberOfLines: 1 }}>
                          {`${item().alias}  ·  ${item().account}`}
                        </Text>
                        <Text class={muted}>{` ${item().method} · ${item().status} `}</Text>
                      </View>
                    </Button>
                  )}
                </Each>
              </View>
              <If when={!!state().chosen}>
                <Text class={muted} style={{ numberOfLines: 1 }}>
                  {` ${state().chosen?.method === "key" ? "API Key" : "邮箱登录"}  ·  ${state().chosen?.url ?? ""}`}
                </Text>
              </If>
              <If when={panel() === "delete"}>
                <Text
                  class={warning}
                >{` ▲ 确认移除 ${state().chosen?.url} 的本地连接记录与凭据？`}</Text>
              </If>
            </View>
          </If>
        </Dialog>
      </If>
      <If when={overlayPanel() === "prompt"}>
        <Dialog
          open={true}
          animation="none"
          closeOnEscape={false}
          closeOnBackdropPress={true}
          autoFocus={true}
          accessibilityLabel={plain(state().prompt?.title ?? "输入")}
          onOpenChange={({ open, reason }) => {
            if (!open && reason === "backdropPress" && !state().busy) press("escape");
          }}
          class="w-full items-center bg-transparent"
          style={{ paddingTop: 32 }}
        >
          <View
            class="flex-col bg-background border border-cyan-700 rounded-lg px-4 py-4 gap-4"
            style={{ width: Math.min(72, Math.max(40, viewport() - 6)) * 8 }}
          >
            {field(plain(client.prompt?.title ?? ""), client.prompt?.initial ?? "", "确定")}
            <Text class={muted}>{plain(state().prompt?.hint ?? "")}</Text>
            {buttons(() => [["escape", "取消"]], true)}
          </View>
        </Dialog>
      </If>
      <If when={!signingIn()}>
        <View class={compact() ? "flex-col px-2" : "flex-col px-2 mt-4"}>
          {feedback()}
          <If
            when={state().submitting}
            else={
              <View class="flex-row">
                <View class="flex-1 flex-row">
                  <If
                    when={
                      !!state().busy ||
                      panel() === "delete" ||
                      (page()?.kind === "confirm" && panel() === "browse") ||
                      state().editingText
                    }
                  >
                    {buttons(panelActions, true)}
                  </If>
                  <If when={!state().busy && panel() === "browse" && page()?.kind !== "confirm"}>
                    <If
                      when={nav.active()}
                      else={
                        <View class={pagination().stacked ? "flex-1 flex-col" : "flex-1 flex-row"}>
                          <Text
                            class={pagination().stacked ? muted : `${muted} flex-1`}
                            style={{ numberOfLines: 1 }}
                          >
                            {pagination().text}
                          </Text>
                          {buttons(browseControls)}
                        </View>
                      }
                    >
                      {buttons(() => [["escape", "返回列表"]])}
                    </If>
                  </If>
                  <If
                    when={
                      !state().busy &&
                      (panel() === "options" || panel() === "info" || panel() === "servers")
                    }
                  >
                    <If when={panel() !== "servers"}>
                      {buttons(() => [["escape", "返回"]], true)}
                    </If>
                    {buttons(paging)}
                  </If>
                </View>
                <If when={canHelp()}>
                  <Button
                    class="hover:bg-cyan-950"
                    focusable={false}
                    accessibilityLabel="快捷键"
                    expanded={!!state().help}
                    onPress={showHelp}
                  >
                    <Text class={heading}>{state().help ? " 收起 (?) " : " 快捷键 (?) "}</Text>
                  </Button>
                </If>
              </View>
            }
          >
            <Text class={warning}>◌ 正在等待服务器回执，请勿重复提交</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

mount(App);
