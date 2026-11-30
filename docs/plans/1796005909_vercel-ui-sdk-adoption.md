# Introduce Vercel UI SDK to YOAO

## Status and scope

`apps/web` now uses React 19.2.9. No UI SDK package is installed. See the [React upgrade checks and limits](evidence/1796005909_vercel-ui-sdk-adoption/react-upgrade-run-ledger.md). The next decision is whether to run the single-route pilot. Wider adoption needs a separate review of its results.

[Vercel UI SDK](https://github.com/vercel-labs/ui) provides headless interaction behaviors. It does not replace YOAO's design tokens or provide AI chat components. The [published React adapter](https://registry.npmjs.org/@ui-sdk%2Freact/0.1.0-beta.20) requires React and React DOM `>=19`, accepts `@types/react >=19.2.10`, and peers with `@ui-sdk/core`. The adapter and core are both in beta.

## 1. Upgrade the Web runtime without changing controls

- Keep `react`, `react-dom`, and Recharts' [`react-is` peer](https://github.com/recharts/recharts#installation) at `19.2.9`. Upgrade `react-konva` to `19.2.7` in the same lockfile change. Its reconciler targets React 19.2; the old renderer uses the React 18 reconciler. The 19.2 line satisfies the SDK and fits YOAO's existing canvas bundle budget. The 19.3 renderer exceeded that budget. Keep the installed Konva, Dockview, Radix, router, and Vite versions.
- Use the React 19 type packages. Preserve the previous initial values of refs and the fact that a DOM ref can be `null` before mount or after unmount. Keep `createRoot`, `StrictMode`, and the existing JSX transform. Do not install `@ui-sdk/*` or change public component APIs in this step.
- Accept when a frozen pnpm install resolves one Web React runtime, the production Web build passes, a Recharts bar can be selected, and the real Konva canvas accepts an edit in Chromium. A jsdom test that mocks `react-konva` does not verify the reconciler.
- Roll back the Web manifest, lockfile, and React type changes together if the new renderer cannot preserve annotation behavior.

## 2. Pilot the image and video job tabs

After step 1 passes and the pilot is approved, change only the tab strip and panels in [`AIPreAnnotateJobsPage.tsx`](../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx). Today `/ai-pre/jobs` uses `TabRow` buttons and conditionally mounts one panel. Other `TabRow` callers select form values or workbench tools rather than panels. Do not change the shared `TabRow` or the shared shadcn tabs to run this trial.

- [ ] Recheck published peers and release notes. Pin `@ui-sdk/react` and `@ui-sdk/core` to the same reviewed beta in `apps/web/package.json` and `pnpm-lock.yaml`. Import only [`@ui-sdk/react/tabs`](https://ui-sdk.dev/docs/react/components/tabs) in the lazy jobs route. No global provider, agent bridge, or new styling package.
- [ ] Use controlled `Tabs`, `TabsList`, `TabsTab`, and `TabsPanel`. The URL remains the sole owner of `image` or `video`. Preserve `project_id`, filters, pagination, deep links, and browser history. Use manual activation: arrows move focus; Enter, Space, or a click selects. Moving focus alone must not navigate, mount a panel, or fetch its data.
- [ ] Extend [the existing route test](../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.test.tsx). In an isolated browser, open a filtered image deep link, switch to video by keyboard, go Back, and reload. Check the selected tab, accessible panel name, visible rows, retained query parameters, and requests for the active panel only. Check focus visibility in both themes using existing semantic tokens.
- [ ] Compare the production build with the React-only build. No SDK code should load on the login route. Record the jobs-route transfer delta, run `pnpm --filter web size` and `pnpm --filter web lint:css-tokens`, and review the interaction before merging.

## 3. Decide whether to expand

Compare the pilot with YOAO's [existing Radix tabs](../../apps/web/src/components/shadcn/ui/tabs.tsx). Keyboard navigation alone does not justify a second library if the installed tabs meet the same need. Keep the SDK only if the pilot identifies a reusable behavior worth the additional dependency and maintenance, without a focus, routing, or bundle regression.

If accepted, name the next control and its acceptance test before migrating it. Keep SDK imports inside the owning control and existing `components/ui` contracts at shared boundaries. Do not migrate dialogs, workbench shortcuts, canvas input, or enable agent-driven actions as part of the tabs decision. If the pilot fails, revert the jobs-route and SDK dependency change together. The independently verified React upgrade stays in place.
