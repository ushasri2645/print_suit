# Spike: DPI Checker + Upscale Fix

## Problem Statement

We need a Canva app flow that:

1. Reads the selected image's raw pixel dimensions.
2. Reads the rendered size of that image on the Canva page.
3. Converts the user-entered print size from inches to pixels.
4. Calculates effective DPI.
5. Shows a `Fix` action when DPI is below `300`.
6. Replaces the selected image with an upscaled version while keeping the element in place.

## DPI Math

The spike uses the following formula:

```text
DPI = Raw Asset Pixel Width / Canvas Display Width in Inches
```

Expanded version:

```text
DPI = naturalWidth / ((renderedElementWidthInPixels / pageWidthInPixels) * pagePhysicalWidthInInches)
```

Where:

- `naturalWidth` = the source image's raw pixel width
- `renderedElementWidthInPixels` = the width of the placed image on the Canva canvas
- `pageWidthInPixels` = the current Canva page width in pixels
- `pagePhysicalWidthInInches` = the user-entered print width in inches

The Canva SDK path is feasible for this:

- read the selected image ref from the [Selection API](https://www.canva.dev/docs/apps/replacing-elements/)
- fetch the image with [getTemporaryUrl](https://www.canva.dev/docs/apps/api/latest/asset-get-temporary-url/)
- inspect the placed element on the page
- read page dimensions with [getCurrentPageContext](https://www.canva.dev/docs/apps/api/v2/design-get-current-page-context/)

## Canva Asset-Swap Feasibility

The asset swap is feasible for a selected raster image.

The flow is:

1. Read the selected image content.
2. Upload the replacement image.
3. Set the uploaded asset as the new `ref`.
4. Save the draft.

This is the Canva replacement pattern documented in the [selection guidelines](https://www.canva.dev/docs/apps/design-guidelines/selection/) and the [asset upload docs](https://www.canva.dev/docs/apps/uploading-assets/). It is the right approach when we want to swap the image without rebuilding the whole element.

What this gives us:

- the selected element stays in place
- its existing layout scaling is preserved
- the replacement is a content swap, not a new element recreation
- Canva will accept an external HTTPS URL or a data URL when uploading the replacement asset, but not a `localhost` URL
- The uploaded asset must be publicly reachable, return `200`, and have a matching content type
- This swap path works for raster images only (png, jpeg, webp); Canva cannot read and replace SVGs through the selected-image replacement flow
- Raster replacement is the safe target for this spike: PNG, JPEG, and WebP are valid; SVG is not

## AI Upscaler Provider Comparison

### Replicate + `nightmareai/real-esrgan`


#### Technical feasibility

- The frontend can send the selected Canva image URL to the backend.
- The backend can call Replicate with that image URL as the `image` input.
- Replicate returns an output file URL that the frontend can upload back into Canva.
- Official docs:
  - [API reference](https://replicate.com/nightmareai/real-esrgan/api)

#### Input / output constraints

- Input `image` can be an HTTP URL or a data URL.
- `scale` is a numeric upscale factor, with `2`, `4`, or `8` being the practical values for this spike.
- `face_enhance` is optional.
- The output is a file URL / file object that can be uploaded back into Canva.
- Replicate also supports passing files as hosted URLs or data URLs in model input: [Input files docs](https://replicate.com/docs/topics/predictions/input-files)
- Output files are returned as file objects / URLs that can be streamed or uploaded back into the app: [Output files docs](https://replicate.com/docs/topics/predictions/output-files/)

#### FE / BE integration

1. Frontend reads the selected Canva image with `getTemporaryUrl(...)`.
2. Frontend sends `{ imageUrl, factor }` to the backend.
3. Backend calls Replicate Real-ESRGAN with the image URL and scale factor.
4. Backend returns the output file URL.
5. Frontend uploads that file back into Canva and replaces the selected asset ref.

```ts
// Frontend
const { url } = await getTemporaryUrl({ type: "image", ref: content.ref });

const response = await fetch(`${BACKEND_HOST}/upscale`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    imageUrl: url,
    factor: 4,
  }),
});

const { outputUrl, contentType } = await response.json();
const asset = await upload({
  type: "image",
  url: outputUrl,
  mimeType: contentType,
  thumbnailUrl: outputUrl,
  parentRef: content.ref,
});

content.ref = asset.ref;
await draft.save();

// Backend
const prediction = await fetch("https://api.replicate.com/v1/models/nightmareai/real-esrgan/predictions", {
  method: "POST",
  headers: {
    Authorization: `Token ${REPLICATE_API_TOKEN}`,
    "Content-Type": "application/json",
    Prefer: "wait=60",
  },
  body: JSON.stringify({
    input: {
      image: imageUrl,
      scale: factor,
      face_enhance: false,
    },
  }),
});
```

#### Pricing

- `$2 per thousand output images`
- Equivalent to about `$0.002` per image
- Official pricing: [Replicate pricing](https://replicate.com/pricing), [Image Upscale Pricing](https://replicate.com/nightmareai/real-esrgan#:~:text=%240.002%20per%20image%20output)

#### Speed

- Replicate sync mode keeps the request open for up to `60` seconds by default, so the backend can wait for the result instead of polling immediately.
- The API supports `Prefer: wait=n` where `n` is between `1` and `60`. Docs: [sync mode](https://replicate.com/docs/topics/predictions/create-a-prediction#sync-mode), [HTTP API](https://replicate.com/docs/reference/http)
- The model page shows example runs completing in a few seconds, which is a reasonable spike reference, but actual wall time will still vary by queue and load. Docs: [model page](https://replicate.com/nightmareai/real-esrgan/api)

#### Summary

- Simple API contract
- No free trial dependency for the spike decision


### Clipdrop Image Upscaler

This was useful only as a spike fallback.

- It has free trial credits for development.
- It was easy to wire into the same Canva upload / swap flow.

#### Output when tried with Clipdrop

- The upscale result was too subtle for our needs in this spike.
- It did not give the visual proof we wanted for the end-to-end flow.

#### Summary

- Good for proving the plumbing
- Not strong enough visually for the realtime user experience we want
- Docs: [API index](https://clipdrop.co/apis/docs), [pricing](https://clipdrop.co/pricing)
- Speed: Clipdrop is fast enough to prove the flow, but its published docs only guarantee synchronous processing in seconds, not a fixed runtime

### Claid AI

Claid is a second candidate we can compare against Clipdrop for the same Canva replace flow.

#### Technical feasibility

- Claid accepts either a public HTTPS input image or a direct uploaded file, and authenticates with `Authorization: Bearer <API_KEY>`. Docs: [Image I/O](https://docs.claid.ai/image-editing-api), [Authentication](https://docs.claid.ai/authentication), [Upload API reference](https://docs.claid.ai/image-editing-api/upload-api-reference)
- The image-edit response returns processed image metadata and a `tmp_url` that can be uploaded back into Canva. Docs: [Image edit API reference](https://docs.claid.ai/image-editing-api/api-reference)

#### Speed

- Claid’s public docs do not give a fixed seconds-per-image SLA for image upscale.
- The service exposes synchronous and asynchronous image edit APIs, and the sync path is sufficient for this spike. Docs: [API reference](https://docs.claid.ai/image-editing-api/api-reference), [Async API reference](https://docs.claid.ai/image-editing-api/async-api-reference)
- Claid’s rate limits are documented at 120 requests per minute and 4 requests per second by default. Docs: [Rate limits](https://docs.claid.ai/rate-limits)

#### Pricing

- Claid’s pricing page lists Image Upscale at **from 1 to 6 credits per image**, depending on the chosen operation and processing size. Docs: [API pricing](https://claid.ai/api-pricing/)
- Claid’s credits help page says every action consumes credits and the exact cost is shown before generation. Docs: [How Claid credits work](https://help.claid.ai/en/article/how-claid-credits-work-1h2ln7g/)

#### What it does not have

- Claid does not expose a simple `scale: 2 | 4 | 8` style input like Replicate.
- Instead, it uses `operations.restorations.upscale` together with `operations.resizing.width` and `operations.resizing.height` to define the final output size. Docs: [Restorations](https://docs.claid.ai/image-editing-api/image-operations/restorations), [Resizing](https://docs.claid.ai/image-editing-api/image-operations/resizing)

#### Summary

- Good technical fit for the same Canva upload/swap flow
- No fixed public seconds-per-image guarantee
- Credit cost depends on the operation / image size
- More flexible than Clipdrop for API integration, but less direct than Replicate’s scale-based input

## Spike Outcome

- We can calculate DPI correctly from the selected Canva image and the user's print size
- We can replace the selected image with an upscaled version using the Canva asset swap flow

For the upscaler provider decision, Replicate + `nightmareai/real-esrgan` is the stronger one for the realtime path. Clipdrop was still useful for the spike because the free trial let us validate the wiring, but the visual change was too small to justify it as the long-term option.
