import busboy from "busboy";
import sharp from "sharp";
import { fileTypeFromBuffer } from "file-type";
import { AppError } from "../../lib/errors.js";

const MiB = 1024 * 1024;
const invalid = () => new AppError(400, "INVALID_FILE", "Unsupported, renamed or malformed file");
export const safeFilename = value => String(value).split(/[\\/]/).pop().normalize("NFKC")
  .replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "_").slice(-180) || "download";

// Memory use is capped: one file, 50 MiB (10 MiB for guests), four tiny fields.
// No filesystem paths or temporary files come from the client.
export function readMultipart(req, guest = false) {
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = busboy({ headers: req.headers, limits: {
        fileSize: (guest ? 10 : 50) * MiB, files: 1, fields: 4, parts: 5,
        fieldSize: 256, fieldNameSize: 40, headerPairs: 30,
      } });
    } catch { reject(new AppError(400, "INVALID_MULTIPART", "Expected multipart/form-data")); return; }
    let failure; let file; const fields = Object.create(null); let bytes = 0;
    const maxBody = (guest ? 10 : 50) * MiB + 16384;
    const onData = chunk => {
      bytes += chunk.length;
      if (bytes > maxBody) {
        failure = new AppError(413, "PAYLOAD_TOO_LARGE", "Upload is too large");
        req.unpipe(parser); parser.destroy(failure); req.resume();
      }
    };
    req.on("data", onData);
    const malformed = () => { failure ??= new AppError(400, "INVALID_MULTIPART", "Exactly one file and unique supported fields are required"); };
    parser.on("field", (name, value, info) => {
      if (Object.hasOwn(fields, name) || info.valueTruncated || info.nameTruncated) malformed();
      fields[name] = value;
    });
    parser.on("file", (name, stream, info) => {
      if (name !== "file" || file) malformed();
      const chunks = []; let length = 0;
      // Filename only narrows this transport budget; content detection below
      // still decides acceptance. A renamed video can never gain image access.
      const transportLimit = !guest && /\.(mp4|webm)$/i.test(info.filename ?? "") ? 50 * MiB : 10 * MiB;
      stream.on("limit", () => { failure = new AppError(413, "PAYLOAD_TOO_LARGE", "Upload is too large"); });
      stream.on("data", chunk => {
        length += chunk.length;
        if (length > transportLimit) {
          failure = new AppError(413, "PAYLOAD_TOO_LARGE", "Upload is too large");
          chunks.length = 0;
        } else if (!failure) chunks.push(chunk);
      });
      stream.on("end", () => { if (!failure) file = { bytes: Buffer.concat(chunks, length), filename: info.filename }; });
      stream.on("error", reject);
    });
    for (const event of ["filesLimit", "fieldsLimit", "partsLimit"]) parser.on(event, malformed);
    const finish = () => { req.off("data", onData); req.off("aborted", aborted); };
    const aborted = () => { parser.destroy(new Error("Upload aborted")); };
    req.on("aborted", aborted);
    parser.on("error", () => { finish(); reject(failure ?? new AppError(400, "INVALID_MULTIPART", "Malformed upload")); });
    parser.on("close", () => {
      finish();
      if (failure) reject(failure);
      else if (!file?.bytes.length) reject(invalid());
      else resolve({ ...file, fields });
    });
    req.pipe(parser);
  });
}

function validMp4(bytes) {
  let offset = 0; let ftyp = false; let moov = false; let mdat = false; let boxes = 0;
  while (offset + 8 <= bytes.length) {
    if (++boxes > 10000) return false;
    let size = bytes.readUInt32BE(offset); const type = bytes.toString("ascii", offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > bytes.length) return false;
      const big = bytes.readBigUInt64BE(offset + 8);
      if (big > BigInt(bytes.length)) return false;
      size = Number(big); header = 16;
    } else if (size === 0) size = bytes.length - offset;
    if (size < header || offset + size > bytes.length) return false;
    if (type === "ftyp") ftyp = size >= 16 && /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString("ascii", offset + header, offset + header + 4));
    if (type === "moov") moov = size > header;
    if (type === "mdat") mdat = size > header;
    offset += size;
  }
  return offset === bytes.length && ftyp && moov && mdat;
}

// Validate EBML element lengths, WebM DocType and Segment with Tracks + Cluster.
function vint(bytes, offset, keep = false) {
  const first = bytes[offset]; if (!first) return null;
  let length = 1; while (length <= 8 && !(first & (1 << (8 - length)))) length++;
  if (length > 8 || offset + length > bytes.length) return null;
  let value = BigInt(keep ? first : first & ((1 << (8 - length)) - 1));
  for (let i = 1; i < length; i++) value = value * 256n + BigInt(bytes[offset + i]);
  const unknown = !keep && value === (1n << BigInt(length * 7)) - 1n;
  return { length, value: Number(value), unknown };
}
function elements(bytes, start, end) {
  const result = []; let offset = start;
  while (offset < end) {
    if (result.length >= 10000) return null;
    const id = vint(bytes, offset, true); if (!id || id.length > 4) return null;
    const size = vint(bytes, offset + id.length); if (!size) return null;
    const begin = offset + id.length + size.length;
    const finish = size.unknown ? end : begin + size.value;
    if (finish > end || finish < begin) return null;
    result.push({ id: id.value, begin, end: finish }); offset = finish;
  }
  return result;
}
function validWebm(bytes) {
  const top = elements(bytes, 0, bytes.length); if (!top || top[0]?.id !== 0x1a45dfa3) return false;
  const header = elements(bytes, top[0].begin, top[0].end);
  const doc = header?.find(e => e.id === 0x4282);
  if (!doc || bytes.toString("ascii", doc.begin, doc.end) !== "webm") return false;
  const segment = top.find(e => e.id === 0x18538067); if (!segment) return false;
  const children = elements(bytes, segment.begin, segment.end);
  return !!children?.some(e => e.id === 0x1654ae6b && e.end > e.begin)
    && children.some(e => e.id === 0x1f43b675 && e.end > e.begin);
}

export async function processFile(input, guest = false) {
  const { bytes } = input; const filename = safeFilename(input.filename);
  let detected;
  try { detected = await fileTypeFromBuffer(bytes); } catch { throw invalid(); }
  const extensions = { "image/jpeg": ["jpg", "jpeg"], "image/png": ["png"], "image/webp": ["webp"], "application/pdf": ["pdf"], "video/mp4": ["mp4"], "video/webm": ["webm"] };
  const mime = detected?.mime;
  if (!extensions[mime]?.includes(filename.split(".").pop().toLowerCase()) || (guest && !mime.startsWith("image/"))) throw invalid();
  const limit = mime.startsWith("video/") ? 50 * MiB : 10 * MiB;
  if (bytes.length > limit) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Upload is too large");
  if (mime.startsWith("image/")) {
    try {
      const image = sharp(bytes, { limitInputPixels: 25_000_000, failOn: "warning" });
      const metadata = await image.metadata();
      if ((metadata.pages ?? 1) !== 1) throw invalid();
      const format = mime === "image/jpeg" ? "jpeg" : mime.split("/")[1];
      const { data, info } = await image.rotate().toFormat(format).toBuffer({ resolveWithObject: true });
      if (data.length > limit) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Sanitized image is too large");
      const thumbnail = await sharp(data).resize({ width: 320, height: 320, fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      return { body: data, thumbnail, contentType: mime, originalFilename: filename, size: data.length, width: info.width, height: info.height };
    } catch (err) { if (err instanceof AppError) throw err; throw invalid(); }
  }
  if (mime === "application/pdf" && (!/^%PDF-1\.[0-9]|^%PDF-2\.0/.test(bytes.subarray(0, 8).toString()) || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString()) || !bytes.includes(Buffer.from("obj")) || !bytes.includes(Buffer.from("startxref")))) throw invalid();
  if (mime === "video/mp4" && !validMp4(bytes)) throw invalid();
  if (mime === "video/webm" && !validWebm(bytes)) throw invalid();
  return { body: bytes, thumbnail: null, contentType: mime, originalFilename: filename, size: bytes.length, width: null, height: null };
}
