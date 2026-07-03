# Spike: Bleed / Safe Zone Scanner

## Problem Statement

We need a Canva app flow that checks whether important text and design elements are safely inside the print area.

The goal is to detect:

1. Elements that overflow into the bleed / cut zone.
2. Elements that sit too close to the trim line.
3. A clear visual report in the app panel so users can fix layout issues before exporting.

## What We Need To Verify

### Margin Detection

Can the app programmatically read the document's active layout type and its print bleed settings via the Canva SDK?

The docs show that we can read page dimensions, but they do not appear to expose a direct bleed-setting API. So for this spike, the practical assumption is:

- Use Canva page dimensions from the SDK.
- Use a static bleed heuristic based on the selected print product.
- Start with a common print standard like `1/8 inch` or `3 mm`.

#### Direct answer

- We can read enough page context to know what kind of page we are on.
- We do not appear to get the document's native print bleed settings directly from the SDK docs we checked.
- So the reliable implementation path is to calculate static bleed zones from the user's target print dimensions and a standard print margin.
- That means the app should treat the user-selected print size as the trim size, then subtract or add the chosen bleed margin to build the unsafe boundary in pixels.


#### How we define bleed zones from user input

- The user first chooses the final print size, such as `8 in x 10 in`.
- We treat that as the trim size.
- We then apply a print-safe bleed rule, such as `1/8 inch` or `3 mm`.
- That bleed value becomes the unsafe margin around the page.
- We convert the margin from inches or millimeters into pixels, then use that to mark the edges of the trim/safe area.

Example:

```ts
const bleedInches = 0.125; // 1/8 inch
const bleedPx = bleedInches * pixelsPerInch;
```

Then:

- left unsafe edge = `bleedPx`
- right unsafe edge = `pageWidthPx - bleedPx`
- top unsafe edge = `bleedPx`
- bottom unsafe edge = `pageHeightPx - bleedPx`

Relevant docs:

- [getDesignMetadata](https://www.canva.dev/docs/apps/api/latest/design-get-design-metadata/)
- [getCurrentPageContext](https://www.canva.dev/docs/apps/api/latest/design-get-current-page-context/)
- [Designs](https://www.canva.dev/docs/apps/designs/)

### Boundary Scan

Canva does expose the geometry we need to detect unsafe placement.

For supported elements, the Design Editing API exposes position and size fields such as:

- `top`
- `left`
- `width`
- `height`
- `rotation`

That means we can scan text boxes, groups, shapes, and other supported absolute elements to see whether they cross the bleed threshold.

Relevant docs:

- [Design Editing API](https://www.canva.dev/docs/apps/design-editing/)
- [AbsoluteElement](https://www.canva.dev/docs/apps/api/latest/design-types-absolute-element/)
- [Selection API](https://www.canva.dev/docs/apps/reading-elements/)

## Geometry Math

The basic unsafe check can be written as:

```ts
const isUnsafe =
  elementLeft < bleedLimit ||
  elementRight > pageWidth - bleedLimit;
```

Where:

- `elementLeft` is the element's left edge
- `elementRight` is `elementLeft + elementWidth`
- `pageWidth` is the current page width in pixels
- `bleedLimit` is the pixel equivalent of the chosen print margin

If we want to make the check more complete, we should also test the top and bottom edges:

```ts
const isUnsafe =
  elementLeft < bleedLimit ||
  elementRight > pageWidth - bleedLimit ||
  elementTop < bleedLimit ||
  elementBottom > pageHeight - bleedLimit;
```

## Spike Logic

1. Read the current page dimensions.
2. Convert the chosen print bleed margin into pixels.
3. Traverse supported elements on the page.
4. Read each element's bounding box.
5. Flag any element that intersects the unsafe zone.
6. Render a report in the app panel.

### Intersection PoC

This is the basic scan script the spike can use to prove the detection works:

```ts
function scanForUnsafeTextElements(pageElements: Array<{
  type?: string;
  left: number;
  top: number;
  width: number;
  height: number;
  text?: string;
}>, pageWidth: number, pageHeight: number, bleedPx: number) {
  for (const element of pageElements) {
    if (element.type !== "text") {
      continue;
    }

    const left = element.left;
    const top = element.top;
    const right = element.left + element.width;
    const bottom = element.top + element.height;

    const unsafe =
      left < bleedPx ||
      right > pageWidth - bleedPx ||
      top < bleedPx ||
      bottom > pageHeight - bleedPx;

    if (unsafe) {
      console.warn("Unsafe text element detected near the artboard edge", {
        text: element.text,
        left,
        top,
        right,
        bottom,
        bleedPx,
      });
    }
  }
}
```

## Visual Alerting

The Canva app runs in a side-panel iframe, so the safest UI is a report inside the panel itself.

Recommended approach:

- Render an SVG or canvas diagram in the panel that mirrors the page boundaries, trim line, bleed line, and safe zone.
- List unsafe elements below the diagram.
- Let the user click an unsafe item to focus or re-select it in Canva.

Why this approach:

- The docs do not show a way to draw arbitrary custom guides directly on the Canva editor canvas for this use case.
- The app panel is the reliable place for a visual safety report.

Useful docs:

- [Integrating with Canva](https://www.canva.dev/docs/apps/integrating-canva/)
- [Layout guidelines](https://www.canva.dev/docs/apps/design-guidelines/layout/)
- [Overlays](https://www.canva.dev/docs/apps/design-guidelines/overlays/)

## Spike Outcome

- We can read page dimensions from the Canva SDK.
- We can read element bounding boxes from the Design Editing API.
- We can detect unsafe placements using a static bleed heuristic.
- We can present the result in an app-panel safety report.
