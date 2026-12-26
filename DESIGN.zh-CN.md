# Ramulus 产品设计

[English](DESIGN.md) · [架构](ARCHITECTURE.zh-CN.md) · [文档](docs/zh-CN/index.md)

## 产品意图

以原生方式接入外部 Agent，编排它们，并在同一处管理和使用它们。[产品概览](docs/zh-CN/product/overview.md)

## 视觉语言与质感

Ramulus 是陪伴日常创作与工程协作的工作伙伴，而不是冰冷的工具控制台。界面以**大圆角亲和力**为骨架，追求**优美、优雅、有意思**的整体气质——柔和舒展而不显得幼稚，从容克制而不流于冷淡，在细腻的质感与恰到好处的巧思中让高频使用成为一种愉悦的体验。

### 舒展同心的大圆角几何

Desktop、Tablet 和 Phone 共享同一套形状语法（[base.css](packages/workbench-ui/src/styles/base.css)）：

- **交互控件采用胶囊形（`--radius-pill: 999px`）**：按钮、chip、pill、标签、分段切换、开关、滑块轨道、滚动条滑块与单行输入框。
- **紧凑目标采用正圆形（`--radius-round: 50%`）**，适用于纯图标按钮、个人照片、滑块拇指、开关圆钮、状态点与紧凑标识。内置伙伴头像保留自然轮廓，自定义头像沿用用户选定的裁切样式。
- **容器采用舒展的同心圆角（`外圆角 = 内圆角 + 内边距`）**：嵌套层级彼此呼应、曲率自然包裹，消除生硬夹角与拥挤感。例如 Library、Plans、History、设置页与嵌入式浏览器中的分组列表卡片统一以 `--radius-card: 22px` 外壳搭配 `10px` 内距与 `--radius-nav: 12px` 内嵌图标块；向导选项卡片以 `--radius-control: 16px` 外框嵌套 `--radius-nav: 12px` 图标徽标。

| 角色 | Token | 圆角值 | 典型界面元素 |
| --- | --- | --- | --- |
| 内联标记 | `--radius-mark` | `8px` | 行内代码、代码块、紧凑徽标 |
| 导航与图标块 | `--radius-nav` | `12px` | 侧边栏条目、菜单项、标签页、活动记录行、列表图标块 |
| 紧凑容器 | `--radius-control` | `16px` | 导航栏图标项、多行输入框、向导选项卡、分组开关列表 |
| 浮层菜单 | `--radius-menu` | `18px` | 下拉菜单、新建菜单、弹出浮层 |
| 卡片与消息气泡 | `--radius-card`、`--radius-message` | `22px` | 分组列表卡片、事项聚落、提示条、用户消息气泡 |
| 核心焦点容器 | `--radius-composer`、`--radius-dialog` | `28px` | 对话输入框坞站、对话框、引导向导、抽屉与浮窗 |

响应式布局只调整触控热区、间距和信息密度，**绝不改变形状角色**。无论桌面大屏还是手机窄屏，胶囊始终是胶囊，大圆角容器始终保持柔和舒展的轮廓。

### 六套明暗配色与同心波纹切换

- **温润耐看的配色体系**：内置 `neutral`（默认纯净白底与曜石石墨）、`ramulus`（青瓷素白与深松玉绿）、`paper`（书页暖白与烘焙深咖）、`rose`（山茶柔白与暮梅深黑）、`iris`（雾岚薰紫与暮夜深靛）、`slate`（冷雾石板与极夜深蓝）六套明暗配色（[palettes.css](packages/workbench-ui/src/styles/palettes.css)）。每套配色均按 OKLCH 感知色阶严格校准表面层级（`--inset < --sidebar < --surface <= --raised`），在深色下以低饱和染灰与克制的细描边营造沉静耐看的层次，并配以清晰的品牌强调色（`--brand-accent`、`--button`、`--focus`）和语义状态色（`--status-running`、`--status-attention`、`--status-accepted`、`--status-error`）。
- **色点极性与当前外观严格一致**：账号浮层与设置页中的配色色点使用与背景层次匹配的视觉样本——浅色模式使用更明亮的色点，深色模式使用更深沉的色点；完整的设置页主题预览仍展示当前外观对应的语义强调色。
- **全界面语义色覆盖**：包括嵌入式浏览器工具栏、起始页磁贴、批注浮层与采集 HUD 在内的所有界面，全部基于 Workbench 语义 token 着色，不夹带脱离配色体系的硬编码蓝色或平台默认色。
- **自定义调色工作台（OKLCH 生成、单槽微调与分享码）**：在六套内置色板之外，用户可在「设置 › 外观」自由创作、保存（最多 24 套）、跨设备同步并分享个人主题（[custom-themes.ts](packages/workbench-ui/src/state/custom-themes.ts)、[CustomThemeStudio.tsx](packages/workbench-ui/src/settings/CustomThemeStudio.tsx)）。每套自定义主题以紧凑的明暗双端种子（`base` 底色基调、`accent` 强调色、`contrast` 对比度 `0–100`）在 OKLCH 空间实时派生全套语义 Token，默认保障表面单调层级（`inset < sidebar < surface <= raised`）与 WCAG AA/AAA 可读性；并可通过可折叠 `<Disclosure>` 展开 7 项核心槽位（主画布、侧栏导航、浮层卡片、主文字、边框线、强调色、用户气泡）手动微调，附带实时对比度体检与一键自动修正、明暗一键互补派生、`ramulus-theme:v1:...` 分享码导入导出，以及 Web/Mobile/Desktop 首帧零闪烁回填与原生窗口/托盘同步。
- **同心波纹主题切换**：切换配色或浅深外观时，新主题从被点击的控件中心以同心波纹在 `--motion-theme: 680ms` 内沿 `--ease-theme` 曲线舒缓铺展（[theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)）。过渡快照期间（`[data-theme-transition="radial"]`），浮层暂停模糊，氛围底布和照片保持可见。开启「减少动态效果」或使用 macOS 原生毛玻璃时，主题立即切换，避免旧页面透过新页面显现。

### 四层通透材质与景深架构

浅色和深色分别在本机保存透明度，macOS 新配置的窗框与主区在浅色下分别为 **50% 和 10%**，深色下为 **25% 和 5%**。其他客户端默认实色。「轻透」在宽布局使用上述组合，手机上为 25%。「跟随」让主区随窗框一起变化。新手引导用示例背景预览两层效果，只有主动选择后才会应用该背景。两项都为 `0%` 或系统开启「降低透明度」时使用实色。所有客户端的氛围底布默认为 `none`。macOS 透过原生磨砂显示真实桌面，可选晨雾极光、暮色丝绒、植物淡彩或暖亚麻。原生磨砂只叠加这些预设的淡色渐变，保留窗口背后的光影。Web/H5、Capacitor 以及 Windows 和 Linux 使用离线[氛围底布](packages/workbench-ui/src/state/ambient-backdrop.ts)，默认为纯色，也可选择色板柔雾、上述四种配色或本地照片。Windows 11 22H2 及更新版本还可以选择 Mica，这种不透明的系统材质会从桌面壁纸取色。窗口确认启用后，才显示系统材质。移除照片后恢复默认底布。所有平台都可以在「自定义」中选取一张不超过 12 MiB 的图片，保存在本机 IndexedDB。图片位于窗框和主区下方，在 macOS 上与系统磨砂桌面叠加。图片不透明度在 macOS 上默认为 70%，其他平台默认为 90%。模糊度默认为 20px，可在 0 至 40px 之间调节。两项设置都只保存在本机。照片会叠加 28% 的主题底色。Windows 和 Linux 在照片上使用更厚的主区底色，并在深色模式下将无需实时滤镜的照片的调暗与着色合并成一层 48% 的主题底色。模糊仅作用于照片，滚动内容不参与采样。四层材质均定义在 [base.css](packages/workbench-ui/src/styles/base.css)。

| 层级 | 对应界面 | 核心 Token | 材质策略 |
| --- | --- | --- | --- |
| **第 1 层 · 窗口框架** | 应用外壳、目的地导航栏、侧边栏、标题栏 | `--glass-chrome`、`--glass-sheen`、`--glass-divider`、`--chrome-glass`、`--chrome-well`、`--chrome-selection`、`--chrome-pill`、`--chrome-card`、`--chrome-accent-pill`、`--chrome-dot-ring` | 标题栏、导航栏、侧边栏和检查器共用一层底色。透明度为 `0%` 时窗框为实色。调高透明度时，底色按 `2t − t²` 缓出，搜索框、选中行和卡片随 `--chrome-glass` 一起变化。[macOS 主窗口](apps/desktop/src/main/index.ts) 使用始终活跃的原生 `popover` 毛玻璃，失焦时保持相同质感。滑块拉满时，浅色和深色分别保留 10% 和 16% 的主题底色。 |
| **第 2 层 · 主阅读舞台** | 主工作区窗格、对话线程、文件编辑器、设置正文及 Companion/History/Plans/Spec/Library 主舞台 | `--stage-tl`、`--stage-tl-curve`、`--stage-opacity`、`--stage-fill`、`--stage-border`、`--stage-shadow`、`--stage-scale`、`--glass-composer` | 每个圆角窗格只绘制一道边框和一层固定的阅读底色，窗框设为实色时也能单独透出背景。分屏间隙和圆角外侧沿用窗框底色。「跟随」模式（`stageGlass: null`）取总透明度的 55%，对齐到 5% 档位。设置 › 外观支持浅色和深色各自覆盖（`0–100%`），预览复用实际底色。macOS 上主区滑块拉满时分别保留 20% 和 30% 的底色。有背景透出时，选中标签、新建 Agent 标志、工作区选择器、输入框和工具条跟随主区底色。输入框的底色比控件更浓，工具条从输入框下边缘开始绘制。半透明主区切页时立即隐藏旧页面，避免文字重叠。对话边缘使用 `mask-image` 渐隐，输入框保留较浓底色，终端保持实底。手机上的总透明度滑块控制整个底布，包括分屏的两个窗格。切回宽屏后恢复独立的主区设置。桌面和平板可通过头像菜单或设置 › 外观独立缩放主区（`75%–150%`）。 |
| **第 3 层 · 磨砂滑出抽屉** | 平板/紧凑模式导航抽屉、悬停 Peek 侧边栏、Browser/Computer 侧抽屉 | `--glass-sheet`、`--glass-sheen-sheet`、`--glass-blur-sheet`、`--glass-highlight`、`--overlay-stage-lift` | 使用半透明遮罩，遮罩本身不模糊。抽屉仅在展开时启用背景模糊，拖动时改用实色 `--raised`。主区半透明时，`--overlay-stage-lift` 增加抽屉底色浓度，避免两层文字重叠。 |
| **第 4 层 · 悬浮玻璃浮层** | 菜单、弹出浮层、轻提示、回底按钮、浏览器/电脑/图谱 HUD、弹窗与向导、设置详情与底部抽屉、移动端顶部胶囊与底部导航 | `--glass-pop`、`--glass-bnav`、`--glass-dialog`、`--glass-sheen-pop`、`--glass-blur`、`--glass-tip-blur`、`--glass-highlight`、`--glass-border`、`--overlay-stage-lift` | 密集表单和弹窗的底色最浓，菜单次之，移动端浮动导航保留更多透色。调整透明度时只改变底色和高光，保持模糊半径稳定。重复列表行、隐藏元素和缩放画布子节点不启用背景模糊。 |

卡片和行内面板分别使用 `--stage-card` 和 `--stage-panel`，按钮、输入框与小胶囊使用 `--control-fill`，均无需单独模糊背景。新建草稿、回复和行内编辑共用同一种输入底色。用户消息与 Companion 气泡随主区透明度变化，并保留各自的主题色。抽屉、菜单和移动端导航共用柔和的高光与主题色。内置氛围底布比自选照片透出更多颜色。未选底布且不支持原生毛玻璃时，画布使用主题侧栏的实色。

首次打开页面时，若短暂等待后仍无内容，在窗格中显示与启动页呼吸节奏一致的 Ramulus 枝芽。开启「减少动态效果」时图标保持静止。已有内容在后台刷新时使用细进度条。页面一旦就绪即显示，无需等动画结束。

macOS 主窗口使用原生毛玻璃时，第 3、4 层不再叠加 CSS 背景模糊，避免浮层周围出现矩形暗块。菜单、抽屉和弹窗改用主题实色，主区和窗框继续透出桌面。

窗框和主区透明度都为 `0%` 或系统开启「降低透明度」时，窗框、主区和浮层恢复实色并关闭背景模糊。系统设置优先时，外观页会显示提示并保留已保存的值。工作台读取 `prefers-reduced-transparency: reduce` 和 iOS 15–17.3 原生 `UIAccessibility.isReduceTransparencyEnabled` 桥接（`[data-native-reduced-transparency="true"]`）。macOS 主窗口从创建时就支持透明合成，任一滑块大于零时启用毛玻璃，两者均为零或开启「降低透明度」时调用 `setVibrancy(null)` 关闭。

拖拽分割线或调整窗口尺寸时（`:root.is-shell-resizing`），浮层暂停模糊，窗框和主区的底色保持稳定。移动端弹出抽屉、弹窗或打开设置时，被遮挡的顶栏和底栏会暂停模糊。

### 排版、基础质感与动效规范

- **四角色字体体系与语义字阶**（[base.css](packages/workbench-ui/src/styles/base.css)、[typography.ts](packages/workbench-ui/src/state/typography.ts)）：
  - **四个正交字体角色**并全链路补齐跨平台中文回退（`PingFang SC`、`Hiragino Sans GB`、`Microsoft YaHei`、`Noto Sans CJK SC`）与终端 Nerd Font 图标回退：`--font-sans`（界面控件）、`--font-prose`（对话正文、Spec 与 Markdown 长文阅读）、`--font-mono`（行内代码、代码块、差异视图与代码编辑器）、`--font-terminal`（xterm.js 与 CLI 认证终端）。
  - **混合字体供给策略**：默认零额外开销的原生系统字体栈；按需懒加载 4 套离线开源可变字体（`Inter`、`Newsreader`、`JetBrains Mono`、`Fira Code`，经 `@fontsource-variable/*` 与 [font-loader.ts](packages/workbench-ui/src/state/font-loader.ts)）；支持读取本机已安装字体（`queryLocalFonts()`，桌面端仅对受信任主渲染帧放行，Web 端由用户按需触发）与带实时安装探测的安全自定义字体输入（[local-fonts.ts](packages/workbench-ui/src/state/local-fonts.ts)）。
  - **全端响应字阶与四级标准字重**：全站文本统一消费 `--text-micro`（`11px`）至 `--text-display`（`24px`）、`--text-body`（`var(--prose-size)`）、`--text-code`（`var(--mono-size)`）与 `--text-editor`（`var(--editor-font-size)`），并随五档 `--text-scale`（`compact 0.92` / `standard 1.0` / `comfortable 1.08` / `large 1.16` / `xlarge 1.25`）在桌面、平板与手机端一致缩放；字重严格收敛在 4 个标准档位（`--weight-regular` `400`、`--weight-medium` `500`、`--weight-semibold` `600`、`--weight-bold` `700`），避免中英混排出现发虚的伪加粗。
  - **从容的阅读节奏**：提供四档阅读列宽（`narrow 680px` / `standard 780px` / `wide 980px` / `full 100%`）、独立可调的正文与编辑器行高（`--prose-leading`、`--editor-line-height`）、相对 `--prose-size` 等比缩放的 Markdown 标题阶梯（`em`）、可切换的代码编程连字（`data-code-ligatures`）、设备本地抗锯齿模式（`data-font-smoothing`）、平衡换行标题（`text-wrap: balance`）、顺滑折行段落（`text-wrap: pretty`）、等宽对齐数字（`.num`）以及圆头圆角线性图标（`stroke-linecap: round; stroke-linejoin: round`）；对话流以右侧用户气泡、左侧纯粹 Agent 正文与收敛安静的活动记录清晰分层。
  - **独立字体排版工作台与新手引导**：提供独立的「设置 › 字体与排版」一级页面（[TypographyPage.tsx](packages/workbench-ui/src/settings/TypographyPage.tsx) 及第 3 层 `.set-sheet` 选字抽屉 [FontPickerSheet.tsx](packages/workbench-ui/src/settings/FontPickerSheet.tsx)），内置三场景实时预览工作台（对话与文档 / 编辑器与差异 / 终端与界面）、5 套一键排版风格（默认均衡、现代几何、舒展长文、紧凑工程、大字舒适）、清晰的跨端同步与本设备边界，并在新手引导中设立专属的「字体与阅读」步骤（[Onboarding.tsx](packages/workbench-ui/src/onboarding/Onboarding.tsx)）。
- **统一的基础细节收敛**：
  - **全局细胶囊滚动条**：全应用滚动区域统一使用 `8px` 细胶囊滑块（`--scrollbar-thumb`、`--scrollbar-thumb-hover`），彻底消除生硬的默认系统滚动条。
  - **语义焦点光环**：输入框、组合输入栏、数字步进器与可选卡片统一采用柔和的缓冲光环（`--focus-glow`、`--focus-glow-err`），键盘导航清晰可见且不刺眼。
  - **细描边折叠与下拉控件（严禁实心黑三角）**：所有折叠展开区统一使用共享 `<Disclosure>` 原语（[Disclosure.tsx](packages/workbench-ui/src/ui/Disclosure.tsx) / `.rm-disc`，提供 `pill`、`section`、`card` 三档形态）或可旋转细描边 `<Icon name="chev" />`，绝不使用浏览器默认 `<details>`/`<summary>` 黑三角或实心 Unicode 三角符号（`▸`、`▾`、`▶`、`▼`）。[base.css](packages/workbench-ui/src/styles/base.css) 全局清除 `:where(summary)` 原生标记，[rich.css](packages/workbench-ui/src/styles/rich.css) 为 Markdown `<details>` 提供主题自适应细描边箭头，确需使用的 `<select>` 必须采用带 `appearance: none` 与双线细描边箭头的 `select.input` 或 `.voice-select`。
  - **视口安全区约束与触控质感**：所有锚定浮层、右键菜单与导航栏提示均在真实安全区与软键盘避让区内自动翻转与裁边。全部 `:hover` 规则严格限定在 `@media (hover: hover) and (pointer: fine)` 中以杜绝触控悬停残留，配合四级 `:active` 按压缩放体系（`--press-scale-icon` / `pill` / `card` / `row`）、`≥ 44 × 44px` 粗指针触控热区、纯 GPU `translateY` 驱动的 `BottomSheet` 与匹配平台曲线的软键盘动效变量（`--kb-duration`、`--kb-ease`，见 [touch.css](packages/workbench-ui/src/styles/touch.css)）。
- **统一校准的动效 Token**：

| Token | 时长 / 曲线 | 用途 |
| --- | --- | --- |
| `--motion-feedback` | `120ms` | 悬停底色、按压缩放、开关滑动、焦点光环 |
| `--motion-surface` | `180ms` | 弹窗浮起、向导步骤切换、抽屉与面板落位 |
| `--motion-overlay` | `220ms` | 模态遮罩、滑出详情抽屉 |
| `--motion-theme` | `680ms` | 配色与深浅外观的同心波纹 View Transition |
| `--motion-activity` | `1100ms` | 运行态柔和呼吸节拍 |
| `--ease-standard` / `--ease-theme` / `--ease-expo` / `--ease-spring` | 三次贝塞尔曲线 | 标准落位、舒缓波纹切换、柔缓减速、轻快微弹 |

- **伙伴动态**在桌面端和平板竖屏时显示在对话顶部居中的胶囊里。平板横屏时，当前对话标签显示动态，并可打开同一菜单，留出完整的消息阅读区域。侧栏头像在思考时轻轻歪头，执行任务时点头。状态文字和角标保持稳定。打开菜单可以查看当前轮次或搜索对话。工作时，简短的公开进度或当前阶段替换名字，保持相同的字体、字号与字重。每次发布的进度立即显示为独立消息气泡，并保留在对话里。普通文字进度默认最多显示三行，可展开查看全文。答复和可交互内容保持完整。如果还在继续处理，三个点会在下方单独的气泡中重新开始跳动。短暂停顿只显示三个点。同一阶段持续两秒后，可以在旁边显示简短状态。状态提示不写入聊天记录。轮次结束或需要用户输入时，三个点消失。计划步骤点开查看。停止按钮留在输入区。非必要动效遵循 `prefers-reduced-motion`。
- **守住风格边界，避免漂移**：
  - 不把大圆角与胶囊控件拍扁或拉尖成冷硬的小圆角企业风方框、僵硬表格与尖锐网格。
  - 不退化成干瘪寡淡、毫无温度的灰白后台，也不引入浮夸的营销页套路、刺眼渐变、霓虹发光、突兀装饰字体、无意义徽章堆砌或干扰阅读的持续晃动动画。
  - 严禁裸露浏览器默认的 `<details>`/`<summary>` 实心黑三角、Unicode 实心三角字符（`▸`/`▾`/`▶`/`▼`）或未去原生的系统 `<select>` 黑三角箭头；折叠区统一走 `<Disclosure>`（`ui/Disclosure.tsx`）或旋转细描边 `<Icon name="chev" />`，下拉选择统一走 `select.input` / `.voice-select`（由 [Disclosure.test.tsx](packages/workbench-ui/src/ui/Disclosure.test.tsx) 自动回归门禁守护）。
  - 不脱离共享 Workbench token 为单个页面随意发明临时圆角、颜色或动效时长。

## 交互载体与引导流规范

每条产品流程都必须匹配与其认知复杂度相称的交互载体：**绝不把需要分步决策、选范围或配对引导的流程塞进丑陋堆叠的裸表单里，也绝不把高频单字段重命名过度包装成繁琐的多步向导。**

菜单首层围绕用户点开它时要做的事。直接推进当前任务、帮助做出必要选择或恢复工作的操作，才值得单独占一行。次要操作按用途归组，用具体名称标明入口。旁边已有同样的按钮时，只在布局遮住按钮的情况下补上菜单入口。第二行只放会影响判断的信息，例如操作将作用于另一个工作区，或会中断正在进行的任务。

### 交互载体选型矩阵

| 交互载体 | 共享原语 / 样式 | 适用场景 | 对应生产流程 |
| --- | --- | --- | --- |
| **分步引导向导（Guided Wizard）** | `.dlg.wiz` + [Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)（`WizardRail`、`WizardHead`、`WizardStep`、`WizardOptionCard`、`WizardToggleList`、`WizardFacts`、`WizardDone`、`WizardFooter`） | 需要分步做多个关联决策、新手启用、目录注册、设备配对/授权邀请、定时自动化编排等高认知流程，通过拆步降低出错与心理负担。 | Companion 创建向导（`CompanionCreateWizard.tsx`）、Companion 触发器与委派向导（`CompanionTriggerWizard.tsx`、`CompanionDelegationWizard.tsx`）、打开文件夹 / 添加工作区（`CreationDialogs.tsx`）、配对远程 Host（`HostConnections.tsx`）、创建设备配对邀请（`HostConnections.tsx`）、新建 / 编辑定时自动化（`plans-editor.tsx`）。 |
| **聚焦创建 / 可视化选择弹窗** | `.dlg.wiz` + `WizardOptionGroup` / `WizardDone` | 在 2–6 个具体领域对象或工作模式间选择、带格式引导的文件导入，或创建后紧接下一步核心动作的容器对象。 | 新建项目（创建完成后直接引导「添加工作区」，`CreationDialogs.tsx`）、把工作区移到其他项目（项目卡片单选，`CreationDialogs.tsx`）、Library MCP 传输方式与 Hook 触发时机卡片选择（`library.tsx`、`library-hooks.tsx`）、浏览器书签/Cookie 引导式导入（`BrowserDialogs.tsx`）。 |
| **侧滑详情抽屉（Slide-Over Sheet）** | `.set-sheet` | 在不丢失列表滚动位置、不打断浏览上下文的前提下，深入查看与配置复杂实体的各项属性。 | 设置 › Agents 执行器详情、Host 设备详情。 |
| **轻量单字段表单弹窗** | [form-dialog.tsx](packages/workbench-ui/src/ui/form-dialog.tsx)（`formDialog`） | 严格限定于 **1–2 个字段的原子编辑**，追求键盘直达与回车即保存的极致效率。 | 重命名项目 / 工作区 / Agent / 终端 / 文件（`actions.tsx`、`Right.tsx`、`FileView.tsx`）、新建文件/文件夹、复制文件、新建浏览器配置（`BrowserDialogs.tsx`）。 |
| **紧凑确认提醒（Confirm Alert）** | `.dlg.confirm`（`overlays.confirm`） | 破坏性、不可逆或涉及高权限升级的简短确认（`440px` 紧凑比例）。 | 删除空项目、吊销/移除 Host、完全权限模式确认、Hook 脚本执行审批、放弃未确认回执。 |

### 引导向导的结构与设计准则

1. **克制的弹窗眉题，清晰聚焦的步骤主问句**：`.dlg.wiz` 将弹窗顶部标题压轻为 `13px` 次要字阶，把视觉焦点让给每一步自身的 `WizardHead`（`19px` 半粗体明确问题 + 一行简洁说明）。
2. **可回跳的进度导轨**：`WizardRail` 用 `--brand-accent` 进度条清晰呈现当前位置与已完成步骤，允许用户一键回跳已填写步骤而保留既有输入。
3. **可视化选择优先于裸下拉框与复选框墙**：
   - 面对具体对象或互斥模式（Host、项目、工作区、MCP 传输方式、Hook 触发时机、漏跑策略等），优先使用带同心图标块、说明文字与实时元信息的 `WizardOptionCard`（单选支持方向键切换，多选带清晰勾选标识）。
   - 面对权限列表、中继开关或创建即启用选项，统一使用 `WizardToggleList` + `WizardToggleRow` 分组胶囊开关行，消除裸 `<input type="checkbox">` 堆叠。
   - 关联的次级运行参数（如执行器/模型/思考力度/权限模式，或 MCP 传输详细参数）收敛进 `WizardSection` 轻底卡片内，避免松散铺陈。
4. **诚实的 Host 权威与恢复态**：引导流完整保留 Host 事务与幂等回执语义。当注册或配对结果未知时，弹窗自动切换为清晰的待恢复视图（`WizardFacts` 展示原始请求标识 + 主操作核对原结果 + 需二次确认的放弃入口），绝不静默重发或掩盖未知结果。
5. **顺畅承接下一步的完成态**：创建空项目或注册新工作区成功后，在弹窗内平滑转入 `WizardDone`，直接给出下一步主操作（「添加工作区」或「新建 Agent」），不让用户落进关闭弹窗后的死胡同。

### 明确禁止的交互错位

- 禁止把多步设置、多 Host 工作区注册、远程配对、权限授权范围选择或定时自动化编排塞进通用 `formDialog`。
- 禁止用简陋的原生 `<select>` 下拉框承载 2–6 个语义明确的领域对象或核心工作模式选择（应使用 `WizardOptionCard` 或分段控件 `.seg` 让选项一目了然）。
- 禁止用未分组的原生复选框墙堆砌权限或范围选项（应使用 `WizardToggleList` 开关组或可勾选选项卡片）。
- 反之，禁止把高频单字段重命名或新建文件名输入包装成多步向导，拖慢日常操作节奏。

## 外壳与目的地

共享 React Workbench（[packages/workbench-ui](packages/workbench-ui)）定义了一套统一外壳：可选的固定 `54px` 宽目的地导航栏（单项 `46px`，可在新手引导、设置、账户菜单与 `⌘K` 中随时开关整条导航栏——隐藏后自动切换为顶部品牌切换菜单与右上角账户按钮——并按需定制其中显示的 Companion、各目的地入口与底部引导按钮）、目的地侧边栏、带标签页的分栏，以及右侧边栏。禁止为了较长文案或新语种加宽导航栏：内置语言应精简导航栏短文案（全称过长时通过 `DestDef.railLabel` 提供短文案，悬停提示、面包屑、命令面板与快捷键仍保留完整名称），未来其他语言或自定义 Companion 名称若仍超出固定宽度，一律由单行省略号截断并通过悬停提示展示全称。

| 目的地 | 模块 |
| --- | --- |
| 伙伴（Companion） | [destinations/companion.tsx](packages/workbench-ui/src/destinations/companion.tsx) |
| 工作台（Workbench） | [workbench/index.tsx](packages/workbench-ui/src/workbench/index.tsx) |
| 历史（History） | [destinations/history.tsx](packages/workbench-ui/src/destinations/history.tsx) |
| 计划（Plans） | [destinations/plans.tsx](packages/workbench-ui/src/destinations/plans.tsx) |
| Spec | [destinations/spec.tsx](packages/workbench-ui/src/destinations/spec.tsx) |
| 能力库（Library） | [destinations/library.tsx](packages/workbench-ui/src/destinations/library.tsx) |
| 电脑（Computer） | [destinations/computer/index.tsx](packages/workbench-ui/src/destinations/computer/index.tsx) |

默认伙伴名为 Ramulus。手机底栏的 Companion 标签先打开会话列表，即使只有一位伙伴也一样。置顶头像在前，最近会话在后。点头像或会话行进入聊天，顶部悬浮显示头像与名字。左上角的返回箭头回到原来的列表位置并保留搜索条件，右上角的分栏按钮打开详情面板。详情面板保留概览、事项和文件三个主标签，从概览进入工作区或记忆，再原路返回。详情页遵循打开偏好，空间充足时保留对话。关联的工作台会话可直接在伙伴旁边打开。设置页位于 [settings/](packages/workbench-ui/src/settings)，外壳与导航框架位于 [shell/](packages/workbench-ui/src/shell)，共享控件位于 [ui/](packages/workbench-ui/src/ui)。

## 客户端

Desktop、Mobile 和 Web/H5 挂载同一个共享 React Workbench。[客户端](docs/zh-CN/architecture/clients.md)

## 视觉素材

- Workbench token、四层通透体系与配色方案：[packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css)、[packages/workbench-ui/src/styles/palettes.css](packages/workbench-ui/src/styles/palettes.css)
- 共享引导向导原语：[packages/workbench-ui/src/ui/Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)
- 主题同心波纹切换控制器：[packages/workbench-ui/src/theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)
- 品牌素材：[design/assets/brand](design/assets/brand)
- Agent 与 provider 标志：[design/assets/agents](design/assets/agents)、[design/assets/providers](design/assets/providers)
- 文件类型图标：[design/assets/file-icons](design/assets/file-icons)
