# AIGENCY — Warm Graphite Dashboard Redesign

## Objective
Redesign Aigency's existing CRM dashboard with the *visual language* of the Ardeno real-estate dashboard reel: warm charcoal, slightly elevated gray cards, high-contrast white text, vivid burnt-orange actions and selective green/blue statuses. Improve readability and perceived polish **without changing the CRM's business logic**. The original video's palette is not a verified exact hex extraction; these are a design-ready adaptation.

## Source of truth / guardrails
- Keep the AIGENCY name and existing blue Y/star logo. The UI's main accent is burnt orange; reserve blue for the logo and information states.
- Preserve routes, authentication, permissions, backend, database, API contracts, business calculations, uploads and exports, data integrity, and current workflows. No placeholder numbers in production.
- Avoid copy-pasting the real-estate product's UI or labels; reuse its design principles only.
- No unwanted full redesign of seller/agent flows: adapt to the existing architecture and test each existing view.

## Color design system
| Semantic token | Hex | Use |
| --- | --- | --- |
| Page background | `#1A1D1B` | Canvas |
| Sidebar | `#252A26` | Navigation |
| Standard card | `#2C312D` | Main surfaces |
| Raised card / field | `#353B36` | Inset controls, modals |
| Hover | `#3B423C` | Interactive hover |
| Border | `#444C45` | Quiet separators |
| Main text | `#F3F5F2` | Titles, numeric KPIs |
| Secondary text | `#A9B0A7` | Labels, captions |
| CTA accent | `#F06A3D` | Primary action, selected nav |
| Accent foreground | `#181B19` | Button text on orange |
| Accent as text | `#FF9B78` | Short labels on dark panels |
| Success | `#7DD5A3` | Paid/qualified-positive states |
| Warning | `#F2C26F` | Needs attention |
| Error | `#FF8385` | Errors, declines |
| Info / brand blue | `#85B8FF` / `#76AAFF` | Info and logo tie-in |

Prefer orange for interaction/action, green for positive business outcomes, red for actual errors, blue for informational items. Never rely on color alone: pair each status with text and/or a distinct icon.

## Page anatomy
- Sidebar: 240–248px desktop, branded header, section labels, accessible icon+text links, selected navigation in orange, account at bottom. On small devices collapse or expose a compact horizontally scrollable navigation.
- Main top bar: location breadcrumb, page title, one-sentence subtitle, search, date range, country filter, assigned agent filter, primary CTA (e.g. `Ajouter un prospect`).
- Row 1 KPI cards: CA encaissé, nouveaux leads, RDV confirmés, taux de conversion. Include comparative time period and explicit time basis.
- Row 2: main performance timeline spanning 8/12 columns, with 4/12 pipeline funnel/status distribution panel. Label series and periods.
- Row 3: `À traiter aujourd'hui` tasks/alerts + `Performance des agents` + recent events.
- Row 4: leads/prospects table with advanced filtering; quick actions for follow-ups, objections and appointments.
- Provide loading skeletons, actionable empty states, network-error states and stable layouts while fetching.

## Role-specific data views
**Admin**: source/country/agent results, appointment volumes, paid revenue, commission liabilities, quality/aging indicators, overdue follow-ups. Control visibility by permissions.
**Setter**: assigned leads, calls, qualified conversations, meetings scheduled, follow-up due, objection notes and progression.
**Seller**: scheduled calls, opportunities, proposals, won/lost pipeline, paid revenue attribution and commissions where eligible.

Do not mix `contract signed`, `invoiced`, and `cash collected`. The remuneration basis is **cash collected (CA encaissé)**. The exact formula/crediting logic should follow the current CRM specifications and handle refunds, partial payments and multi-currency correctly.

## Design specifications
- Grid: 12-column, gaps 16–20px. KPI cards typically 3 columns wide. Tablet cards 6 columns; mobile 12 columns.
- Radius: 18px cards, 11px controls, 999px badges. Keep borders thin and low contrast; do not put heavy shadows on every element.
- Spacing: 4/8/12/16/24/32/40px scale.
- Typography: Inter (fallback system-ui). Page titles 25–32px/700; card titles 14–16px/600; numeric metrics 24–32px/700; body 13–14px; secondary labels 12–13px; avoid below 12px for essential information.
- Charts: orange for calls/activity, green for conversion or collected revenue, blue for comparative informational series. Use light gray gridlines, readable ticks, and tooltips with precise units/periods.
- Table: sticky header if needed, zebra only if subtle, row hover, visible status labels, stable numeric alignment, filters, sorting, pagination, user feedback on update.
- Maintain WCAG 2.2 AA contrast where possible: at least 4.5:1 for ordinary text, 3:1 for large text and important UI component boundaries; visible keyboard focus; min 24×24 CSS px pointer targets where practicable (44×44 preferred for touch).

## Motion design
- On initial navigation and major view switches, reveal cards in reading order: `opacity 0→1`, `translateY 26px→0`, `scale 0.985→1`, `stagger 60ms`, duration `~750ms`, easing `expo.out`.
- Hover states: 150–180ms, no dramatic scale; pressed state fast. Tabs/sorting/loading transitions ~200–300ms.
- Avoid replaying card-entry animation on minor filter changes; avoid animated numbers that imply inaccurate transient values.
- Respect `prefers-reduced-motion`; animation is enhancement, not necessary for content visibility.

## Technical integration
1. Inspect current framework, CSS system, routes, component library, theme support, and API contracts before making changes.
2. Create semantic color/type/spacing tokens and shared primitives first. Use `aigency-theme.css` as a reference or integration layer; wrap target scope in `data-aigency-theme`.
3. Update navigation, layout and KPI card components, then charts, tables, forms and modal/dialog styling.
4. Add GSAP selectively if the stack allows it; otherwise use the stack's existing motion library. `aigency-motion.ts` is a small optional, framework-neutral helper.
5. Check 1440px, 1024px, 768px, 390px and 320px viewports; don't allow horizontal page overflow (tables may scroll internally).
6. Test keyboard, screen reader labels, color contrast, reduced-motion, data states, i18n (FR/CH/DE), timezone and currency formatting, empty/loading/error states.
7. Run regression tests on permissions, conversion formulas, revenue attribution and user flows. Deploy incrementally and maintain rollback capability.

## Done means
- All existing functional behavior preserved; visual changes are cohesive across all role views.
- KPI labels and time windows are understandable and values match current source data.
- No inaccessible orange-on-white or white-on-orange small text; orange buttons use near-black label text.
- Loading/empty/error states designed, keyboard navigability tested, and reduced-motion honored.
- Responsive sidebar/navigation, cards and tables work on desktop and mobile.

## Files
- `aigency-theme.css`: self-contained, scoped palette and reusable components.
- `aigency-motion.ts`: optional entrance animation (requires the `gsap` package).

**Important:** These files are a starter kit, not a drop-in conversion of a codebase we have not seen. Component class names and token integration must be mapped to the existing dashboard.
