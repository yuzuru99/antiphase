import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = fs.realpathSync(path.join(__dirname, "dist"));
const PORT = Number(process.env.PORT || 8080);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".wasm", ".txt"]);
const MIN_COMPRESS_BYTES = 1024;
const assetCache = new Map();

function pickEncoding(acceptEncodingHeader) {
  const raw = String(acceptEncodingHeader || "");
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(",")) {
    const [encRaw, ...params] = part.trim().toLowerCase().split(";");
    if (encRaw !== "br" && encRaw !== "gzip") continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number.parseFloat(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (encRaw === "br" && q > brQ) brQ = q;
    if (encRaw === "gzip" && q > gzipQ) gzipQ = q;
  }
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

function getCachedAsset(filePath, ext, encoding) {
  let entry = assetCache.get(filePath);
  if (!entry) {
    entry = { raw: fs.readFileSync(filePath), br: null, gzip: null };
    assetCache.set(filePath, entry);
  }
  if (!COMPRESSIBLE_EXTS.has(ext) || entry.raw.length < MIN_COMPRESS_BYTES || !encoding) {
    return { body: entry.raw, encoding: null };
  }
  if (encoding === "br") {
    if (!entry.br) {
      entry.br = zlib.brotliCompressSync(entry.raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
    }
    return { body: entry.br, encoding: "br" };
  }
  if (encoding === "gzip") {
    if (!entry.gzip) {
      entry.gzip = zlib.gzipSync(entry.raw, { level: 6 });
    }
    return { body: entry.gzip, encoding: "gzip" };
  }
  return { body: entry.raw, encoding: null };
}

// The Zama SDK downloads the FHE public key and CRS from this bucket (see relayer.testnet.zama.org/v2/keyurl).
// Without it every browser encryption fails. `data:` is only used by the SDK to feature-detect fetch(data:).
const ZAMA_KEY_BUCKET = "https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com";

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  `connect-src 'self' data: https://*.bnbchain.org https://data-seed-prebsc-1-s1.bnbchain.org:8545 https://data-seed-prebsc-2-s1.bnbchain.org:8545 https://*.publicnode.com https://*.zama.org https://*.zama.ai ${ZAMA_KEY_BUCKET} https://testnet.bscscan.com https://repo.sourcify.dev`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

const BASE_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": CSP,
};

function sendError(res, status, message) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(message);
}

function resolveContainedFile(relPath) {
  const candidate = path.join(DIST_DIR, relPath);
  if (!candidate.startsWith(DIST_DIR + path.sep) && candidate !== DIST_DIR) return null;
  try {
    const real = fs.realpathSync(candidate);
    if (!real.startsWith(DIST_DIR + path.sep) && real !== DIST_DIR) return null;
    const st = fs.statSync(real);
    if (!st.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendError(res, 405, "Method Not Allowed");
    return;
  }

  let urlPath = "/";
  try {
    urlPath = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    sendError(res, 400, "Bad Request");
    return;
  }

  if (urlPath === "/api/health") {
    res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, service: "antiphase-web", chainId: 97 }));
    return;
  }

  let safePath = path.posix.normalize(urlPath);
  if (safePath === "/" || safePath === ".") safePath = "/index.html";
  if (safePath === "/favicon.ico") safePath = "/favicon.svg";

  let filePath = resolveContainedFile(safePath);

  if (!filePath) {
    // Only fall back to index.html for extensionless HTML navigation routes; return 404 for missing assets
    const requestedExt = path.posix.extname(safePath);
    const acceptsHtml = (req.headers.accept || "").includes("text/html");
    if (!requestedExt && acceptsHtml) {
      filePath = resolveContainedFile("/index.html");
    }
  }

  if (!filePath) {
    sendError(res, 404, "Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const contentType = MIME[ext] || "application/octet-stream";
  const isHashedAsset = filePath.includes(`${path.sep}assets${path.sep}`);
  const cacheControl =
    ext === ".html" || ext === ".json" || baseName === "encrypt.worker.js" || !isHashedAsset
      ? "no-cache"
      : "public, max-age=31536000, immutable";

  try {
    const preferred = COMPRESSIBLE_EXTS.has(ext) ? pickEncoding(req.headers["accept-encoding"]) : null;
    const { body, encoding } = getCachedAsset(filePath, ext, preferred);
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "Content-Length": String(body.length),
    };
    if (COMPRESSIBLE_EXTS.has(ext)) {
      headers["Vary"] = "Accept-Encoding";
    }
    if (encoding) {
      headers["Content-Encoding"] = encoding;
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  } catch {
    sendError(res, 500, "Internal Server Error");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Antiphase web server listening on :${PORT}`);
});
