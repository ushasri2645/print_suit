import express from "express";

type UpscaleRequestBody = {
  imageUrl?: string;
  factor?: 2 | 4 | 8;
};

type ImageMetadata = {
  width?: number;
  height?: number;
};

const CLIPDROP_UPSCALE_API =
  process.env.CLIPDROP_UPSCALE_API?.trim() ||
  "https://clipdrop-api.co/image-upscaling/v1/upscale";
const CLAID_API_ENDPOINT =
  process.env.CLAID_API_ENDPOINT?.trim() || "https://api.claid.ai/v1/image/edit";

function pixelsFromFactor(
  factor: 2 | 4 | 8,
  imageMetadata: ImageMetadata,
) {
  const width = imageMetadata.width ?? 0;
  const height = imageMetadata.height ?? 0;

  if (!width || !height) {
    return { targetWidth: undefined, targetHeight: undefined };
  }

  return {
    targetWidth: Math.round(width * factor),
    targetHeight: Math.round(height * factor),
  };
}

async function fetchImage(imageUrl: string) {
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`Could not fetch the source image (${response.status}).`);
  }

  const contentType = response.headers.get("content-type") || "image/png";
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    buffer,
    contentType,
  };
}

function getFileExtension(contentType: string) {
  if (contentType.includes("jpeg") || contentType.includes("jpg")) {
    return "jpg";
  }

  if (contentType.includes("webp")) {
    return "webp";
  }

  return "png";
}

function readPngMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 24) {
    return null;
  }

  const isPng =
    buffer.readUInt32BE(0) === 0x89504e47 &&
    buffer.readUInt32BE(4) === 0x0d0a1a0a;

  if (!isPng) {
    return null;
  }

  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function readJpegMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }

    const marker = buffer[offset + 1];
    offset += 2;

    if (
      marker === 0xc0 ||
      marker === 0xc1 ||
      marker === 0xc2 ||
      marker === 0xc3 ||
      marker === 0xc5 ||
      marker === 0xc6 ||
      marker === 0xc7 ||
      marker === 0xc9 ||
      marker === 0xca ||
      marker === 0xcb ||
      marker === 0xcd ||
      marker === 0xce ||
      marker === 0xcf
    ) {
      if (offset + 7 > buffer.length) {
        return null;
      }

      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
      };
    }

    if (marker === 0xd9 || marker === 0xda) {
      break;
    }

    if (offset + 1 >= buffer.length) {
      break;
    }

    const length = buffer.readUInt16BE(offset);
    if (length < 2) {
      return null;
    }

    offset += length;
  }

  return null;
}

function readWebpMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 30) {
    return null;
  }

  const isWebp =
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP";

  if (!isWebp) {
    return null;
  }

  const chunkType = buffer.toString("ascii", 12, 16);
  if (chunkType === "VP8X" && buffer.length >= 30) {
    const width = 1 + buffer.readUIntLE(24, 3);
    const height = 1 + buffer.readUIntLE(27, 3);
    return { width, height };
  }

  if (chunkType === "VP8 " && buffer.length >= 25) {
    const start = 23;
    if (buffer[start] !== 0x9d || buffer[start + 1] !== 0x01 || buffer[start + 2] !== 0x2a) {
      return null;
    }
    return {
      width: buffer.readUInt16LE(start + 3) & 0x3fff,
      height: buffer.readUInt16LE(start + 5) & 0x3fff,
    };
  }

  if (chunkType === "VP8L" && buffer.length >= 25) {
    const signature = buffer[20];
    if (signature !== 0x2f) {
      return null;
    }
    const bits = buffer.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }

  return null;
}

function readImageMetadata(buffer: Buffer): ImageMetadata {
  return (
    readPngMetadata(buffer) ??
    readJpegMetadata(buffer) ??
    readWebpMetadata(buffer) ??
    {}
  );
}

function findFirstTmpUrl(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstTmpUrl(item);
      if (found) {
        return found;
      }
    }

    return null;
  }

  const record = value as Record<string, unknown>;
  if (typeof record.tmp_url === "string") {
    return record.tmp_url;
  }

  for (const nestedValue of Object.values(record)) {
    const found = findFirstTmpUrl(nestedValue);
    if (found) {
      return found;
    }
  }

  return null;
}

function getClaidUpscaleMethod(factor: 2 | 4 | 8) {
  if (factor >= 4) {
    return "smart_enhance";
  }

  return "smart_resize";
}

export const createUpscaleRouter = () => {
  const router = express.Router();

  router.post("/upscale", async (req, res) => {
    const apiKey = process.env.CLIPDROP_API_KEY?.trim();
    if (!apiKey) {
      res.status(500).json({
        error: "missing_clipdrop_api_key",
        message: "Set CLIPDROP_API_KEY in the backend environment.",
      });
      return;
    }

    if (apiKey.startsWith("# TODO")) {
      res.status(500).json({
        error: "invalid_clipdrop_api_key",
        message: "Replace the placeholder CLIPDROP_API_KEY value in the backend environment.",
      });
      return;
    }

    const body = req.body as UpscaleRequestBody;
    if (!body.imageUrl) {
      res.status(400).json({
        error: "missing_image_url",
        message: "imageUrl is required.",
      });
      return;
    }

    const factor = body.factor ?? 4;
    if (![2, 4, 8].includes(factor)) {
      res.status(400).json({
        error: "invalid_factor",
        message: "factor must be one of 2, 4, or 8.",
      });
      return;
    }

    try {
      const sourceImage = await fetchImage(body.imageUrl);
      const imageMetadata = readImageMetadata(sourceImage.buffer);
      const { targetWidth, targetHeight } = pixelsFromFactor(factor, imageMetadata);

      if (!targetWidth || !targetHeight) {
        res.status(400).json({
          error: "invalid_source_image",
          message: "Could not determine the source image dimensions.",
        });
        return;
      }

      if (targetWidth > 4096 || targetHeight > 4096) {
        res.status(400).json({
          error: "target_dimensions_too_large",
          message: "Clipdrop accepts target dimensions up to 4096 pixels.",
        });
        return;
      }

      const formData = new FormData();
      formData.append(
        "image_file",
        new Blob([sourceImage.buffer], { type: sourceImage.contentType }),
        `source.${getFileExtension(sourceImage.contentType)}`,
      );
      formData.append("target_width", String(targetWidth));
      formData.append("target_height", String(targetHeight));

      const response = await fetch(CLIPDROP_UPSCALE_API, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
        },
        body: formData,
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error("Clipdrop upscale error:", {
          status: response.status,
          statusText: response.statusText,
          errorText,
        });
        res.status(502).json({
          error: "clipdrop_request_failed",
          message: `Clipdrop request failed: ${errorText || response.statusText}`,
        });
        return;
      }

      const contentType = response.headers.get("content-type") || "image/png";
      const outputBuffer = Buffer.from(await response.arrayBuffer());
      const outputUrl = `data:${contentType};base64,${outputBuffer.toString("base64")}`;

      res.json({
        outputUrl,
        factor,
        contentType,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Clipdrop request failed.";
      console.error("Clipdrop upscale error:", error);
      res.status(502).json({
        error: "clipdrop_request_failed",
        message,
      });
    }
  });

  router.post("/upscale-clad", async (req, res) => {
    const apiKey = process.env.CLAD_API_KEY?.trim();
    if (!apiKey) {
      res.status(500).json({
        error: "missing_claid_api_key",
        message: "Set CLAD_API_KEY in the backend environment.",
      });
      return;
    }

    if (apiKey.startsWith("# TODO")) {
      res.status(500).json({
        error: "invalid_claid_api_key",
        message: "Replace the placeholder CLAD_API_KEY value in the backend environment.",
      });
      return;
    }

    const body = req.body as UpscaleRequestBody;
    if (!body.imageUrl) {
      res.status(400).json({
        error: "missing_image_url",
        message: "imageUrl is required.",
      });
      return;
    }

    const factor = body.factor ?? 4;
    if (![2, 4, 8].includes(factor)) {
      res.status(400).json({
        error: "invalid_factor",
        message: "factor must be one of 2, 4, or 8.",
      });
      return;
    }

    try {
      const sourceImage = await fetchImage(body.imageUrl);
      const imageMetadata = readImageMetadata(sourceImage.buffer);
      const { targetWidth, targetHeight } = pixelsFromFactor(factor, imageMetadata);

      if (!targetWidth || !targetHeight) {
        res.status(400).json({
          error: "invalid_source_image",
          message: "Could not determine the source image dimensions.",
        });
        return;
      }

      if (targetWidth > 4096 || targetHeight > 4096) {
        res.status(400).json({
          error: "target_dimensions_too_large",
          message: "Claid accepts target dimensions up to 4096 pixels.",
        });
        return;
      }

      const claidData = {
        operations: {
          restorations: {
            upscale: getClaidUpscaleMethod(factor),
          },
          resizing: {
            width: `${factor * 100}%`,
            height: `${factor * 100}%`,
          },
        },
        output: {
          format: "png",
        },
      };

      const formData = new FormData();
      formData.append(
        "file",
        new Blob([sourceImage.buffer], { type: sourceImage.contentType }),
        `source.${getFileExtension(sourceImage.contentType)}`,
      );
      formData.append("data", JSON.stringify(claidData));

      const response = await fetch(`${CLAID_API_ENDPOINT}/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: formData,
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error("Claid upscale error:", {
          status: response.status,
          statusText: response.statusText,
          errorText,
        });
        res.status(502).json({
          error: "claid_request_failed",
          message: `Claid request failed: ${errorText || response.statusText}`,
        });
        return;
      }

      const payload = (await response.json()) as unknown;
      const outputUrl = findFirstTmpUrl(payload);
      if (!outputUrl) {
        res.status(502).json({
          error: "missing_output_url",
          message: "Claid did not return a temporary output URL.",
        });
        return;
      }

      res.json({
        outputUrl,
        factor,
        contentType: "image/png",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Claid request failed.";
      console.error("Claid upscale error:", error);
      res.status(502).json({
        error: "claid_request_failed",
        message,
      });
    }
  });

  return router;
};
