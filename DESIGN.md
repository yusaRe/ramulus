# Ramulus product design

[简体中文](DESIGN.zh-CN.md) · [Architecture](ARCHITECTURE.md) · [Documentation](docs/en/index.md)

## Product intent

Connect external Agents natively, orchestrate them, and manage and use them in one place. [Product overview](docs/en/product/overview.md)

## Visual language and craft

Ramulus is a daily creative and engineering companion, not a cold control console. Its interface pairs a **generous-radius, approachable visual language** with **graceful composure and playful warmth** — soft without looking childish, calm without feeling sterile, and lively enough to make everyday work genuinely enjoyable.

### Generous concentric geometry

One shape language applies across Desktop, Tablet and Phone ([base.css](packages/workbench-ui/src/styles/base.css)):

- **Capsules for controls (`--radius-pill: 999px`)**: buttons, chips, pills, tags, segmented controls, switches, slider rails, scrollbar thumbs and single-line text fields.
- **True circles for compact targets (`--radius-round: 50%`)** suit icon buttons, profile photos, slider thumbs, switch knobs, status dots and compact marks. Built-in Companion portraits retain their natural outline. Custom portraits keep their chosen framing.
- **Generous concentric containers (`outer = inner + inset`)**: nested surfaces wrap one another with matching curvature so corners feel optically continuous rather than pinched or boxy. For example, grouped list cards across Library, Plans, History, Settings and Browser pair `--radius-card: 22px` outer containers with `10px` padding and `--radius-nav: 12px` inner icon tiles; wizard choice cards pair `--radius-control: 16px` frames with `--radius-nav: 12px` icon badges.

| Role | Token | Radius | Surfaces |
| --- | --- | --- | --- |
| Inline marks | `--radius-mark` | `8px` | Inline code, code blocks, compact badges |
| Navigation & tiles | `--radius-nav` | `12px` | Sidebar rows, menu items, tabs, activity rows, list icon tiles |
| Compact containers | `--radius-control` | `16px` | Rail items, multi-line fields, wizard option cards, grouped toggle lists |
| Floating menus | `--radius-menu` | `18px` | Dropdowns, creation menus, popovers |
| Cards and bubbles | `--radius-card`, `--radius-message` | `22px` | List cards, matter clusters, notices, user message bubbles |
| Primary focal surfaces | `--radius-composer`, `--radius-dialog` | `28px` | Conversation composer dock, dialogs, guided wizards, sheets |

Responsive layouts adjust hit target size, padding and density for touch and small screens, **never** the shape roles. Capsules stay capsules and generous containers stay softly rounded at every viewport size.

### Six curated palettes and radial theme transition

- **Grounded, human palettes**: Six curated light and dark palettes — `neutral` (default crisp white & obsidian graphite), `ramulus` (celadon-ivory & deep botanical pine), `paper` (archival parchment & warm espresso), `rose` (camellia-ivory & velvety obsidian-plum), `iris` (mist-lavender & twilight indigo) and `slate` (Nordic steel & midnight slate) ([palettes.css](packages/workbench-ui/src/styles/palettes.css)). Every palette follows a strict OKLCH surface elevation ladder (`--inset < --sidebar < --surface <= --raised`), restrained tinted-neutral chromas and architectural hairline borders in Dark mode, one clear brand accent (`--brand-accent`, `--button`, `--focus`), and calibrated semantic hues (`--status-running`, `--status-attention`, `--status-accepted`, `--status-error`).
- **Appearance-matched swatch polarity**: Palette dots in the account popover and Settings use lighter samples in Light mode and deeper samples in Dark mode, while the full Settings previews continue to show each palette's semantic accent for the selected appearance.
- **Full palette-adaptive coverage**: Every surface, including embedded Browser chrome, start page tiles, annotation popovers and capture HUDs, derives its colors from Workbench semantic tokens rather than hardcoded off-palette blues or platform defaults.
- **Custom Theme Studio (OKLCH generator, slot overrides & share codes)**: Beyond the six built-in palettes, users can author, save (up to 24), sync across devices, and share personal themes in Settings › Appearance ([custom-themes.ts](packages/workbench-ui/src/state/custom-themes.ts), [CustomThemeStudio.tsx](packages/workbench-ui/src/settings/CustomThemeStudio.tsx)). Each theme stores compact Light and Dark variants built from three perceptual OKLCH seeds (`base` tint, `accent`, `contrast` `0–100`) that procedurally derive all semantic tokens while guaranteeing monotonic elevation (`inset < sidebar < surface <= raised`) and WCAG AA/AAA readability, plus an optional collapsible `<Disclosure>` section for 7 per-slot overrides (`surface`, `sidebar`, `raised`, `text`, `border`, `accent`, `userMessage`) with live WCAG contrast auditing, one-click auto-fix, opposite-appearance synthesis, `ramulus-theme:v1:...` share codes, and zero-FOUC pre-first-paint boot restoration across Web, Mobile and Desktop.
- **Concentric radial View Transition**: Switching palette or appearance expands the new theme outward from the clicked control over `--motion-theme: 680ms` using `--ease-theme` ([theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)). During the radial snapshot (`[data-theme-transition="radial"]`), overlays pause their blur while the ambient backdrop and photo stay visible. With reduced motion or live macOS vibrancy, the theme changes immediately so the old page cannot show through the new one.

### Four-tier translucency and depth architecture

Translucency is device-local. Fresh macOS profiles use **50% frame / 10% reading stage** in Light and **25% / 5%** in Dark. Other clients start solid. Soft applies these pairs on wide layouts and 25% on phones. Auto keeps the stage tied to the frame. Onboarding previews both layers over a sample backdrop and only applies that backdrop when explicitly selected. Setting both values to `0%` or enabling reduced transparency restores solid surfaces. The default ambient backdrop is `none` on every client. On macOS this leaves the live desktop visible through the native material. Mist aurora, Dusk silk, Botanical and Warm linen add only their soft gradient colors over the native blur. Web/H5, Capacitor, Windows and Linux use an offline [Ambient Backdrop](packages/workbench-ui/src/state/ambient-backdrop.ts) with a solid canvas by default. Users can choose Palette mist, the same four presets or a local photo. Windows 11 22H2 and later also offer Mica, an opaque system material that picks up wallpaper colors. Only expose the system surface after the window has accepted it. Removing a photo restores the default. On all platforms, Photo stores one local image up to 12 MiB in IndexedDB. The image sits behind the frame and stage, over the live desktop on macOS. Opacity defaults to 70% on macOS and 90% elsewhere. Blur defaults to 20px and ranges from 0 to 40px. Both controls stay on the device. The photo has a 28% palette tint. Windows and Linux use a denser reading surface over arbitrary photos and combine dimming and tint into one 48% wash on dark photos without a live filter. Only the photo is blurred, so scrolling content stays out of the blur. [base.css](packages/workbench-ui/src/styles/base.css) defines four material tiers.

| Tier | Surfaces | Tokens | Behavior |
| --- | --- | --- | --- |
| **Tier 1 · Window chrome** | App frame, destination rail, sidebars, titlebar | `--glass-chrome`, `--glass-sheen`, `--glass-divider`, `--chrome-glass`, `--chrome-well`, `--chrome-selection`, `--chrome-pill`, `--chrome-card`, `--chrome-accent-pill`, `--chrome-dot-ring` | The title bar, rail, sidebars and inspector share one tint. At `0%` the frame is opaque. As translucency rises, the tint eases out along `2t − t²` and wells, selections and cards follow `--chrome-glass`. The [macOS main window](apps/desktop/src/main/index.ts) keeps native `popover` vibrancy active across focus changes. At maximum translucency the palette tint retains 10% opacity in Light and 16% in Dark. |
| **Tier 2 · Reading stage** | Primary panes, threads, editors, Settings body, Companion/History/Plans/Spec/Library stages | `--stage-tl`, `--stage-tl-curve`, `--stage-opacity`, `--stage-fill`, `--stage-border`, `--stage-shadow`, `--stage-scale`, `--glass-composer` | Each rounded pane has a single border and a stationary reading tint, even with opaque chrome. Split gutters and the space outside the corners use the window tint. In Auto mode (`stageGlass: null`) it follows 55% of master translucency, rounded to 5% steps. Settings › Appearance offers separate Light and Dark overrides (`0–100%`) and previews the same tints. At maximum stage translucency the macOS tint retains 20% opacity in Light and 30% in Dark. Over a backdrop, the selected tab, New Agent emblem, workspace picker, editor and tray follow the reading tint. The editor has a denser fill than its controls, and the tray starts at its bottom edge. A translucent stage hides the outgoing page immediately to prevent overlapping text. Threads fade at the edges with `mask-image`, the composer keeps a denser tint and terminals stay solid. On phones the main slider controls the canvas across both split panes. Desktop stage overrides resume on return to wider layouts. The Account menu and Settings › Appearance scale the desktop and tablet stage independently (`75%–150%`). |
| **Tier 3 · Frosted slide-over sheets** | Tablet/compact nav sheets, hover-peek sidebars, Browser/Computer side drawers | `--glass-sheet`, `--glass-sheen-sheet`, `--glass-blur-sheet`, `--glass-highlight`, `--overlay-stage-lift` | Sheets open over a tinted scrim with no scrim blur. Background blur applies only while a sheet is open. Dragging restores solid `--raised`. Over a translucent stage, `--overlay-stage-lift` increases the sheet tint to keep underlying text out of view. |
| **Tier 4 · Floating glass overlays** | Menus, popovers, toasts, jump pills, Browser/Computer/Graph HUDs, dialogs, Settings detail sheets, mobile topbar capsules & bottom dock | `--glass-pop`, `--glass-bnav`, `--glass-dialog`, `--glass-sheen-pop`, `--glass-blur`, `--glass-tip-blur`, `--glass-highlight`, `--glass-border`, `--overlay-stage-lift` | Dense forms and dialogs use the strongest tint, followed by menus and then the more translucent mobile navigation. Slider changes adjust tint and highlights while blur radii stay steady. Repeating rows, hidden elements and pan/zoom canvas children avoid background blur. |

Cards and inline panels use `--stage-card` and `--stage-panel`. Buttons, fields and small pills use `--control-fill`. New drafts, replies and inline edits use the same writing surface. User messages and Companion bubbles retain their palette colors as the reading tint changes. None of these needs its own blur pass. Sheets, menus and mobile navigation share a subtle highlight and a tint from the active palette. Built-in backdrops can show through more strongly than custom photos. With no backdrop selected, the canvas uses the solid palette sidebar color on clients without native vibrancy.

While an empty pane waits for a first visit, show the Ramulus branch with the launch breathing motion after a short delay. Reduced motion keeps the mark still. Keep the thin progress indicator for background refreshes over existing content. Never hold back a ready page to finish an animation.

With native vibrancy on the macOS main window, tiers 3 and 4 skip CSS backdrop blur to prevent dark rectangles around overlays. Menus, sheets and dialogs use solid palette colors while the frame and stage still reveal the desktop.

At 0% on both sliders or with reduced transparency, the frame, stage and overlays use solid colors and disable backdrop blur. Settings shows when the system overrides the saved values. Workbench reads `prefers-reduced-transparency: reduce` and the iOS 15–17.3 `UIAccessibility.isReduceTransparencyEnabled` bridge (`[data-native-reduced-transparency="true"]`). On macOS the main window supports transparency from creation. It enables vibrancy when either slider is above zero and disables it with `setVibrancy(null)` when both are zero or transparency is reduced.

While dragging a splitter or resizing a window (`:root.is-shell-resizing`), floating blurs pause and the frame and stage tints stay steady. On mobile, sheets, modals and Settings pause blurs on the bars they cover.

### Typography, chrome details and motion tokens

- **Four-role typography & semantic type scale** ([base.css](packages/workbench-ui/src/styles/base.css), [typography.ts](packages/workbench-ui/src/state/typography.ts)):
  - **Four orthogonal font roles** with cross-platform CJK (`PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei`, `Noto Sans CJK SC`) and optional Nerd Font symbol fallbacks: `--font-sans` (UI chrome), `--font-prose` (long-form conversation, Spec, Markdown reading), `--font-mono` (inline code, code blocks, diffs, source editors), and `--font-terminal` (xterm.js and auth PTY).
  - **Hybrid font delivery**: native OS stacks by default (`0 KB` overhead), four lazy-loaded offline variable fonts (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code` via `@fontsource-variable/*` + [font-loader.ts](packages/workbench-ui/src/state/font-loader.ts)), plus local system font enumeration (`queryLocalFonts()`, permitted strictly for the trusted main renderer in Desktop and opt-in on Chromium Web) and sanitized custom font-family input with live installation probing ([local-fonts.ts](packages/workbench-ui/src/state/local-fonts.ts)).
  - **Scalable semantic tokens & 4-tier weights**: every surface consumes `--text-micro` (`11px`) through `--text-display` (`24px`), `--text-body` (`var(--prose-size)`), `--text-code` (`var(--mono-size)`), and `--text-editor` (`var(--editor-font-size)`), all scaled smoothly by `--text-scale` (`compact 0.92` / `standard 1.0` / `comfortable 1.08` / `large 1.16` / `xlarge 1.25`) across Desktop, Tablet and Phone; font weights stay strictly within four canonical tiers (`--weight-regular` `400`, `--weight-medium` `500`, `--weight-semibold` `600`, `--weight-bold` `700`) so CJK and Latin faces never trigger blurry synthetic bolding.
  - **Graceful reading rhythm**: four reading measures (`narrow 680px` / `standard 780px` / `wide 980px` / `full 100%`), tunable prose & editor line heights (`--prose-leading`, `--editor-line-height`), proportional Markdown heading scale (`em`-relative to `--prose-size`), toggleable code ligatures (`data-code-ligatures`), device-local font smoothing (`data-font-smoothing`), balanced headings (`text-wrap: balance`), tidy paragraphs (`text-wrap: pretty`), tabular numerals (`.num`), rounded-cap stroke icons (`stroke-linecap: round; stroke-linejoin: round`) and clear conversation rhythm (user bubbles on the right, plain Agent prose on the left, bounded quiet activity rows).
  - **First-class Typography Studio & Onboarding**: dedicated Settings › Typography page ([TypographyPage.tsx](packages/workbench-ui/src/settings/TypographyPage.tsx), Tier-3 `.set-sheet` [FontPickerSheet.tsx](packages/workbench-ui/src/settings/FontPickerSheet.tsx)) with a live 3-scene preview studio (Threads & docs / Editor & Diff / Terminal & UI), 5 whole-experience style presets (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), Host-synced vs device-local separation, and a dedicated **Typography & Reading** step in Onboarding ([Onboarding.tsx](packages/workbench-ui/src/onboarding/Onboarding.tsx)).
- **Unified chrome details**:
  - **Thin pill scrollbars**: Global `8px` pill scrollbars (`--scrollbar-thumb`, `--scrollbar-thumb-hover`) replace harsh OS scrollbars across all scrollable lists, editors and panes.
  - **Semantic focus glows**: Cushioned rings (`--focus-glow`, `--focus-glow-err`) provide clear keyboard focus feedback on inputs, input wraps, numeric steppers and interactive cards.
  - **Outline disclosures and selects (never filled black triangles)**: Every collapsible disclosure uses the shared `<Disclosure>` primitive ([Disclosure.tsx](packages/workbench-ui/src/ui/Disclosure.tsx) / `.rm-disc` in `pill`, `section` and `card` variants) or a rotating thin-stroke `<Icon name="chev" />`, never browser-default `<details>`/`<summary>` markers or filled Unicode triangles (`▸`, `▾`, `▶`, `▼`). Global `:where(summary)` resets suppress native markers everywhere, Markdown `<details>` in [rich.css](packages/workbench-ui/src/styles/rich.css) draw a theme-aware outline chevron, and any necessary `<select>` uses `select.input` or `.voice-select` with `appearance: none` and a dual-stroke outline chevron.
  - **Viewport-clamped overlays & touch craft**: Anchored popovers, menus and rail tooltips clamp inside real safe-area + keyboard insets so controls never clip off-screen. All `:hover` rules stay gated inside `@media (hover: hover) and (pointer: fine)` to eliminate sticky hover on touch, paired with a 4-tier `:active` tactile press scale (`--press-scale-icon` / `pill` / `card` / `row`), `≥ 44 × 44px` coarse-pointer hit targets, GPU-composited `BottomSheet`s (`transform: translateY`), and platform-matched soft-keyboard motion tokens (`--kb-duration`, `--kb-ease`) in [touch.css](packages/workbench-ui/src/styles/touch.css).
- **Calibrated motion tokens**:

| Token | Duration / Curve | Use |
| --- | --- | --- |
| `--motion-feedback` | `120ms` | Hover washes, active press scales, switches, focus rings |
| `--motion-surface` | `180ms` | Dialog rise, wizard step entry, panel/sheet settle |
| `--motion-overlay` | `220ms` | Modal veils, slide-over sheets |
| `--motion-theme` | `680ms` | Radial View Transition for palette and appearance changes |
| `--motion-activity` | `1100ms` | Subtle running-state pulse |
| `--ease-standard` / `--ease-theme` / `--ease-expo` / `--ease-spring` | Cubic-bezier curves | Standard settles, unhurried radial theme sweeps, smooth decelerations, playful micro-bounces |

- **Companion activity** appears in a centered capsule on desktop and portrait tablets. On landscape tablets, the selected conversation tab shows activity and opens the same menu, leaving the transcript unobstructed. Sidebar portraits tilt while thinking and nod while working. Status text and badges stay still. Open the menu to inspect the current turn or search the conversation. While active, a short public update or phase replaces the name in the same type style. Each published update appears immediately in its own chat bubble and stays in the transcript. Show at most three lines of plain progress until the reader expands it. Keep answers and interactive content fully visible. While work continues, three dots start again in a separate bubble below it. Show only the dots during short pauses. After two seconds in the same phase a brief status can appear beside them. Keep this hint out of chat history. The dots disappear when the turn ends or the Companion needs input. Plan steps open on demand. Stop stays in the composer. Respect `prefers-reduced-motion` for all nonessential transitions.
- **Keep the identity pure**:
  - Do not sharpen generous corners into rigid enterprise boxes, flat tables or harsh grids.
  - Do not flatten the product into a cold, joyless gray shell, and do not import generic marketing-page clichés, loud gradients, neon glows, novelty display fonts, filler badges or restless loop animations.
  - Do not expose browser-default disclosure markers (`<details>`/`<summary>` black triangles), filled Unicode triangle glyphs (`▸`/`▾`/`▶`/`▼`), or unstyled OS `<select>` arrows; use `<Disclosure>` (`ui/Disclosure.tsx`), rotating outline `<Icon name="chev" />`, and `select.input` / `.voice-select` (enforced by [Disclosure.test.tsx](packages/workbench-ui/src/ui/Disclosure.test.tsx)).
  - Do not invent one-off radii, colors or timings outside the shared Workbench tokens.

## Interaction surfaces and guided flow grammar

Every user flow must choose the interaction surface that matches its cognitive weight. Never dump a multi-decision onboarding, scoping or pairing workflow into a raw stacked form, and never wrap a quick single-field rename in a multi-step wizard.

Keep the first level of a menu focused on the task at its trigger. Give an action a row when it directly advances that task, explains a necessary choice or helps the user recover. Keep secondary actions together under a specific label. When a nearby control already does the same job, offer the menu shortcut only where the layout hides that control. Use a second line for information that changes the decision, such as a different destination or the consequence of stopping active work.

### Surface selection matrix

| Surface | Shared primitive / class | When to use | Production examples |
| --- | --- | --- | --- |
| **Guided multi-step wizard** | `.dlg.wiz` + [Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx) (`WizardRail`, `WizardHead`, `WizardStep`, `WizardOptionCard`, `WizardToggleList`, `WizardFacts`, `WizardDone`, `WizardFooter`) | Multi-decision setup, onboarding, scoping, device pairing/invitation, or scheduled automation creation where ordering decisions reduces error and cognitive load. | Companion creation (`CompanionCreateWizard.tsx`), Companion trigger & delegation wizards (`CompanionTriggerWizard.tsx`, `CompanionDelegationWizard.tsx`), Open folder / Add Workspace (`CreationDialogs.tsx`), Pair remote Host (`HostConnections.tsx`), Create device invitation (`HostConnections.tsx`), Create / edit scheduled automation (`plans-editor.tsx`). |
| **Focused creation or visual choice dialog** | `.dlg.wiz` + `WizardOptionGroup` / `WizardDone` | Choosing among concrete domain objects or modes (2–6 meaningful choices), guided file import, or creating a container whose immediate next step matters. | New project with direct "Add Workspace" completion (`CreationDialogs.tsx`), Move Workspace visual project radio-cards (`CreationDialogs.tsx`), Library MCP transport & Hook timing cards (`library.tsx`, `library-hooks.tsx`), Browser cookie/bookmark import (`BrowserDialogs.tsx`). |
| **Slide-over detail sheet** | `.set-sheet` | Inspecting and configuring rich entity properties in context without losing list scroll position or interrupting navigation. | Settings › Agents executor detail, Host device details. |
| **Compact single-field form dialog** | [form-dialog.tsx](packages/workbench-ui/src/ui/form-dialog.tsx) (`formDialog`) | Strictly **1–2 field atomic edits** where immediate keyboard-first entry and Enter-to-submit matter most. | Rename Project / Workspace / Agent / Terminal / File (`actions.tsx`, `Right.tsx`, `FileView.tsx`), New file / folder, Duplicate file, Create Browser profile (`BrowserDialogs.tsx`). |
| **Compact confirmation alert** | `.dlg.confirm` (`overlays.confirm`) | Concise destructive, irreversible, or privilege-escalating decisions (`440px` alert proportions). | Delete Project, Revoke / Forget Host, Full-permission confirmation, Hook execution approval, Discard pending receipt. |

### Guided wizard anatomy and rules

1. **Understated dialog eyebrow, clear step headline**: `.dlg.wiz` renders the dialog title in quiet `13px` secondary type so each step's `WizardHead` (`19px` semibold question + one-line subtitle) serves as the unmistakable focal point.
2. **Clickable progress rail**: `WizardRail` shows progress with `--brand-accent` segments and lets users jump directly back to any already-reached step without losing entered state.
3. **Visual choices over dropdowns and checkbox walls**:
   - Use `WizardOptionCard` (single-select `radio` with keyboard arrow navigation, or multi-select `check`) with a concentric icon tile, title, short description and live metadata whenever choosing between meaningful modes, Hosts, Workspaces, Projects or trigger timings.
   - Use `WizardToggleList` + `WizardToggleRow` (bordered switch rows) instead of stacked raw `<input type="checkbox">` lists for permissions, relay routing or activation toggles.
   - Group related secondary controls (such as executor/model/effort/permission or MCP transport fields) inside `WizardSection` instead of leaving loose ungrouped fields.
4. **Honest Host authority and recovery states**: Guided flows preserve Host transaction and idempotency guarantees. When a registration or pairing response is lost, the dialog switches to a calm pending-recovery view (`WizardFacts` + `Check original result` / `Recover` + explicit `Discard` confirmation) instead of silently re-sending or hiding the original command ID.
5. **Helpful next-step completion**: When creating a container that users act on immediately (a new Project or a newly registered Workspace), transition into `WizardDone` with a direct primary CTA ("Add Workspace" or "New Agent") rather than closing into a dead end.

### Interaction anti-patterns to avoid

- Do not use `formDialog` for multi-step setup, multi-Host workspace registration, device pairing, permission scoping or automation scheduling.
- Do not render naked `<select>` dropdowns for choosing among concrete domain objects or 2–6 mutually exclusive workflow modes when visual `WizardOptionCard`s or segmented `.seg` controls make every choice self-explanatory at a glance.
- Do not render walls of unstyled checkboxes where grouped switch rows (`WizardToggleList`) or checkable option cards belong.
- Conversely, do not inflate a quick 1-field rename or filename prompt into a multi-step wizard.

## Shell and destinations

The shared React Workbench ([packages/workbench-ui](packages/workbench-ui)) defines one shell: an optional fixed `54px` destination rail (`46px` items, configurable in Onboarding, Settings, Avatar menu and `⌘K` — including showing/hiding the rail entirely with a compact header destination switcher & topbar avatar fallback, plus choosing whether Companion, destinations and the guide button appear inside it), a destination sidebar, split panes with tabs, and a right sidebar. Never widen the destination rail to fit verbose wording or new locales — keep built-in rail labels concise (using `DestDef.railLabel` when the full destination name is too wide, while keeping the full name in tooltips, breadcrumbs, command palette and shortcuts), and let single-line CSS ellipsis truncate any locale or custom Companion name that still exceeds the fixed width.

| Destination | Module |
| --- | --- |
| Companion | [destinations/companion.tsx](packages/workbench-ui/src/destinations/companion.tsx) |
| Workbench | [workbench/index.tsx](packages/workbench-ui/src/workbench/index.tsx) |
| History | [destinations/history.tsx](packages/workbench-ui/src/destinations/history.tsx) |
| Plans | [destinations/plans.tsx](packages/workbench-ui/src/destinations/plans.tsx) |
| Spec | [destinations/spec.tsx](packages/workbench-ui/src/destinations/spec.tsx) |
| Library | [destinations/library.tsx](packages/workbench-ui/src/destinations/library.tsx) |
| Computer | [destinations/computer/index.tsx](packages/workbench-ui/src/destinations/computer/index.tsx) |

The default Companion is named Ramulus. On phones, the Companion tab opens a conversation list, even with a single Companion. Pinned portraits come first, followed by recent conversations. Selecting a portrait or row opens Talk with a floating portrait and name. The upper-left arrow returns to the same list position and search, and the upper-right sidebar button opens the inspector. The inspector has three main tabs (`Overview`, `Work`, `Files`). Open Workspaces or Memory from Overview and return in place. Detail views follow the opening preference. Keep the conversation visible when space allows. Linked Workbench sessions can open beside the Companion without leaving this destination. Settings live under [settings/](packages/workbench-ui/src/settings), the shell under [shell/](packages/workbench-ui/src/shell) and shared controls under [ui/](packages/workbench-ui/src/ui).

## Clients

Desktop, Mobile and Web/H5 mount the same shared React Workbench. [Clients](docs/en/architecture/clients.md)

## Visual assets

- Workbench tokens, glass system and palettes: [packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css), [packages/workbench-ui/src/styles/palettes.css](packages/workbench-ui/src/styles/palettes.css)
- Shared guided wizard primitives: [packages/workbench-ui/src/ui/Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)
- Theme transition controller: [packages/workbench-ui/src/theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)
- Brand art: [design/assets/brand](design/assets/brand)
- Agent and provider logos: [design/assets/agents](design/assets/agents), [design/assets/providers](design/assets/providers)
- File-type icons: [design/assets/file-icons](design/assets/file-icons)
