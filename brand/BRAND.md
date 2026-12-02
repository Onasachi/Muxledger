# MuxLedger brand guide

Source of truth for the MuxLedger identity. Apply these rules to the docs
site, dashboard, README and any UI in this repo. Machine-readable values
live in `tokens.css` and `tokens.json`; logo files are in `logo/`.

Tagline (proposed): **One account. Every customer accounted for.**

## 1. Name

- Running text: **MuxLedger** (one word, capital M and L).
- Lowercase `muxledger` only in the wordmark, code, package names and URLs.
- Never "Mux Ledger", "MUXLEDGER" or "Mux".

## 2. Logo

The mark is an M in three separate parts on a 48-unit grid. The two stems
are the debit and credit columns; the chevron is deposits flowing into one
pooled account.

Geometry (viewBox `0 0 48 48`):

- Left stem: `rect x=5 y=8 w=8 h=32`
- Right stem: `rect x=35 y=8 w=8 h=32`
- Chevron: `polygon 15,8 24,22 33,8 33,20 24,34 15,20`

Files:

| File | Use |
|---|---|
| `logo/mark.svg` | Ink stems, green chevron. Light backgrounds. |
| `logo/mark-reversed.svg` | Paper stems, green chevron. Ink or Pine backgrounds. |
| `logo/mark-ink.svg` | One colour, Ink. On Mux Green, or single-colour print. |
| `logo/mark-paper.svg` | One colour, Paper. Single-colour on dark. |
| `logo/app-icon.svg` | Ink mark on a Mux Green rounded square. Avatars, app icon. |
| `logo/favicon.svg` | Reversed mark on an Ink square. |
| `logo/lockup-horizontal.svg` | Primary lockup, light backgrounds. |
| `logo/lockup-horizontal-reversed.svg` | Primary lockup, dark backgrounds. |

The lockup SVGs use live text in Space Grotesk 600. Load the font where
they are used inline, or convert the text to outlines before shipping them
as standalone images.

Lockup rules:

- Wordmark: Space Grotesk SemiBold (600), lowercase, letter-spacing -0.03em.
- Wordmark font size = 0.82 x mark height. Gap between mark and word = 0.29 x mark height.
- Clear space: two thirds of the mark's height on every side.
- Minimum size: mark 16px; horizontal lockup 96px wide (25mm in print). Below that use the mark alone.

Do not: recolor the stems, rotate, stretch, add shadows/gradients/glows or
rounded ends, close the gaps between the three parts, or use the
two-colour mark on Mux Green.

## 3. Color

| Token | Hex | Role |
|---|---|---|
| `ink` | `#0D1411` | Text, stems, dark surfaces |
| `pine` | `#0F3D2E` | Second dark surface: panels, code blocks, footers |
| `mux-green` | `#17B26A` | Chevron, primary action, credits |
| `amber` | `#F2A93B` | Pending, holds, needs attention |
| `paper` | `#F4F6F1` | Light ground, text on dark |
| `white` | `#FFFFFF` | Cards on Paper |
| `green-700` | `#0B7A47` | Green text and links on light |
| `slate` | `#4C5A53` | Secondary text on light |
| `mist` | `#9AA8A0` | Secondary text on dark |
| `mist-light` | `#C4D1C9` | Secondary text on Pine |
| `rule` | `#D5DCD2` | Borders, dividers, ledger lines |

Usage:

- Roughly 60% Paper, 22% Ink, 8% Pine, 8% Mux Green, 2% Amber. Swap Paper and Ink for dark layouts.
- Mux Green is for the chevron, one primary action per screen, and credits. Amber is only for pending/holds. Neither is decoration.
- Never Mux Green text on Paper or white text on Mux Green (about 2.5:1). Use `green-700` for green text on light, and Ink text on green.
- Calculated contrast: Ink on Paper 17.1, Mux Green on Ink 6.7, Ink on Mux Green 6.7, Green 700 on Paper 4.9, Amber on Ink 9.3, Paper on Pine 11.2.

## 4. Typography

| Role | Family | Weights |
|---|---|---|
| Display, headings, wordmark | Space Grotesk | 500, 600 |
| Body and UI | Inter | 400, 500, 600 |
| Amounts, addresses, IDs, code, labels | JetBrains Mono | 400, 500 |

Fallbacks: `system-ui, sans-serif` for the sans faces, `ui-monospace, monospace` for data.

Google Fonts:
`https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap`

Scale (size / line height / tracking, px):

| Style | Font | Spec |
|---|---|---|
| Display | Space Grotesk 600 | 72 / 76 / -0.03em |
| Heading 1 | Space Grotesk 600 | 40 / 44 / -0.02em |
| Heading 2 | Space Grotesk 500 | 24 / 30 / -0.01em |
| Body | Inter 400 | 16 / 26 / 0 |
| Small | Inter 500 | 14 / 20 / 0 |
| Data | JetBrains Mono 400 | 14 / 22 / 0 |
| Label | JetBrains Mono 400, uppercase | 12 / 16 / +0.08em |

Headlines are sentence case. Running text is 16px minimum.

## 5. Numbers

- Amounts, addresses and IDs are always JetBrains Mono.
- Right-align amounts in columns and always show the asset code (`250.00 USDC`).
- Sign every delta with `+` or `-`. Never rely on color alone.

## 6. Shape

- Flat rectangles divided by 1px `rule` lines, like ledger paper.
- Border radius 0 by default, 4px at most on controls. The app icon is the only rounded shape.
- No gradients, glows or drop shadows.

## 7. Voice

- Plain, exact, checkable. Write for the engineer who runs it.
- Say what it does and what it does not: "self-hosted", "you hold the keys", "we never hold funds".
- No "revolutionary", "seamless", "next-gen".

Fixed terms:

| Use | Not |
|---|---|
| pooled account | wallet |
| deposit address | sub-account |
| customer (the business's end user) | user, client |
| reconcile | sync |
