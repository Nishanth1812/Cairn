# Cairn brand guide

![Cairn banner](banner.png)

**Line:** Ask where it is. Get the lines, not the files.

## Idea

A cairn is a stack of stones placed on a ridge so the next traveller does not waste an hour searching for the trail. Cairn does the same thing for a coding agent: a local SQLite index that points straight to the ranked lines and stops there.

The visual system borrows from topographic field manuals and printed monographs: warm limestone paper, granite ink, hairline elevation rules, and a single painted trail-blaze ochre for the top-ranked mark.

## Mark

- [mark.svg](mark.svg) — four faceted slate flagstones resting on a datum line, with an ochre trail blaze on the capstone.
- Keep the silhouette crisp and flat. Never apply drop shadows, glossy gradients, or rounded-pill boxes around the mark.

## Colour

| Role | Light | Dark | Use |
|---|---|---|---|
| Paper | `#f3efe6` | `#121718` | Page background |
| Plate | `#faf8f3` | `#1a2123` | Code specimen and table panels |
| Granite ink | `#171f21` | `#eae5d9` | Primary copy, wordmark, base stone |
| Slate | `#4e5c5e` | `#9eabae` | Secondary labels, line numbers, captions |
| Contour rule | `#d8d1c2` | `#2d373a` | Hairlines, dividers, topographic strokes |
| Trail ochre | `#b65a1e` | `#de8244` | Active rank marker, capstone blaze |
| Oxidized pine | `#2d5240` | `#6ea88c` | Local-only status, verified indicators |

## Typography

- **Display:** `Newsreader` (500–600, tight tracking) for the wordmark and main headings.
- **Body:** `IBM Plex Sans` for explanatory prose and labels.
- **Code & telemetry:** `IBM Plex Mono` (`font-variant-numeric: tabular-nums`) for commands, paths, line numbers, scores, and benchmark tables.

## Voice

- Report measured outcomes plainly, including negative or inconclusive A/B intervals.
- Never claim percentage speedups or token savings that controlled measurements do not establish.
- Name real commands, real file paths, and real constraints.

## Files

| File | Use |
|---|---|
| [mark.svg](mark.svg) | Favicon and inline brand mark |
| [banner.png](banner.png) | README header (`1280×360`) |
| [social-preview.png](social-preview.png) | GitHub social preview and Open Graph card (`1280×640`) |
