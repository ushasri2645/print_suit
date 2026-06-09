import { useState } from "react";
import { Box } from "@canva/app-ui-kit";
import "@canva/app-ui-kit/styles.css";
import { useSelection } from "@canva/app-hooks";
import { getTemporaryUrl, upload } from "@canva/asset";
import { getCurrentPageContext, openDesign } from "@canva/design";
import { auth } from "@canva/user";
import { useIntl } from "react-intl";
import * as styles from "./index.css";

const PX_PER_INCH = 96;
const DPI_THRESHOLD = 300;
const UPSCALE_FACTORS = [2, 4, 8] as const;
const SUCCESS_MESSAGE_DURATION_MS = 10_000;

type UpscaleFactor = (typeof UPSCALE_FACTORS)[number];

type Dimensions = {
  pageWidthPx: number;
  pageHeightPx: number;
  elementWidthPx: number;
  elementHeightPx: number;
  naturalWidth: number;
  naturalHeight: number;
  imageRef: string;
};

function getImageElementSize(element: unknown, imageRef: string) {
  const candidate = element as {
    type?: string;
    width?: number;
    height?: number;
    ref?: string;
    fill?: { mediaContainer?: { ref?: { type?: string; imageRef?: string } } };
  };

  if (candidate.type === "image" && candidate.ref === imageRef) {
    return { width: candidate.width ?? 0, height: candidate.height ?? 0 };
  }

  if (candidate.type === "rect") {
    const media = candidate.fill?.mediaContainer?.ref;
    if (media?.type === "image" && media.imageRef === imageRef) {
      return { width: candidate.width ?? 0, height: candidate.height ?? 0 };
    }
  }

  return null;
}

async function getDimensions(selectedImage: ReturnType<typeof useSelection>): Promise<Dimensions> {
  const pageContext = await getCurrentPageContext();
  if (!pageContext.dimensions) {
    throw new Error("This design type does not expose fixed page dimensions.");
  }

  const draft = await selectedImage.read();
  const content = draft.contents[0];
  if (!content) {
    throw new Error("Select one image before checking DPI.");
  }

  const imageRef = content.ref;
  const { url } = await getTemporaryUrl({ type: "image", ref: imageRef });

  const natural = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not load the selected image."));
    img.src = url;
  });

  let elementWidthPx = 0;
  let elementHeightPx = 0;

  await openDesign({ type: "current_page" }, async (session) => {
    if (session.page.type !== "absolute") {
      return;
    }

    const background = session.page.background?.mediaContainer?.ref;
    if (background?.type === "image" && background.imageRef === imageRef) {
      elementWidthPx = pageContext.dimensions.width;
      elementHeightPx = pageContext.dimensions.height;
      return;
    }

    for (const element of session.page.elements) {
      const size = getImageElementSize(element, imageRef);
      if (size) {
        elementWidthPx = size.width;
        elementHeightPx = size.height;
        break;
      }
    }
  });

  if (!elementWidthPx || !elementHeightPx) {
    throw new Error("Could not find the selected image on the current page.");
  }

  return {
    pageWidthPx: pageContext.dimensions.width,
    pageHeightPx: pageContext.dimensions.height,
    elementWidthPx,
    elementHeightPx,
    naturalWidth: natural.naturalWidth,
    naturalHeight: natural.naturalHeight,
    imageRef,
  };
}

function convertPrintCanvastoPixels(widthIn: number, heightIn: number) {
  return {
    widthPx: widthIn * PX_PER_INCH,
    heightPx: heightIn * PX_PER_INCH,
  };
}

function CalculateDPI(
  naturalWidth: number,
  renderedElementWidthInPixels: number,
  pageWidthInPixels: number,
  pagePhysicalWidthInInches: number,
) {
  return naturalWidth / ((renderedElementWidthInPixels / pageWidthInPixels) * pagePhysicalWidthInInches);
}

async function Upcale(
  selectedImage: ReturnType<typeof useSelection>,
  factor: UpscaleFactor,
) {
  return enhanceAndReplace(selectedImage, factor, "/upscale", "Clipdrop");
}

async function enhanceAndReplace(
  selectedImage: ReturnType<typeof useSelection>,
  factor: UpscaleFactor,
  endpointPath: "/upscale" | "/upscale-clad",
  providerName: "Clipdrop" | "Claid",
) {
  const draft = await selectedImage.read();
  const content = draft.contents[0];
  if (!content) {
    throw new Error("Select one image before using Fix.");
  }

  // Official Canva replacement flow:
  // 1. Read the selected content
  // 2. Send the raster image to the backend enhancer
  // 3. Upload the returned asset with parentRef
  // 4. Replace the selected asset ref
  // 5. Save the draft
  const { url } = await getTemporaryUrl({ type: "image", ref: content.ref });
  const userToken = await auth.getCanvaUserToken();

  const response = await fetch(`${BACKEND_HOST}${endpointPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify({
      imageUrl: url,
      factor,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `${providerName} request failed with ${response.status}${errorText ? `: ${errorText}` : ""}.`,
    );
  }

  const body = (await response.json()) as { outputUrl?: string; contentType?: string };
  if (!body.outputUrl) {
    throw new Error(`The ${providerName} backend did not return an output URL.`);
  }

  const mimeType = body.contentType || "image/png";
  const asset = await upload({
    type: "image",
    url: body.outputUrl,
    mimeType,
    thumbnailUrl: body.outputUrl,
    parentRef: content.ref,
    aiDisclosure: "none",
  });

  console.log("Image reupload complete", {
    providerName,
    previousRef: content.ref,
    newRef: asset.ref,
    factor,
    mimeType,
    outputUrl: body.outputUrl,
  });

  content.ref = asset.ref;
  await draft.save();

  return {
    assetRef: asset.ref,
    mimeType,
    factor,
  };
}

export function App() {
  const intl = useIntl();
  const selectedImage = useSelection("image");
  const [printWidth, setPrintWidth] = useState("8.5");
  const [printHeight, setPrintHeight] = useState("11");
  const [upscaleFactor, setUpscaleFactor] = useState<UpscaleFactor>(4);
  const [status, setStatus] = useState(
    intl.formatMessage({
      defaultMessage: "Select one image and enter a target print size.",
      description: "Initial status message for the DPI checker.",
    }),
  );
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    dpi: number;
    projectedDpi: number;
    printWidthPx: number;
    printHeightPx: number;
    elementWidthPx: number;
    elementHeightPx: number;
    naturalWidth: number;
    naturalHeight: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const canRun = !busy && selectedImage.count > 0 && Number(printWidth) > 0 && Number(printHeight) > 0;
  const lowDpi = result ? result.dpi < DPI_THRESHOLD : false;

  async function handleInspect() {
    setBusy(true);
    setError(null);

    try {
      const dimensions = await getDimensions(selectedImage);
      const printPixels = convertPrintCanvastoPixels(Number(printWidth), Number(printHeight));
      const dpi = CalculateDPI(
        dimensions.naturalWidth,
        dimensions.elementWidthPx,
        dimensions.pageWidthPx,
        Number(printWidth),
      );

      setResult({
        dpi,
        projectedDpi: dpi * upscaleFactor,
        printWidthPx: printPixels.widthPx,
        printHeightPx: printPixels.heightPx,
        elementWidthPx: dimensions.elementWidthPx,
        elementHeightPx: dimensions.elementHeightPx,
        naturalWidth: dimensions.naturalWidth,
        naturalHeight: dimensions.naturalHeight,
      });

      setStatus(
        dpi < DPI_THRESHOLD
          ? intl.formatMessage(
              {
                defaultMessage:
                  "DPI is below {threshold}. Choose 2x, 4x, or 8x, then click a Fix button to run the upscaler.",
                description: "Status shown when the selected image is below DPI threshold.",
              },
              { threshold: DPI_THRESHOLD },
            )
          : intl.formatMessage(
              {
                defaultMessage: "DPI clears the {threshold} threshold.",
                description: "Status shown when the selected image passes the DPI threshold.",
              },
              { threshold: DPI_THRESHOLD },
            ),
      );
    } catch (message) {
      setError(message instanceof Error ? message.message : "Could not inspect DPI.");
    } finally {
      setBusy(false);
    }
  }

  async function handleFix() {
    setBusy(true);
    setError(null);

    try {
      const previousStatus = status;
      const output = await Upcale(selectedImage, upscaleFactor);
      setStatus(
        intl.formatMessage(
          {
            defaultMessage: "Reuploaded image and replaced the selected asset with {providerName}.",
            description: "Status shown after the image upload and swap succeeds.",
          },
          { providerName: "Clipdrop" },
        ),
      );
      window.setTimeout(() => {
        setStatus(previousStatus);
      }, SUCCESS_MESSAGE_DURATION_MS);
      setResult((current) =>
        current
          ? {
              ...current,
              naturalWidth: current.naturalWidth,
              naturalHeight: current.naturalHeight,
              dpi: current.dpi * output.factor,
              projectedDpi: current.dpi * output.factor,
            }
          : current,
      );
    } catch (message) {
      setError(message instanceof Error ? message.message : "Could not replace the image.");
    } finally {
      setBusy(false);
    }
  }

  async function handleClaidFix() {
    setBusy(true);
    setError(null);

    try {
      const previousStatus = status;
      const output = await enhanceAndReplace(selectedImage, upscaleFactor, "/upscale-clad", "Claid");
      setStatus(
        intl.formatMessage(
          {
            defaultMessage: "Reuploaded image and replaced the selected asset with {providerName}.",
            description: "Status shown after the image upload and swap succeeds.",
          },
          { providerName: "Claid" },
        ),
      );
      window.setTimeout(() => {
        setStatus(previousStatus);
      }, SUCCESS_MESSAGE_DURATION_MS);
      setResult((current) =>
        current
          ? {
              ...current,
              naturalWidth: current.naturalWidth,
              naturalHeight: current.naturalHeight,
              dpi: current.dpi * output.factor,
              projectedDpi: current.dpi * output.factor,
            }
          : current,
      );
    } catch (message) {
      setError(message instanceof Error ? message.message : "Could not replace the image.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box className={styles.rootWrapper} height="full">
      <div className={styles.shell}>
        <h1 className={styles.title}>
          {intl.formatMessage({
            defaultMessage: "Print DPI Checker",
            description: "Panel title for the print DPI spike.",
          })}
        </h1>

        <p className={styles.subtitle}>{status}</p>

        <div className={styles.form}>
          <label className={styles.field}>
            <span>
              {intl.formatMessage({
                defaultMessage: "Print width (in)",
                description: "Label for print width input.",
              })}
            </span>
            <input
              type="number"
              min="0"
              step="0.1"
              value={printWidth}
              onChange={(event) => setPrintWidth(event.target.value)}
            />
          </label>

          <label className={styles.field}>
            <span>
              {intl.formatMessage({
                defaultMessage: "Print height (in)",
                description: "Label for print height input.",
              })}
            </span>
            <input
              type="number"
              min="0"
              step="0.1"
              value={printHeight}
              onChange={(event) => setPrintHeight(event.target.value)}
            />
          </label>

          <div className={styles.factorRow}>
            {UPSCALE_FACTORS.map((factor) => (
              <button
                key={factor}
                type="button"
                className={factor === upscaleFactor ? styles.factorActive : styles.factor}
                onClick={() => setUpscaleFactor(factor)}
              >
                {intl.formatMessage(
                  {
                    defaultMessage: "{factor}x",
                    description: "Upscale factor button label.",
                  },
                  { factor },
                )}
              </button>
            ))}
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={handleInspect}
              disabled={!canRun}
            >
              {busy
                ? intl.formatMessage({
                    defaultMessage: "Working...",
                    description: "Button label while a DPI action is running.",
                  })
                : intl.formatMessage({
                    defaultMessage: "Inspect DPI",
                    description: "Button label to calculate DPI.",
                  })}
            </button>

            {lowDpi ? (
              <>
                <button
                  type="button"
                  className={styles.fixButton}
                  onClick={handleFix}
                  disabled={busy}
                >
                  {intl.formatMessage({
                    defaultMessage: "Fix With Clipdrop",
                    description: "Button label for the low-DPI replacement action.",
                  })}
                </button>
                <button
                  type="button"
                  className={styles.fixButton}
                  onClick={handleClaidFix}
                  disabled={busy}
                >
                  {intl.formatMessage({
                    defaultMessage: "Fix With Claid",
                    description: "Button label for the Claid replacement action.",
                  })}
                </button>
              </>
            ) : null}
          </div>
        </div>

        {error ? <div className={styles.error}>{error}</div> : null}

        {result ? (
          <div className={styles.result}>
            <div>
              <span>
                {intl.formatMessage({
                  defaultMessage: "Raw asset",
                  description: "Metric label for the original image size.",
                })}
              </span>
              <strong>
                {result.naturalWidth} × {result.naturalHeight}px
              </strong>
            </div>
            <div>
              <span>
                {intl.formatMessage({
                  defaultMessage: "Print target",
                  description: "Metric label for the target print size in pixels.",
                })}
              </span>
              <strong>
                {Math.round(result.printWidthPx)} × {Math.round(result.printHeightPx)}px
              </strong>
            </div>
            <div>
              <span>
                {intl.formatMessage({
                  defaultMessage: "Canvas box",
                  description: "Metric label for the selected image's display size.",
                })}
              </span>
              <strong>
                {result.elementWidthPx} × {result.elementHeightPx}px
              </strong>
            </div>
            <div>
              <span>
                {intl.formatMessage({
                  defaultMessage: "DPI",
                  description: "Metric label for DPI value.",
                })}
              </span>
              <strong>{result.dpi.toFixed(1)}</strong>
            </div>
            <div>
              <span>
                {intl.formatMessage({
                  defaultMessage: "After fix",
                  description: "Metric label for projected DPI after upscaling.",
                })}
              </span>
              <strong >{result.projectedDpi.toFixed(1)}</strong>
            </div>
          </div>
        ) : null}
      </div>
    </Box>
  );
}
