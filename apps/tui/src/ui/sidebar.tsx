import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, Tree, type TreeEntry, type TreeRef } from "nsh/base";
import type { Client } from "../client.ts";
import { accent, heading, muted, selected } from "./table.ts";

const columns = 26;

export function sidebar(client: Client, model: () => Client["sidebar"], viewport: () => number) {
  const focused = signal(false);
  const collapsed = signal(false);
  const expanded = signal<string[]>(["work"]);
  const cursor = signal<string>();
  const wide = () => viewport() >= columns + 80;
  const active = computed(() => !!model() && focused());
  const docked = () => !!model() && wide() && !collapsed();
  const drawer = () => active() && !docked();
  const visible = () => docked() || drawer();
  const current = computed(() => model()?.current);
  let tree: TreeRef | undefined;
  let lastPage: string | undefined;

  effect(() => {
    const id = current();
    if (!id || id === lastPage) return;
    lastPage = id;
    const parents = untracked(model)?.ancestors ?? [];
    const open = untracked(expanded);
    if (parents.some((parent) => !open.includes(parent)))
      expanded.set([...new Set([...open, ...parents])]);
    cursor.set(id);
    if (untracked(visible)) tree?.revealItem(id);
  });
  effect(() => {
    if (!visible()) return;
    if (active()) {
      tree?.focus();
      const id = untracked(cursor);
      if (id) tree?.revealItem(id);
    } else {
      tree?.node.blur();
    }
  });

  function focus() {
    if (!model() || client.busy) return;
    focused.set(!focused());
  }
  function toggle() {
    if (!model() || client.busy) return;
    if (!wide() || drawer()) return focus();
    focused.set(false);
    collapsed.set(!collapsed());
  }
  function open(id: string) {
    if (client.busy || !model()?.actions.has(id)) return;
    tree?.node.blur();
    focused.set(false);
    void client.openNavigation(id);
  }
  function row(item: TreeEntry) {
    const here = () => current() === item.id;
    const pointed = () => active() && cursor() === item.id;
    const prefix = () => {
      const indent = "  ".repeat(item.depth);
      if (item.folder && pointed()) return ` ${indent}`;
      const marker = item.folder ? (expanded().includes(item.id) ? "▾" : "▸") : here() ? "●" : "·";
      const rail = here() ? "▎" : pointed() ? "›" : " ";
      return `${rail}${indent}${marker} `;
    };
    const rowClass = () =>
      here()
        ? `${selected} text-cyan-300`
        : pointed()
          ? "bg-muted/30 font-semibold"
          : item.folder
            ? "font-semibold"
            : "";
    return (
      <Text class={rowClass()} style={{ numberOfLines: 1 }}>
        <Text class={here() || pointed() ? heading : muted}>{prefix()}</Text>
        {item.label}
      </Text>
    );
  }
  function header() {
    return (
      <If when={!!model()}>
        <Button
          class="hover:bg-cyan-950"
          focusable={false}
          accessibilityLabel="切换导航侧栏"
          expanded={visible()}
          onPress={toggle}
        >
          <Text class={accent}>{visible() ? " 收起 " : " 导航 "}</Text>
        </Button>
      </If>
    );
  }
  function body(footerInfo?: () => { host: string; onServers: () => void }) {
    return (
      <If when={visible()}>
        <View
          class={drawer() ? "flex-1 flex-col" : "flex-col border-r border-border"}
          style={{ width: drawer() ? undefined : columns * 8 }}
        >
          <View class="flex-row px-2 mb-4">
            <Button
              class="flex-1 hover:bg-cyan-950"
              accessibilityLabel="切换导航与列表"
              focusable={false}
              onPress={focus}
            >
              <View class="flex-row">
                <Text class={active() ? `${heading} flex-1` : `${muted} flex-1`}>
                  {active() ? "● 导航已聚焦" : "工作区导航"}
                </Text>
                <Text class={active() ? accent : muted}>{active() ? "Tab 返" : "Tab"}</Text>
              </View>
            </Button>
          </View>
          <Tree
            class="flex-1"
            ref={(ref) => {
              tree = ref;
            }}
            accessibilityLabel="管理导航"
            items={model()?.items ?? []}
            selected={active() ? (cursor() ?? null) : null}
            itemClass="selected:text-cyan-300"
            expanded={expanded()}
            onExpandedChange={(e) => expanded.set(e.expanded)}
            onSelectedChange={(e) => cursor.set(e.selected)}
            onItemPress={({ id, clicks }) => {
              if (clicks >= 2) return;
              if (model()?.actions.has(id)) open(id);
              else focused.set(true);
            }}
            onAction={({ id }) => open(id)}
            renderItem={row}
          />
          <If when={!!footerInfo && !drawer()}>
            <View class="mt-4 px-2">
              <Button
                class="hover:bg-cyan-950"
                focusable={false}
                accessibilityLabel="连接管理"
                onPress={() => footerInfo?.().onServers()}
              >
                <Text style={{ numberOfLines: 1 }}>
                  <Text class="text-emerald-400">{"● "}</Text>
                  <Text class={muted}>{footerInfo?.().host ?? ""}</Text>
                </Text>
              </Button>
            </View>
          </If>
        </View>
      </If>
    );
  }
  return {
    header,
    body,
    active,
    drawer,
    docked,
    focus,
    toggle,
    blur: () => focused.set(false),
    width: (underHelp = false) =>
      viewport() - (docked() || (underHelp && wide() && !collapsed()) ? columns : 0),
  };
}
