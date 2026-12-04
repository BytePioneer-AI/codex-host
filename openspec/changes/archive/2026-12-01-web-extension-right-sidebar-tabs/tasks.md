# Tasks

- [x] 1. Create OpenSpec proposal, design, delta spec, and task list for `web-extension-right-sidebar-tabs`
- [x] 2. Extend `WebExtensionApi` in `packages/shared-contracts/src/web-native-extensions.ts` with optional `rightSidebar` contract types and rebuild `packages/shared-contracts`
- [x] 3. Add minimal `sidebar.right.strip.action` list slot and `SidebarRightController.closeTabsOfKind` in `apps/web-ui/packages/client/ui-sidebar-right`
- [x] 4. Implement `right-sidebar.tsx` bridge and styling in `apps/web-ui/packages/client/ui-codexhost/src/client/native-extensions/` and wire it into `api.ts`
- [x] 5. Add focused unit tests covering namespace isolation, icon URL validation, lifecycle (`registerTab`/`openTab`/`toggleTab`/`setTitle`/`close`/`disposeAll`), error isolation, and stale persisted tab fallback
- [x] 6. Validate builds, focused unit tests, and `openspec validate web-extension-right-sidebar-tabs`
- [x] 7. Run isolated Web verification with a temporary test extension and capture sanitized desktop (light/dark) and mobile screenshots
