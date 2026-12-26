# @ramulus/i18n

[简体中文](README.zh-CN.md)

[Trusted device management](../../docs/en/architecture/remote-device-access.md) — Trusted management uses the `management.*` keys. Simplified Chinese has its own catalog entries. Other catalogs share English defaults from `device-messages.ts` and can override them per locale.

Locale negotiation, lazy-loaded catalog runtime, ICU MessageFormat formatting, locale-aware formatting helpers, and static i18n governance for Ramulus across 10 mainstream global locales (`zh-CN`, `zh-TW`, `en`, `ja`, `ko`, `es`, `fr`, `de`, `pt-BR`, and `ru`). Built on `i18next`, `i18next-icu`, and `intl-messageformat`.

See [Internationalization architecture](../../docs/en/engineering/i18n.md) for cross-surface policies, Language Picker UX grammar, script-accurate CJK typography, and the canonical 10-language product glossary.

## Entry points: `@ramulus/i18n/runtime` vs `@ramulus/i18n`

- **`@ramulus/i18n/runtime` (`src/runtime.ts`)**: Zero-static-catalog runtime entry for production shells (Desktop, Mobile, Web/H5, Workbench, Host, CLI). Dynamically imports only the active locale chunk via `loadCatalog(locale)` so unused locale catalogs are never parsed at cold start.
- **`@ramulus/i18n` (`src/index.ts`)**: Lean test & type entry that statically registers the core `zh-CN` and `en` catalogs and exposes synchronous `createI18n()`, `catalogs`, and the lazy default `i18n` proxy without forcing Vitest workers to compile all 10 catalogs.
- **`@ramulus/i18n/all` (`src/all.ts`)**: Full 10-catalog synchronous entry exporting `allCatalogs` for full-catalog governance tests (`catalogs.test.ts`) and build/audit tooling.

### Lazy Vite chunking and zero-FOUC boot

Because `@ramulus/i18n/runtime` dynamically imports `./catalogs/<locale>.ts`, Vite splits all 10 catalogs into independent lazy chunks (`i18n-<locale>-*.js`). At boot, `resolveSavedLocale()` synchronously reads persisted Workbench preferences (`ramulus.workbench.v1` / `ramulus.workbench.remote.v1`, handling both Zustand's `{ state: { prefs: { locale } } }` wrapper and legacy `{ prefs }` shapes plus `"system"` negotiation) so `<html lang>` and `<link rel="modulepreload">` match before first paint, while the Web/PWA service worker warms the active `i18n-<locale>` chunk via `ramulus:prewarm` and caches switched locale chunks on demand for offline reuse.

## Locale negotiation, metadata, and preference model

- **Supported locales (`LOCALES` / `Locale`)**: `"zh-CN"`, `"zh-TW"`, `"en"`, `"ja"`, `"ko"`, `"es"`, `"fr"`, `"de"`, `"pt-BR"`, and `"ru"` (`DEFAULT_LOCALE = "en"`).
- **Locale metadata SSOT (`LOCALE_META` / `LOCALE_META_LIST` / `getLocaleMeta`)**: Provides each locale's native autonym, English exonym, compact trigger label, `dir` (`"ltr"`), `cjk` flag (`isCjkLocale`), `nameKey`, cross-language `searchAliases` (and aggregated `LANGUAGE_SEARCH_KEYWORDS`), and per-locale `fallbackChain` (`["zh-TW", "zh-CN", "en"]` for Traditional Chinese; `[locale, "en"]` for others).
- **User preference (`LOCALE_PREFERENCES` / `LocalePreference`)**: `"system" | Locale`, defaulting to `"system"` (`DEFAULT_LOCALE_PREFERENCE`).
- **Tag normalization & system detection**: `normalizeLanguageTag()` normalizes BCP-47 and POSIX locale tags (such as `zh_Hant_TW.UTF-8`, `zh_CN.UTF-8`, `en_US@euro`, ignoring `C`/`POSIX`). `matchLocaleTag()` disambiguates Traditional Chinese (`zh-TW`/`zh-HK`/`zh-MO`/`zh-Hant` -> `"zh-TW"`) from Simplified Chinese (`zh-CN`/`zh-SG`/`zh-Hans`/`zh` -> `"zh-CN"`) and maps `pt`/`pt-PT` to `"pt-BR"`. `getSystemLanguages()` reads `navigator.languages` / `navigator.language` in browsers/WebViews and `RAMULUS_LOCALE`, `LC_ALL`, `LC_MESSAGES`, `LANG` in Node environments.
- **Resolution helpers**:
  - `negotiateLocale(preferred, fallback)` maps ordered language tag lists to a concrete `Locale` (defaulting to `"en"` when unsupported).
  - `parseLocalePreferenceInput(raw)` parses loose URL/CLI/user inputs (`"auto"`, `"system"`, `"zh-hant"`, `"pt"`, `"JA_JP.UTF-8"`).
  - `resolveLocalePreference(pref, preferred, fallback)` resolves a `LocalePreference` into a concrete `Locale`.
  - `resolveSavedLocale(storageKey, preferred)` synchronously resolves the persisted Workbench locale preference without loading any catalog.
  - `negotiateAcceptLanguage(header, fallback)` parses HTTP `Accept-Language` headers respecting `q=` weights for Host human-facing HTTP and push responses.
- **Lazy catalog lifecycle**: `loadCatalog(locale)` (cached and single-flight deduplicated), `hasLoadedCatalog()`, `registerCatalog()`, `getLoadedCatalog()`, `createLazyI18n()` (with monotonic `switchSeq` race protection on rapid switches and per-locale `fallbackChain`), `createI18nAsync()`, `translate()`, and `translateLoaded()`.

## Pure formatting helpers and ICU plurals

Use the shared pure helpers exported from `@ramulus/i18n/runtime` instead of hardcoding locale punctuation or calling `.toLocaleString()` without an explicit resolved `Locale`:

| Helper | Purpose |
| --- | --- |
| `formatList(items, locale, options)` | Cached `Intl.ListFormat` list joining with explicit 10-locale fallbacks |
| `joinLocalizedClauses(parts, locale, separator)` | Locale-appropriate comma or semicolon joining (`zh-CN`/`zh-TW` full-width, `ja` ideographic comma, Latin `, ` / `; `) |
| `formatDateTime` / `formatDate` / `formatTime` | Explicit-locale date and time formatting (`Date` or epoch ms, safe invalid-date handling) |
| `formatNumber(value, locale, options)` | Explicit-locale numeric grouping and decimal formatting |
| `formatRelativeShort(ts, locale, now)` | Compact 10-locale relative timestamps (just now, minutes, hours, days) |
| `formatCountdown(ms, locale)` | 10-locale rate-limit and retry countdown durations |
| `compareLocale(a, b, locale, options)` | Locale-aware string collation for user-facing alphabetical sorting |

- **ICU MessageFormat & plurals**: Catalogs are flat key maps (`keySeparator: false`, `nsSeparator: false`). `translate()` runs a fast path for plain strings and simple `{var}` placeholders, and delegates plural/select/complex messages (English/European `one`/`other`, Russian Slavic 4-form `one`/`few`/`many`/`other`) to `i18next-icu` + `intl-messageformat`. Prose contractions in Latin catalogs use typographic apostrophe (`U+2019`) so ICU apostrophe escaping never swallows placeholders.

## Static governance tests

Automated test suites under `src/` enforce i18n and documentation invariants across the repository:

- **`src/catalogs.test.ts`**: Verifies exact key parity across all 10 catalogs, zero duplicate keys, valid ICU MessageFormat syntax and identical `{placeholder}` variables across all 10 locales, Russian 4-form Slavic plural and European plural coverage, zero leaked Han characters in non-CJK catalogs, `zh-CN` glossary hygiene, 10-locale negotiation & formatting helpers, and fixed `54px` destination rail width budgets across all 10 locales.
- **`src/no-hardcoded-han.test.ts`**: Scans production sources in `@ramulus/workbench-ui`, `@ramulus/agents`, `@ramulus/engine`, and `@ramulus/client` to prevent hardcoded Han characters outside comments and explicit multilingual search keyword tables.
- **`src/docs-i18n.test.ts`**: Enforces repository documentation bilingual parity (`en` + `zh-CN`), bidirectional cross-links, same-locale internal links, relative file/anchor integrity, and absence of stray CJK prose in English docs.
- **`src/i18n.test.ts`**: Covers feature-level catalog keys and ICU template formatting.

- Entries: `src/index.ts` (`@ramulus/i18n`), `src/runtime.ts` (`@ramulus/i18n/runtime`)
- Workspace dependencies: none

[Internationalization](../../docs/en/engineering/i18n.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
