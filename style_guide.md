# Kavla Style Guide

Kavla features a distinct "Neo-Brutalist" or "Pop" aesthetic characterized by high contrast, bold borders, hard shadows, vibrant accent colors, and playful animations.

---

## Design Philosophy

- **Bold & Playful**: Thick borders and hard shadows are signature elements.
- **High Contrast**: Primary UI elements are black and white, punctuated by vibrant accent colors.
- **Tactile**: Interactions should feel physical (buttons pressing down, tooltips moving).
- **Messy yet Structured**: Embrace the "messy middle" of analytics.

## Global Colors

- **Yellow**: `bg-yellow-300` / `#fde047` - SQL, Data Tools, Highlights.
- **Green**: `bg-green-100` / `#dcfce7` - Infinite Canvas badges.
- **Violet**: `bg-violet-300` / `#c4b5fd` - **Strictly** for Kavla Branding elements only.
- **Blue**: `bg-blue-100` / `#dbeafe` - Product headers (DataSource).
- **Pink**: `bg-pink-100` / `#fce7f3` - Product headers (Chart).
- **dbt coral**: `#FF694B` accent, `#FFD4CA` surface, `#FFF0EC` subtle surface, `#8A2516` text. Use for dbt tabs, macro headers, and macro calls in SQL; keep distinct from varchar orange. In SQL, `ref(...)` and `source(...)` links use the referenced canvas node’s existing color: yellow for SQL queries, blue for data sources (including seeds). Shared values live in `app/Dbt/dbtColors.ts`. Macro-to-SQL arrows remain black like other connectors.
- **Teal**: `bg-teal-100` - Knob headers, controls, SQL parameter highlights, and hints.
- **Menu Gray**: `bg-slate-200` / `#e2e8f0` - The official gray for menu hover, keyboard focus, and selected states, plus toolbar hover and style-panel selections.

---

## Canvas Style

**Context:** Tldraw shapes, `tldraw-sync-cloudflare/src`.
**Philosophy:** Content first. UI elements inside the canvas are "tools" and should be slightly more restrained than the marketing pages to avoid overwhelming the user's data.

### Containers (Shape Nodes)

Shapes on the canvas (like `DataSource`, `Chart`) use a solid container style:

- **Border**: `4px solid #000` (Thicker than web elements).
- **Radius**: `12px` (`borderRadius: 12`).
- **Shadow**: Generally **None** on the main container (the shape itself is the object).
- **Background**: White (`#fff`).

### Headers (Node Titles)

Nodes often have a distinct header bar:

- **Border**: `border-bottom: 4px solid #000`.
- **Spacing**: `padding: 8px 12px`.
- **Typography**: `font-weight: 800`, `uppercase`.
- **Colors**:
  - `DataSource`: `#dbeafe` (Blue 100)
  - `Chart`: `#fce7f3` (Pink 100)

### Internal UI (Buttons & Controls)

Buttons _inside_ nodes (e.g. "Edit", "OK") differ from Web buttons. They are "Quieter".

- **Default**: `border-2 border-black`, `shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)]` (Light/Transparent shadow).
- **Hover**: `shadow-[3px_3px_0px_0px_rgba(0,0,0,1)]` (Becomes solid black).
- **Active**: `translate-y-[1px]`.
- **Size**: Typically compact (`h-9`, `text-xs`).

**_Reference Implementation (React/Tailwind mix):_**

```tsx
const buttonBaseClass =
  "h-9 px-3 border-2 border-black text-black font-bold text-xs flex items-center justify-center gap-2 rounded cursor-pointer shadow-[2px_2px_0px_0px_rgba(0,0,0,0.2)] hover:shadow-[3px_3px_0px_0px_rgba(0,0,0,1)] transition-all active:translate-y-[1px]";
```

There is also a "just icons" mode. app/client/justIcons.tsx . If its enabled, we should not have any text for a UI element, just the icon.

### Dropdowns / Overlays

Menus, submenus, and tool panels stay minimal:

- **Background**: White (`#fff`) with a `2px solid #000` outer border.
- **Shadow**: None. Reserve drop shadows for modals.
- **Highlight**: Menu Gray (`#e2e8f0`) for hover, keyboard focus, and selected menu items, with black text/icons. Selected items keep their highlight on hover.
- **Focus**: Menu items use the gray highlight rather than an additional black outline.
- **Controls**: No individual borders between menu items or tools.

### Modals

Modals use the hard shadow `boxShadow: "4px 4px 0px 0px rgba(0,0,0,1)"` and a `2px solid #000` border. Keep the backdrop muted (`rgba(15, 23, 42, 0.32)`) so the canvas stays visible behind the dialog.

- **Dismissal**: Every modal must close on `Escape`. This applies to New, Save, Load, History, Sources, Assets, Agent settings, and any future modal. Do not rely on the close button alone.
- **Focus independent**: `Escape` must work even after focus moves outside the dialog (for example after clicking a non-focusable part of it). Use `useEscapeKey` from `app/util/useEscapeKey.ts` instead of a per-dialog `onKeyDown` handler.
- **Backdrop**: Clicking the backdrop closes the modal too. Do not close when the click started inside the dialog.
- **Nested views**: When a modal has an inner view (e.g. a source path browser or editor), the first `Escape` closes the inner view; the next closes the modal.
- **Busy state**: Block `Escape` while closing would lose work or corrupt state (`saving`, `restoring`, deleting). Otherwise keep it enabled.
- **Canvas isolation**: The modal's `Escape` handler should stop the event so the canvas does not also process it (deselect shapes, cancel tools, etc.). `useEscapeKey` handles this.

---

### Chart Style (ECharts)

Charts use a specific "Hard" Neo-Brutalism subset:

- **Palette**: 500-weight vibrant colors.
  - Primary: Violet (`#8b5cf6`)
  - Secondary: Pink (`#ec4899`), Blue (`#3b82f6`), Yellow (`#eab308`), Green (`#22c55e`)
- **Axes**:
  - Thick black lines (3px).
  - No background grid (clean).
  - Bold `Inter` font for labels.
- **Data Series**:
  - **Scatter**: Large symbols (10px) with **2px black border**.
  - **Line/Area**: Thick lines (4px), symbols with **2px black border**. No shadow on the line itself.
  - **Bar**: **No border**, solid bold color.
- **Tooltip**:
  - White card, 2px black border.
  - **Hard Shadow**: `4px 4px 0px 0px rgba(0,0,0,1)`.
