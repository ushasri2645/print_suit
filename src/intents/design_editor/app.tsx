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
const BLEED_INCHES = 0.125;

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

type BleedIssue = {
  type: string;
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
};

type BleedScanResult = {
  pageWidthPx: number;
  pageHeightPx: number;
  bleedPx: number;
  scannedCount: number;
  unsafeCount: number;
  elements: BleedIssue[];
  issues: BleedIssue[];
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

function calculateBleedLimitPx(
  pageWidthPx: number,
  pageHeightPx: number,
  printWidthIn: number,
  printHeightIn: number,
) {
  const pixelsPerInchX = pageWidthPx / printWidthIn;
  const pixelsPerInchY = pageHeightPx / printHeightIn;
  const pixelsPerInch =
    Number.isFinite(pixelsPerInchX) && Number.isFinite(pixelsPerInchY)
      ? (pixelsPerInchX + pixelsPerInchY) / 2
      : PX_PER_INCH;

  return BLEED_INCHES * pixelsPerInch;
}

function getElementBounds(element: unknown) {
  const candidate = element as {
    type?: string;
    left?: number;
    top?: number;
    width?: number;
    height?: number;
  };

  if (
    typeof candidate.left !== "number" ||
    typeof candidate.top !== "number" ||
    typeof candidate.width !== "number" ||
    typeof candidate.height !== "number"
  ) {
    return null;
  }

  return {
    type: candidate.type || "unknown",
    left: candidate.left,
    top: candidate.top,
    width: candidate.width,
    height: candidate.height,
    right: candidate.left + candidate.width,
    bottom: candidate.top + candidate.height,
  };
}

async function scanBleedSafety(
  printWidthIn: number,
  printHeightIn: number,
): Promise<BleedScanResult> {
  const pageContext = await getCurrentPageContext();
  if (!pageContext.dimensions) {
    throw new Error("This design type does not expose fixed page dimensions.");
  }

  const { width: pageWidthPx, height: pageHeightPx } = pageContext.dimensions;
  const bleedPx = calculateBleedLimitPx(pageWidthPx, pageHeightPx, printWidthIn, printHeightIn);

  let scannedCount = 0;
  const elements: BleedIssue[] = [];
  const issues: BleedIssue[] = [];

  await openDesign({ type: "current_page" }, async (session) => {
    if (session.page.type !== "absolute") {
      throw new Error("This design type is not supported for bleed scanning.");
    }

    for (const element of session.page.elements) {
      const bounds = getElementBounds(element);
      if (!bounds) {
        continue;
      }

      scannedCount += 1;
      elements.push(bounds);

      const unsafe =
        bounds.left < bleedPx ||
        bounds.right > pageWidthPx - bleedPx ||
        bounds.top < bleedPx ||
        bounds.bottom > pageHeightPx - bleedPx;

      if (unsafe) {
        issues.push(bounds);
        console.warn("Unsafe text or element detected near the artboard edge", {
          type: bounds.type,
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
          right: bounds.right,
          bottom: bounds.bottom,
          bleedPx,
        });
      }
    }
  });

  return {
    pageWidthPx,
    pageHeightPx,
    bleedPx,
    scannedCount,
    unsafeCount: issues.length,
    elements,
    issues,
  };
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
  const [bleedResult, setBleedResult] = useState<BleedScanResult | null>(null);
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

  async function handleBleedScan() {
    setBusy(true);
    setError(null);

    try {
      const scan = await scanBleedSafety(Number(printWidth), Number(printHeight));
      setBleedResult(scan);
      setStatus(
        intl.formatMessage(
          {
            defaultMessage:
              "Bleed scan finished: {unsafeCount} unsafe element(s) found across {scannedCount} scanned items.",
            description: "Status shown after the bleed scan completes.",
          },
          {
            unsafeCount: scan.unsafeCount,
            scannedCount: scan.scannedCount,
          },
        ),
      );
    } catch (message) {
      setError(message instanceof Error ? message.message : "Could not scan bleed zones.");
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

            <button
              type="button"
              className={styles.primaryButton}
              onClick={handleBleedScan}
              disabled={busy}
            >
              {busy
                ? intl.formatMessage({
                    defaultMessage: "Scanning...",
                    description: "Button label while a bleed scan is running.",
                  })
                : intl.formatMessage({
                    defaultMessage: "Scan Bleed",
                    description: "Button label to scan the page for bleed issues.",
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

        {bleedResult ? (
          <>
            <div className={styles.result}>
              <div>
                <span>
                  {intl.formatMessage({
                    defaultMessage: "Page size",
                    description: "Metric label for the scanned page dimensions.",
                  })}
                </span>
                <strong>
                  {bleedResult.pageWidthPx} × {bleedResult.pageHeightPx}px
                </strong>
              </div>
              <div>
                <span>
                  {intl.formatMessage({
                    defaultMessage: "Bleed margin",
                    description: "Metric label for the bleed margin.",
                  })}
                </span>
                <strong>{bleedResult.bleedPx.toFixed(1)}px</strong>
              </div>
              <div>
                <span>
                  {intl.formatMessage({
                    defaultMessage: "Scanned items",
                    description: "Metric label for number of scanned elements.",
                  })}
                </span>
                <strong>{bleedResult.scannedCount}</strong>
              </div>
              <div>
                <span>
                  {intl.formatMessage({
                    defaultMessage: "Unsafe items",
                    description: "Metric label for number of unsafe elements.",
                  })}
                </span>
                <strong>{bleedResult.unsafeCount}</strong>
              </div>
            </div>

            <div className={styles.previewCard}>
              <div className={styles.previewHeader}>
                <div>
                  <span className={styles.previewKicker}>
                    {intl.formatMessage({
                      defaultMessage: "Safety preview",
                      description: "Kicker for the bleed safety preview.",
                    })}
                  </span>
                  <strong>
                    {intl.formatMessage({
                      defaultMessage: "Mirrored page outline",
                      description: "Title for the bleed preview panel.",
                    })}
                  </strong>
                </div>
                <div className={styles.previewLegend}>
                  <span className={styles.legendItem}>
                    <i className={styles.legendPage} />
                    {intl.formatMessage({
                      defaultMessage: "Page",
                      description: "Legend label for the page boundary.",
                    })}
                  </span>
                  <span className={styles.legendItem}>
                    <i className={styles.legendSafe} />
                    {intl.formatMessage({
                      defaultMessage: "Safe zone",
                      description: "Legend label for the safe zone boundary.",
                    })}
                  </span>
                  <span className={styles.legendItem}>
                    <i className={styles.legendUnsafe} />
                    {intl.formatMessage({
                      defaultMessage: "Unsafe element",
                      description: "Legend label for the unsafe element highlight.",
                    })}
                  </span>
                </div>
              </div>

              <div className={styles.previewFrame}>
                <svg
                  className={styles.previewSvg}
                  viewBox={`0 0 ${bleedResult.pageWidthPx} ${bleedResult.pageHeightPx}`}
                  role="img"
                  aria-label="Bleed safety preview"
                  preserveAspectRatio="xMidYMid meet"
                >
                  <rect
                    x="0"
                    y="0"
                    width={bleedResult.pageWidthPx}
                    height={bleedResult.pageHeightPx}
                    rx="18"
                    fill="#fffaf5"
                    stroke="#8b6a52"
                    strokeWidth="8"
                  />

                  <rect
                    x={bleedResult.bleedPx}
                    y={bleedResult.bleedPx}
                    width={Math.max(0, bleedResult.pageWidthPx - bleedResult.bleedPx * 2)}
                    height={Math.max(0, bleedResult.pageHeightPx - bleedResult.bleedPx * 2)}
                    rx="10"
                    fill="none"
                    stroke="#2f6df6"
                    strokeWidth="6"
                    strokeDasharray="24 14"
                  />

                  {bleedResult.elements.map((element, index) => {
                    const unsafe = bleedResult.issues.some(
                      (issue) =>
                        issue.left === element.left &&
                        issue.top === element.top &&
                        issue.width === element.width &&
                        issue.height === element.height,
                    );

                    return (
                      <rect
                        key={`${element.type}-${index}-${element.left}-${element.top}`}
                        x={element.left}
                        y={element.top}
                        width={element.width}
                        height={element.height}
                        fill={unsafe ? "rgba(184, 49, 31, 0.16)" : "rgba(95, 87, 77, 0.12)"}
                        stroke={unsafe ? "#b8311f" : "rgba(95, 87, 77, 0.45)"}
                        strokeWidth={unsafe ? 8 : 4}
                        rx="8"
                      />
                    );
                  })}
                </svg>
              </div>
            </div>
          </>
        ) : null}

        {bleedResult?.issues.length ? (
          <div className={styles.error}>
            {intl.formatMessage({
              defaultMessage:
                "Unsafe elements were found near the artboard edge. Check the console for the bounding boxes.",
              description: "Message shown when bleed scan finds unsafe elements.",
            })}
          </div>
        ) : null}
      </div>
    </Box>
  );
}
