const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Verify that a raster attachment has the signature declared by its format or file extension. */
export function hasValidRasterMagicBytes(bytes, extension) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
  const format = String(extension ?? '')
    .replace(/^\./, '')
    .toLowerCase();
  switch (format) {
    case 'png':
      return bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
    case 'jpg':
    case 'jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'webp':
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
        bytes.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    default:
      return false;
  }
}
