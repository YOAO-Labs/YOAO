---
name: shadcn
description: Compose, add, or update the local shadcn components in apps/web. Use for component APIs, UI SDK behavior, and theme integration, not for the docs site.
user-invocable: false
---

# Local shadcn components

## Project source of truth

Read `apps/web/components.json` and the local component. The CLI previews the `new-york` registry for this React/Vite app. The registry does not define the app's interaction library.

- Owned primitives: `apps/web/src/components/shadcn/ui/` (`@/components/shadcn/ui`).
- Compatibility APIs: `apps/web/src/components/ui/`. Preserve adapters when callers rely on them; inspect the typed `Icon` and toast-store APIs before replacing them.
- Utilities: `@/lib/utils`. Runtime theme: `apps/web/src/styles/shadcn.css`.

Use native HTML when it provides the required semantics. For composite controls, import the installed UI SDK component entry through the local component. Compose SDK triggers with `render`. Preserve the accessible name, initial focus, controlled value, and first keyboard interaction. Use Sonner for notifications. Do not introduce another toast provider.

## Updating components

The root already provides the shadcn CLI. From `apps/web`, use `pnpm exec shadcn --help` and the applicable subcommand help to check the installed version's options. Use `info` when configuration discovery is needed, `docs <component>` for an uncertain upstream API, and `add <component> --dry-run` / `--diff` to inspect an update before applying it. Do not fetch `@latest` for every local edit.

Inspect upstream changes file by file. Keep local tokens, density, portal layers, focus treatment, and public behavior. Do not overwrite local adapters or add the registry's Radix dependencies. Use the [UI SDK skill](../ui-sdk/SKILL.md) for behavioral changes.

After adding code, inspect imports, required subcomponents, icons, dependencies, and theme integration. Follow [customization](customization.md) for this project's token mapping.

## Optional upstream references

Read only the relevant reference when local source does not answer the question. These are upstream examples, not additional project mandates: component availability, defaults, CLI options, and styling differ by version. The local implementation and project rules take precedence.

- [Forms](rules/forms.md), [composition](rules/composition.md), [Radix versus Base](rules/base-vs-radix.md): unfamiliar primitive composition.
- [Icons](rules/icons.md), [styling](rules/styling.md): upstream conventions; check local adapters/selectors first.
- [CLI](cli.md), [registries](registry.md), [MCP](mcp.md): requested registry/tooling work. Use installed CLI help before executing examples.

Run the token gate for styling changes and appropriate component/interaction checks. Do not apply this React skill to Vue/VitePress.
