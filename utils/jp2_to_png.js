const { JpxImage } = require("jpeg2000");
const Jimp = require("jimp");

/**
 * The Aadhaar QR's photo is JPEG 2000, which most browsers cannot show.
 * Decoded here and re-encoded as a PNG data URI, for display only.
 * Resolves null rather than throwing when the photo cannot be read.
 */
async function jp2ToPngDataUri(buffer) {
  if (!buffer || !buffer.length) return null;
  try {
    const jpx = new JpxImage();
    jpx.parse(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
    const { width, height, componentsCount } = jpx;
    const items = jpx.tiles[0].items;
    const rgba = Buffer.alloc(width * height * 4);
    for (let p = 0; p < width * height; p += 1) {
      const s = p * componentsCount;
      const gray = componentsCount < 3;
      rgba[p * 4] = items[s];
      rgba[p * 4 + 1] = gray ? items[s] : items[s + 1];
      rgba[p * 4 + 2] = gray ? items[s] : items[s + 2];
      rgba[p * 4 + 3] = 255;
    }
    const image = await new Promise((resolve, reject) => {
      // eslint-disable-next-line no-new
      new Jimp({ data: rgba, width, height }, (err, img) => (err ? reject(err) : resolve(img)));
    });
    return await image.getBase64Async(Jimp.MIME_PNG);
  } catch (err) {
    return null;
  }
}

module.exports = { jp2ToPngDataUri };
