export interface PictureFacts {
  type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width: number;
  height: number;
}

/** Tells from its first bytes what a picture is, because its name can be wrong. */
export function readPicture(content: Uint8Array): PictureFacts | null {
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const has = (letters: string, at = 0) =>
    Array.from(letters).every((letter, index) => content[at + index] === letter.charCodeAt(0));
  try {
    if (has("\x89PNG\r\n\x1a\n")) {
      return { type: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (has("GIF87a") || has("GIF89a")) {
      const [width, height] = [view.getUint16(6, true), view.getUint16(8, true)];
      return { type: "image/gif", width, height };
    }
    if (has("RIFF") && has("WEBP", 8)) return { type: "image/webp", ...readWebpSize(view) };
    if (has("\xff\xd8\xff")) return { type: "image/jpeg", ...readJpegSize(view) };
    return null;
  } catch (err) {
    // It ends too early, or has something else in it than it says
    if (err instanceof RangeError) return null;
    throw err;
  }
}

type Size = Pick<PictureFacts, "width" | "height">;

/** WebP has three kinds of pictures, and each one has its size elsewhere. */
function readWebpSize(view: DataView): Size {
  switch (view.getUint32(12)) {
    case 0x56503858: // "VP8X"
      return {
        width: (view.getUint32(24, true) & 0xffffff) + 1,
        height: (view.getUint32(26, true) >>> 8) + 1,
      };
    case 0x5650384c: {
      // "VP8L"
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case 0x56503820: // "VP8 "
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    default:
      throw new RangeError("Not a WebP picture");
  }
}

/** A JPEG is a row of parts, and one of them has the size. */
function readJpegSize(view: DataView): Size {
  let at = 2;
  while (view.getUint8(at) === 0xff) {
    const kind = view.getUint8(at + 1);
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    // Some programs fill up the room between two parts
    at += kind === 0xff ? 1 : 2 + view.getUint16(at + 2);
  }
  throw new RangeError("Not a JPEG picture");
}
