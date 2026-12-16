/**
 * Lightweight zero-dependency QR code decoder (ISO/IEC 18004, versions 1-40, ECC L/M/Q/H).
 *
 * Runtime strategy in browsers:
 *  1. Prefer native `globalThis.BarcodeDetector({ formats: ["qr_code"] })` when available.
 *  2. Fall back to pure-JS adaptive binarization + finder/alignment perspective transform +
 *     GF(256) Reed-Solomon error correction (`decodeQrFromRgba`) for iOS Safari / Firefox /
 *     environments without BarcodeDetector.
 */

/* ==================== GF(256) & Reed-Solomon (poly 0x11d, b=0) ==================== */

const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    QR_GF_EXP[i] = QR_GF_EXP[i - 255];
  }
}

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrGfInv(a) {
  if (a === 0) throw new Error("GF(256) division by zero");
  return QR_GF_EXP[255 - QR_GF_LOG[a]];
}

function qrPolyEval(poly, x) {
  let y = 0;
  for (let i = 0; i < poly.length; i += 1) {
    y = qrGfMul(y, x) ^ poly[i];
  }
  return y;
}

function qrPolyTrim(poly) {
  let i = 0;
  while (i < poly.length - 1 && poly[i] === 0) i += 1;
  return i === 0 ? poly : poly.slice(i);
}

function qrPolyAdd(a, b) {
  const len = Math.max(a.length, b.length);
  const out = new Uint8Array(len);
  const da = len - a.length;
  const db = len - b.length;
  for (let i = 0; i < len; i += 1) {
    out[i] = (i >= da ? a[i - da] : 0) ^ (i >= db ? b[i - db] : 0);
  }
  return qrPolyTrim(out);
}

function qrPolyMul(a, b) {
  const out = new Uint8Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === 0) continue;
    for (let j = 0; j < b.length; j += 1) {
      if (b[j] === 0) continue;
      out[i + j] ^= qrGfMul(a[i], b[j]);
    }
  }
  return qrPolyTrim(out);
}

function qrPolyScale(poly, factor) {
  const out = new Uint8Array(poly.length);
  for (let i = 0; i < poly.length; i += 1) {
    out[i] = qrGfMul(poly[i], factor);
  }
  return qrPolyTrim(out);
}

function qrPolyShift(poly, deg) {
  if (deg <= 0) return poly;
  const out = new Uint8Array(poly.length + deg);
  out.set(poly, 0);
  return qrPolyTrim(out);
}

function qrRsCorrect(codewords, ecLen) {
  const n = codewords.length;
  const syndromes = new Uint8Array(ecLen);
  let hasError = false;
  for (let i = 0; i < ecLen; i += 1) {
    const s = qrPolyEval(codewords, QR_GF_EXP[i]);
    syndromes[ecLen - 1 - i] = s;
    if (s !== 0) hasError = true;
  }
  if (!hasError) return true;

  // Euclidean algorithm for key equation: sigma(x) * S(x) === omega(x) (mod x^ecLen)
  let rLast = new Uint8Array(ecLen + 1);
  rLast[0] = 1; // x^ecLen
  let r = qrPolyTrim(syndromes);
  let tLast = new Uint8Array([0]);
  let t = new Uint8Array([1]);

  const halfEc = ecLen >> 1;
  while (r.length - 1 >= halfEc) {
    const rPrev = rLast;
    const tPrev = tLast;
    rLast = r;
    tLast = t;
    if (rLast[0] === 0) return false;

    let rem = rPrev;
    let q = new Uint8Array([0]);
    const denomLeadInv = qrGfInv(rLast[0]);
    while (rem.length >= rLast.length && !(rem.length === 1 && rem[0] === 0)) {
      const degDiff = rem.length - rLast.length;
      const scale = qrGfMul(rem[0], denomLeadInv);
      const qTerm = new Uint8Array(degDiff + 1);
      qTerm[0] = scale;
      q = qrPolyAdd(q, qTerm);
      rem = qrPolyAdd(rem, qrPolyShift(qrPolyScale(rLast, scale), degDiff));
    }
    t = qrPolyAdd(qrPolyMul(q, tLast), tPrev);
    r = rem;
  }

  const sigmaConst = t[t.length - 1];
  if (sigmaConst === 0) return false;
  const invConst = qrGfInv(sigmaConst);
  const sigma = qrPolyScale(t, invConst);
  const omega = qrPolyScale(r, invConst);
  const numErrors = sigma.length - 1;
  if (numErrors === 0 || numErrors > halfEc) return false;

  // Chien search: find roots X_k^{-1} of sigma(x)
  const errorLocs = [];
  for (let i = 1; i < 256 && errorLocs.length < numErrors; i += 1) {
    if (qrPolyEval(sigma, i) === 0) {
      errorLocs.push(qrGfInv(i));
    }
  }
  if (errorLocs.length !== numErrors) return false;

  // Formal derivative of sigma(x) in GF(2^8): odd-degree terms shifted down by 1.
  // Forney's formula with b = 0: Y_k = X_k * omega(X_k^{-1}) / sigma'(X_k^{-1}).
  const sDeg = sigma.length - 1;
  for (let k = 0; k < numErrors; k += 1) {
    const xk = errorLocs[k];
    const xkInv = qrGfInv(xk);
    const pos = n - 1 - QR_GF_LOG[xk];
    if (pos < 0 || pos >= n) return false;

    let denom = 0;
    for (let deg = 1; deg <= sDeg; deg += 2) {
      const coeff = sigma[sDeg - deg];
      if (coeff !== 0) {
        const pow = ((deg - 1) * QR_GF_LOG[xkInv]) % 255;
        denom ^= qrGfMul(coeff, QR_GF_EXP[pow]);
      }
    }
    if (denom === 0) return false;

    const num = qrGfMul(xk, qrPolyEval(omega, xkInv));
    const magnitude = qrGfMul(num, qrGfInv(denom));
    codewords[pos] ^= magnitude;
  }

  // Re-verify all syndromes are zero after correction.
  for (let i = 0; i < ecLen; i += 1) {
    if (qrPolyEval(codewords, QR_GF_EXP[i]) !== 0) return false;
  }
  return true;
}

/* ==================== ISO/IEC 18004 Tables (Versions 1-40) ==================== */

// EC codewords per block for versions 1..40, indexed by [ecl][version - 1], ecl: 0=L,1=M,2=Q,3=H
const QR_EC_PER_BLOCK = [
  // L
  [
    7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30,
    26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  // M
  [
    10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
  // Q
  [
    13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30,
    30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  // H
  [
    17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
];

// Number of RS blocks for versions 1..40, indexed by [ecl][version - 1], ecl: 0=L,1=M,2=Q,3=H
const QR_NUM_BLOCKS = [
  // L
  [
    1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15,
    16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  // M
  [
    1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25,
    26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
  // Q
  [
    1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34,
    35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
  ],
  // H
  [
    1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37,
    40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
  ],
];

// Format info BCH(15, 5) valid codewords (already XORed with 0x5412), indexed by 5-bit data (0..31)
const QR_FORMAT_WORDS = new Uint16Array(32);
{
  for (let data = 0; data < 32; data += 1) {
    let rem = data << 10;
    for (let i = 14; i >= 10; i -= 1) {
      if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    }
    QR_FORMAT_WORDS[data] = ((data << 10) | rem) ^ 0x5412;
  }
}

// Version info BCH(18, 6) valid codewords for versions 7..40
const QR_VERSION_WORDS = new Uint32Array(41);
{
  for (let v = 7; v <= 40; v += 1) {
    let rem = v << 12;
    for (let i = 17; i >= 12; i -= 1) {
      if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
    }
    QR_VERSION_WORDS[v] = (v << 12) | rem;
  }
}

const QR_FORMAT_TO_ECL = [1, 0, 3, 2]; // format bits 00->M(1), 01->L(0), 10->H(3), 11->Q(2)
const QR_ALPHANUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

function qrPopCount(x) {
  let c = 0;
  let v = x >>> 0;
  while (v) {
    v &= v - 1;
    c += 1;
  }
  return c;
}

function qrAlignmentCenters(version) {
  if (version <= 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const out = [6];
  for (let i = 0, pos = version * 4 + 10; i < numAlign - 1; i += 1, pos -= step) {
    out.splice(1, 0, pos);
  }
  return out;
}

function qrBuildFunctionMask(version) {
  const dim = version * 4 + 17;
  const mask = new Uint8Array(dim * dim);
  const fill = (r0, c0, h, w) => {
    for (let r = r0; r < r0 + h; r += 1) {
      if (r < 0 || r >= dim) continue;
      const off = r * dim;
      for (let c = c0; c < c0 + w; c += 1) {
        if (c >= 0 && c < dim) mask[off + c] = 1;
      }
    }
  };

  // Finder patterns + separators + format information strips
  fill(0, 0, 9, 9);
  fill(0, dim - 8, 9, 8);
  fill(dim - 8, 0, 8, 9);

  // Timing patterns
  fill(6, 0, 1, dim);
  fill(0, 6, dim, 1);

  // Alignment patterns
  const centers = qrAlignmentCenters(version);
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      fill(centers[i] - 2, centers[j] - 2, 5, 5);
    }
  }

  // Version information blocks (versions 7..40)
  if (version >= 7) {
    fill(0, dim - 11, 6, 3);
    fill(dim - 11, 0, 3, 6);
  }

  return mask;
}

function qrMaskBit(maskPattern, r, c) {
  switch (maskPattern) {
    case 0:
      return ((r + c) & 1) === 0;
    case 1:
      return (r & 1) === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5:
      return ((r * c) & 1) + ((r * c) % 3) === 0;
    case 6:
      return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0;
    case 7:
      return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
    default:
      return false;
  }
}

/* ==================== Matrix Format, Unmasking & Bitstream Decoding ==================== */

function qrReadFormatInfo(grid, dim) {
  let fmt1 = 0;
  const coords1 = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    fmt1 = (fmt1 << 1) | grid[coords1[i][0] * dim + coords1[i][1]];
  }

  let fmt2 = 0;
  for (let r = dim - 1; r >= dim - 7; r -= 1) {
    fmt2 = (fmt2 << 1) | grid[r * dim + 8];
  }
  for (let c = dim - 8; c < dim; c += 1) {
    fmt2 = (fmt2 << 1) | grid[8 * dim + c];
  }

  let bestDist = 4;
  let bestData = -1;
  for (let data = 0; data < 32; data += 1) {
    const word = QR_FORMAT_WORDS[data];
    const d1 = qrPopCount(fmt1 ^ word);
    if (d1 < bestDist) {
      bestDist = d1;
      bestData = data;
    }
    const d2 = qrPopCount(fmt2 ^ word);
    if (d2 < bestDist) {
      bestDist = d2;
      bestData = data;
    }
  }
  if (bestData < 0) return null;
  return {
    ecl: QR_FORMAT_TO_ECL[(bestData >>> 3) & 3],
    mask: bestData & 7,
  };
}

function qrReadVersionInfo(grid, dim) {
  const estVersion = (dim - 17) >> 2;
  if (estVersion < 7) return estVersion;

  let v1 = 0;
  for (let r = 5; r >= 0; r -= 1) {
    for (let c = dim - 9; c >= dim - 11; c -= 1) {
      v1 = (v1 << 1) | grid[r * dim + c];
    }
  }
  let v2 = 0;
  for (let c = 5; c >= 0; c -= 1) {
    for (let r = dim - 9; r >= dim - 11; r -= 1) {
      v2 = (v2 << 1) | grid[r * dim + c];
    }
  }

  let bestDist = 4;
  let bestVer = estVersion;
  for (let v = 7; v <= 40; v += 1) {
    const word = QR_VERSION_WORDS[v];
    const d1 = qrPopCount(v1 ^ word);
    if (d1 < bestDist) {
      bestDist = d1;
      bestVer = v;
    }
    const d2 = qrPopCount(v2 ^ word);
    if (d2 < bestDist) {
      bestDist = d2;
      bestVer = v;
    }
  }
  return bestVer;
}

function qrCharCountBits(version, mode) {
  const tier = version <= 9 ? 0 : version <= 26 ? 1 : 2;
  if (mode === 1) return [10, 12, 14][tier]; // Numeric
  if (mode === 2) return [9, 11, 13][tier]; // Alphanumeric
  if (mode === 4) return [8, 16, 16][tier]; // Byte
  if (mode === 8) return [8, 10, 12][tier]; // Kanji
  return 0;
}

function qrDecodeBitstream(dataBytes, version) {
  const totalBits = dataBytes.length * 8;
  let bitPos = 0;

  const readBits = (count) => {
    if (count === 0) return 0;
    if (bitPos + count > totalBits) return -1;
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const byteIdx = bitPos >> 3;
      const bitIdx = 7 - (bitPos & 7);
      val = (val << 1) | ((dataBytes[byteIdx] >>> bitIdx) & 1);
      bitPos += 1;
    }
    return val;
  };

  const chunks = [];
  const rawBytes = [];
  let eciCharset = "utf-8";
  const flushBytes = () => {
    if (rawBytes.length === 0) return;
    const arr = new Uint8Array(rawBytes);
    rawBytes.length = 0;
    try {
      chunks.push(new TextDecoder(eciCharset).decode(arr));
    } catch {
      chunks.push(new TextDecoder("utf-8").decode(arr));
    }
  };

  while (bitPos + 4 <= totalBits) {
    const mode = readBits(4);
    if (mode <= 0) break;

    if (mode === 7) {
      // ECI mode
      const first = readBits(8);
      if (first < 0) return null;
      let assignment = first;
      if ((first & 0x80) === 0) {
        assignment = first & 0x7f;
      } else if ((first & 0xc0) === 0x80) {
        const b2 = readBits(8);
        if (b2 < 0) return null;
        assignment = ((first & 0x3f) << 8) | b2;
      } else if ((first & 0xe0) === 0xc0) {
        const b2 = readBits(16);
        if (b2 < 0) return null;
        assignment = ((first & 0x1f) << 16) | b2;
      }
      flushBytes();
      eciCharset = assignment === 26 ? "utf-8" : assignment === 3 ? "iso-8859-1" : "utf-8";
      continue;
    }

    if (mode === 5 || mode === 9) continue; // FNC1
    if (mode === 3) {
      if (readBits(16) < 0) return null;
      continue;
    }

    const countBits = qrCharCountBits(version, mode);
    if (countBits === 0) return null;
    const count = readBits(countBits);
    if (count < 0) return null;

    if (mode === 4) {
      // Byte mode
      for (let i = 0; i < count; i += 1) {
        const b = readBits(8);
        if (b < 0) return null;
        rawBytes.push(b);
      }
    } else if (mode === 1) {
      // Numeric mode
      flushBytes();
      let rem = count;
      let str = "";
      while (rem >= 3) {
        const v = readBits(10);
        if (v < 0 || v >= 1000) return null;
        str += String(v).padStart(3, "0");
        rem -= 3;
      }
      if (rem === 2) {
        const v = readBits(7);
        if (v < 0 || v >= 100) return null;
        str += String(v).padStart(2, "0");
      } else if (rem === 1) {
        const v = readBits(4);
        if (v < 0 || v >= 10) return null;
        str += String(v);
      }
      chunks.push(str);
    } else if (mode === 2) {
      // Alphanumeric mode
      flushBytes();
      let rem = count;
      let str = "";
      while (rem >= 2) {
        const v = readBits(11);
        if (v < 0 || v >= 45 * 45) return null;
        str += QR_ALPHANUM[Math.floor(v / 45)] + QR_ALPHANUM[v % 45];
        rem -= 2;
      }
      if (rem === 1) {
        const v = readBits(6);
        if (v < 0 || v >= 45) return null;
        str += QR_ALPHANUM[v];
      }
      chunks.push(str);
    } else if (mode === 8) {
      // Kanji mode (Shift-JIS double-byte)
      flushBytes();
      const sjis = new Uint8Array(count * 2);
      for (let i = 0; i < count; i += 1) {
        const v = readBits(13);
        if (v < 0) return null;
        let code = (Math.floor(v / 0xc0) << 8) | (v % 0xc0);
        code += code < 0x1f00 ? 0x8140 : 0xc140;
        sjis[i * 2] = (code >>> 8) & 0xff;
        sjis[i * 2 + 1] = code & 0xff;
      }
      try {
        chunks.push(new TextDecoder("shift-jis").decode(sjis));
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  flushBytes();
  const text = chunks.join("");
  return text.length > 0 ? text : null;
}

/**
 * Decode a sampled boolean/0-1 QR module matrix (`dim * dim` row-major, `1` = dark module).
 */
export function decodeQrMatrix(grid, dim) {
  if (!grid || dim < 21 || dim > 177 || (dim - 17) % 4 !== 0) return null;
  const fmt = qrReadFormatInfo(grid, dim);
  if (!fmt) return null;

  const version = qrReadVersionInfo(grid, dim);
  if (version < 1 || version > 40 || version * 4 + 17 !== dim) return null;

  const funcMask = qrBuildFunctionMask(version);
  let dataModuleCount = 0;
  for (let i = 0; i < funcMask.length; i += 1) {
    if (funcMask[i] === 0) dataModuleCount += 1;
  }
  const rawCodewordCount = dataModuleCount >> 3;
  const rawCodewords = new Uint8Array(rawCodewordCount);

  // Read interleaved codewords in right-to-left 2-column zig-zag order.
  let cwIdx = 0;
  let curByte = 0;
  let bitCount = 0;
  let upward = true;
  for (let right = dim - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < dim; step += 1) {
      const r = upward ? dim - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        const idx = r * dim + c;
        if (funcMask[idx]) continue;
        const bit = grid[idx] ^ (qrMaskBit(fmt.mask, r, c) ? 1 : 0);
        curByte = (curByte << 1) | bit;
        bitCount += 1;
        if (bitCount === 8) {
          if (cwIdx < rawCodewordCount) rawCodewords[cwIdx] = curByte;
          cwIdx += 1;
          curByte = 0;
          bitCount = 0;
        }
      }
    }
    upward = !upward;
  }
  if (cwIdx !== rawCodewordCount) return null;

  // De-interleave RS blocks and correct errors.
  const ecPerBlock = QR_EC_PER_BLOCK[fmt.ecl][version - 1];
  const numBlocks = QR_NUM_BLOCKS[fmt.ecl][version - 1];
  const numShortBlocks = numBlocks - (rawCodewordCount % numBlocks);
  const shortBlockLen = Math.floor(rawCodewordCount / numBlocks);
  const shortDataLen = shortBlockLen - ecPerBlock;
  if (shortDataLen <= 0) return null;

  const blocks = [];
  for (let b = 0; b < numBlocks; b += 1) {
    const dataLen = b < numShortBlocks ? shortDataLen : shortDataLen + 1;
    blocks.push({ dataLen, buf: new Uint8Array(dataLen + ecPerBlock) });
  }

  let rawPos = 0;
  for (let i = 0; i < shortDataLen; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      blocks[b].buf[i] = rawCodewords[rawPos++];
    }
  }
  for (let b = numShortBlocks; b < numBlocks; b += 1) {
    blocks[b].buf[shortDataLen] = rawCodewords[rawPos++];
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      blocks[b].buf[blocks[b].dataLen + i] = rawCodewords[rawPos++];
    }
  }

  let totalDataBytes = 0;
  for (let b = 0; b < numBlocks; b += 1) {
    if (!qrRsCorrect(blocks[b].buf, ecPerBlock)) return null;
    totalDataBytes += blocks[b].dataLen;
  }

  const dataStream = new Uint8Array(totalDataBytes);
  let outPos = 0;
  for (let b = 0; b < numBlocks; b += 1) {
    dataStream.set(blocks[b].buf.subarray(0, blocks[b].dataLen), outPos);
    outPos += blocks[b].dataLen;
  }

  return qrDecodeBitstream(dataStream, version);
}

/* ==================== Adaptive Binarizer (ZXing HybridBinarizer Style) ==================== */

function qrBinarize(rgba, width, height, inverted = false) {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i += 1, j += 4) {
    // Rec. 601 integer luma; blend transparent pixels against white background.
    const a = rgba[j + 3];
    let lum = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    if (a < 255) {
      lum = (lum * a + 255 * (255 - a)) >> 8;
    }
    gray[i] = inverted ? 255 - lum : lum;
  }

  const blockSize = 8;
  const subW = Math.max(1, Math.ceil(width / blockSize));
  const subH = Math.max(1, Math.ceil(height / blockSize));
  const blackPoints = new Uint8Array(subW * subH);

  for (let by = 0; by < subH; by += 1) {
    let y0 = by * blockSize;
    if (y0 + blockSize > height) y0 = Math.max(0, height - blockSize);
    const yEnd = Math.min(height, y0 + blockSize);
    for (let bx = 0; bx < subW; bx += 1) {
      let x0 = bx * blockSize;
      if (x0 + blockSize > width) x0 = Math.max(0, width - blockSize);
      const xEnd = Math.min(width, x0 + blockSize);

      let sum = 0;
      let count = 0;
      let min = 255;
      let max = 0;
      for (let y = y0; y < yEnd; y += 1) {
        const row = y * width;
        for (let x = x0; x < xEnd; x += 1) {
          const v = gray[row + x];
          sum += v;
          count += 1;
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }

      let avg = count > 0 ? Math.floor(sum / count) : 128;
      if (max - min <= 24) {
        avg = min >> 1;
        if (by > 0 && bx > 0) {
          const neighborAvg =
            (blackPoints[(by - 1) * subW + bx] +
              2 * blackPoints[by * subW + (bx - 1)] +
              blackPoints[(by - 1) * subW + (bx - 1)]) >>
            2;
          if (min < neighborAvg) avg = neighborAvg;
        }
      }
      blackPoints[by * subW + bx] = avg;
    }
  }

  const bin = new Uint8Array(n);
  for (let by = 0; by < subH; by += 1) {
    const y0 = by * blockSize;
    const yEnd = Math.min(height, y0 + blockSize);
    const cy = Math.min(Math.max(by, 2), Math.max(0, subH - 3));
    const yMin = Math.max(0, cy - 2);
    const yMax = Math.min(subH - 1, cy + 2);
    for (let bx = 0; bx < subW; bx += 1) {
      const x0 = bx * blockSize;
      const xEnd = Math.min(width, x0 + blockSize);
      const cx = Math.min(Math.max(bx, 2), Math.max(0, subW - 3));
      const xMin = Math.max(0, cx - 2);
      const xMax = Math.min(subW - 1, cx + 2);

      let sum = 0;
      let cnt = 0;
      for (let ny = yMin; ny <= yMax; ny += 1) {
        const off = ny * subW;
        for (let nx = xMin; nx <= xMax; nx += 1) {
          sum += blackPoints[off + nx];
          cnt += 1;
        }
      }
      const threshold = cnt > 0 ? Math.floor(sum / cnt) : 128;
      for (let y = y0; y < yEnd; y += 1) {
        const row = y * width;
        for (let x = x0; x < xEnd; x += 1) {
          bin[row + x] = gray[row + x] <= threshold ? 1 : 0;
        }
      }
    }
  }

  return bin;
}

/* ==================== Finder Pattern & Alignment Pattern Locator ==================== */

function qrCheckFinderRatio(counts) {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  if (total < 7) return false;
  const mod = total / 7;
  const maxVar = mod * 0.56;
  return (
    Math.abs(counts[0] - mod) < maxVar &&
    Math.abs(counts[1] - mod) < maxVar &&
    Math.abs(counts[2] - 3 * mod) < 3 * maxVar &&
    Math.abs(counts[3] - mod) < maxVar &&
    Math.abs(counts[4] - mod) < maxVar
  );
}

function qrCrossCheckVertical(bin, width, height, startY, centerX, maxCenterCount, origTotal) {
  const cx = Math.floor(centerX);
  if (cx < 0 || cx >= width) return NaN;
  const c = [0, 0, 0, 0, 0];
  let y = startY;
  while (y >= 0 && bin[y * width + cx] === 1) {
    c[2] += 1;
    y -= 1;
  }
  if (y < 0 || c[2] === 0) return NaN;
  while (y >= 0 && bin[y * width + cx] === 0 && c[1] <= maxCenterCount) {
    c[1] += 1;
    y -= 1;
  }
  if (y < 0 || c[1] > maxCenterCount) return NaN;
  while (y >= 0 && bin[y * width + cx] === 1 && c[0] <= maxCenterCount) {
    c[0] += 1;
    y -= 1;
  }
  if (c[0] > maxCenterCount) return NaN;

  y = startY + 1;
  while (y < height && bin[y * width + cx] === 1) {
    c[2] += 1;
    y += 1;
  }
  if (y === height) return NaN;
  while (y < height && bin[y * width + cx] === 0 && c[3] <= maxCenterCount) {
    c[3] += 1;
    y += 1;
  }
  if (y === height || c[3] > maxCenterCount) return NaN;
  while (y < height && bin[y * width + cx] === 1 && c[4] <= maxCenterCount) {
    c[4] += 1;
    y += 1;
  }
  if (c[4] > maxCenterCount) return NaN;

  const total = c[0] + c[1] + c[2] + c[3] + c[4];
  if (5 * Math.abs(total - origTotal) >= 2 * origTotal) return NaN;
  return qrCheckFinderRatio(c) ? y - c[4] - c[3] - c[2] / 2 : NaN;
}

function qrCrossCheckHorizontal(bin, width, height, startX, centerY, maxCenterCount, origTotal) {
  const cy = Math.floor(centerY);
  if (cy < 0 || cy >= height) return NaN;
  const row = cy * width;
  const c = [0, 0, 0, 0, 0];
  let x = startX;
  while (x >= 0 && bin[row + x] === 1) {
    c[2] += 1;
    x -= 1;
  }
  if (x < 0 || c[2] === 0) return NaN;
  while (x >= 0 && bin[row + x] === 0 && c[1] <= maxCenterCount) {
    c[1] += 1;
    x -= 1;
  }
  if (x < 0 || c[1] > maxCenterCount) return NaN;
  while (x >= 0 && bin[row + x] === 1 && c[0] <= maxCenterCount) {
    c[0] += 1;
    x -= 1;
  }
  if (c[0] > maxCenterCount) return NaN;

  x = startX + 1;
  while (x < width && bin[row + x] === 1) {
    c[2] += 1;
    x += 1;
  }
  if (x === width) return NaN;
  while (x < width && bin[row + x] === 0 && c[3] <= maxCenterCount) {
    c[3] += 1;
    x += 1;
  }
  if (x === width || c[3] > maxCenterCount) return NaN;
  while (x < width && bin[row + x] === 1 && c[4] <= maxCenterCount) {
    c[4] += 1;
    x += 1;
  }
  if (c[4] > maxCenterCount) return NaN;

  const total = c[0] + c[1] + c[2] + c[3] + c[4];
  if (5 * Math.abs(total - origTotal) >= 2 * origTotal) return NaN;
  return qrCheckFinderRatio(c) ? x - c[4] - c[3] - c[2] / 2 : NaN;
}

function qrCrossCheckDiagonal(bin, width, height, centerY, centerX) {
  const cy = Math.floor(centerY);
  const cx = Math.floor(centerX);
  const c = [0, 0, 0, 0, 0];
  let i = 0;
  while (cy >= i && cx >= i && bin[(cy - i) * width + (cx - i)] === 1) {
    c[2] += 1;
    i += 1;
  }
  if (c[2] === 0) return false;
  while (cy >= i && cx >= i && bin[(cy - i) * width + (cx - i)] === 0) {
    c[1] += 1;
    i += 1;
  }
  if (c[1] === 0) return false;
  while (cy >= i && cx >= i && bin[(cy - i) * width + (cx - i)] === 1) {
    c[0] += 1;
    i += 1;
  }
  if (c[0] === 0) return false;

  i = 1;
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 1) {
    c[2] += 1;
    i += 1;
  }
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 0) {
    c[3] += 1;
    i += 1;
  }
  if (c[3] === 0) return false;
  while (cy + i < height && cx + i < width && bin[(cy + i) * width + (cx + i)] === 1) {
    c[4] += 1;
    i += 1;
  }
  if (c[4] === 0) return false;
  return qrCheckFinderRatio(c);
}

function qrFindFinderPatterns(bin, width, height, rowStep) {
  const candidates = [];
  const counts = [0, 0, 0, 0, 0];

  const handlePossibleCenter = (y, xEnd) => {
    const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
    const centerX0 = xEnd - counts[4] - counts[3] - counts[2] / 2;
    const centerY = qrCrossCheckVertical(bin, width, height, y, centerX0, counts[2], total);
    if (Number.isNaN(centerY)) return;
    const centerX = qrCrossCheckHorizontal(
      bin,
      width,
      height,
      Math.floor(centerX0),
      centerY,
      counts[2],
      total,
    );
    if (Number.isNaN(centerX)) return;
    if (!qrCrossCheckDiagonal(bin, width, height, centerY, centerX)) return;

    const estMod = total / 7;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (
        Math.abs(cand.y - centerY) <= estMod &&
        Math.abs(cand.x - centerX) <= estMod &&
        Math.abs(cand.mod - estMod) <= Math.max(1, cand.mod)
      ) {
        const nextCount = cand.count + 1;
        cand.x = (cand.x * cand.count + centerX) / nextCount;
        cand.y = (cand.y * cand.count + centerY) / nextCount;
        cand.mod = (cand.mod * cand.count + estMod) / nextCount;
        cand.count = nextCount;
        return;
      }
    }
    candidates.push({ x: centerX, y: centerY, mod: estMod, count: 1 });
  };

  for (let y = rowStep - 1; y < height; y += rowStep) {
    counts[0] = counts[1] = counts[2] = counts[3] = counts[4] = 0;
    let state = 0;
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (bin[row + x] === 1) {
        if ((state & 1) === 1) state += 1;
        counts[state] += 1;
      } else if ((state & 1) === 0) {
        if (state === 4) {
          if (qrCheckFinderRatio(counts)) {
            handlePossibleCenter(y, x);
            state = 0;
            counts[0] = counts[1] = counts[2] = counts[3] = counts[4] = 0;
          } else {
            counts[0] = counts[2];
            counts[1] = counts[3];
            counts[2] = counts[4];
            counts[3] = 1;
            counts[4] = 0;
            state = 3;
          }
        } else {
          state += 1;
          counts[state] += 1;
        }
      } else {
        counts[state] += 1;
      }
    }
    if (state === 4 && qrCheckFinderRatio(counts)) {
      handlePossibleCenter(y, width);
    }
  }

  return candidates;
}

function qrDist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function qrSelectFinderTriples(candidates) {
  if (candidates.length < 3) return [];
  const pool = [...candidates].sort((a, b) => b.count - a.count).slice(0, 18);
  const triples = [];

  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      for (let k = j + 1; k < pool.length; k += 1) {
        const a = pool[i];
        const b = pool[j];
        const c = pool[k];
        const modMin = Math.min(a.mod, b.mod, c.mod);
        const modMax = Math.max(a.mod, b.mod, c.mod);
        if (modMax > modMin * 2.1) continue;

        const dab = qrDist(a, b);
        const dbc = qrDist(b, c);
        const dac = qrDist(a, c);
        let tl;
        let p1;
        let p2;
        let leg1;
        let leg2;
        let hyp;
        if (dbc >= dab && dbc >= dac) {
          tl = a;
          p1 = b;
          p2 = c;
          leg1 = dab;
          leg2 = dac;
          hyp = dbc;
        } else if (dac >= dab && dac >= dbc) {
          tl = b;
          p1 = a;
          p2 = c;
          leg1 = dab;
          leg2 = dbc;
          hyp = dac;
        } else {
          tl = c;
          p1 = a;
          p2 = b;
          leg1 = dac;
          leg2 = dbc;
          hyp = dab;
        }

        if (leg1 < modMin * 10 || leg2 < modMin * 10) continue;
        const legDiff = Math.abs(leg1 - leg2) / Math.max(leg1, leg2);
        if (legDiff > 0.35) continue;
        const expectedHyp = Math.hypot(leg1, leg2);
        const hypErr = Math.abs(hyp - expectedHyp) / expectedHyp;
        if (hypErr > 0.22) continue;

        // Order TR and BL via 2D cross product (screen coords +Y down): (TR - TL) x (BL - TL) > 0
        const cross = (p1.x - tl.x) * (p2.y - tl.y) - (p1.y - tl.y) * (p2.x - tl.x);
        const tr = cross >= 0 ? p1 : p2;
        const bl = cross >= 0 ? p2 : p1;
        const avgMod = (tl.mod + tr.mod + bl.mod) / 3;
        const modSpread = (modMax - modMin) / avgMod;
        const score =
          legDiff * 2 + hypErr * 3 + modSpread - Math.min(12, a.count + b.count + c.count) * 0.03;
        triples.push({ tl, tr, bl, avgMod, score });
      }
    }
  }

  triples.sort((u, v) => u.score - v.score);
  return triples.slice(0, 6);
}

function qrVerifyAlign5x5(bin, width, height, cx, cy, mod) {
  const sample = (dx, dy) => {
    const px = Math.round(cx + dx * mod);
    const py = Math.round(cy + dy * mod);
    if (px < 0 || px >= width || py < 0 || py >= height) return -1;
    return bin[py * width + px];
  };
  // Inner 3x3 white ring corners must be light (0)
  let whiteHits = 0;
  for (const sy of [-1, 1]) {
    for (const sx of [-1, 1]) {
      if (sample(sx, sy) === 0) whiteHits += 1;
    }
  }
  if (whiteHits < 4) return false;
  // Outer 5x5 dark border (4 cardinals + 4 corners): allow at most 1 missed corner from blur/noise
  let darkHits = 0;
  const outer = [
    [-2, 0],
    [2, 0],
    [0, -2],
    [0, 2],
    [-2, -2],
    [2, -2],
    [-2, 2],
    [2, 2],
  ];
  for (let i = 0; i < outer.length; i += 1) {
    if (sample(outer[i][0], outer[i][1]) === 1) darkHits += 1;
  }
  return darkHits >= 7;
}

function qrFindAlignmentPatterns(bin, width, height, estX, estY, mod, radiusFactor) {
  const rad = Math.max(8, Math.round(mod * radiusFactor));
  const x0 = Math.max(0, Math.floor(estX - rad));
  const x1 = Math.min(width - 1, Math.ceil(estX + rad));
  const y0 = Math.max(0, Math.floor(estY - rad));
  const y1 = Math.min(height - 1, Math.ceil(estY + rad));
  const maxVar = mod * 0.72;

  const isAlignRatio = (c) =>
    c[0] > 0 &&
    c[1] > 0 &&
    c[2] > 0 &&
    Math.abs(c[0] - mod) < maxVar &&
    Math.abs(c[1] - mod) < maxVar &&
    Math.abs(c[2] - mod) < maxVar;

  const found = [];

  for (let y = y0; y <= y1; y += 1) {
    const row = y * width;
    const c = [0, 0, 0];
    let state = 0; // 0: white, 1: black center, 2: white
    for (let x = x0; x <= x1; x += 1) {
      const dark = bin[row + x] === 1;
      if (!dark) {
        if (state === 1) state = 2;
        c[state] += 1;
      } else if (state === 0) {
        if (c[0] > 0) {
          state = 1;
          c[1] = 1;
        }
      } else if (state === 1) {
        c[1] += 1;
      } else {
        if (isAlignRatio(c)) {
          const cx = x - c[2] - c[1] / 2;
          const ix = Math.floor(cx);
          // Vertical cross-check for W:B:W = 1:1:1
          let vc0 = 0;
          let vc1 = 0;
          let vc2 = 0;
          let vy = y;
          while (vy >= y0 && bin[vy * width + ix] === 1) {
            vc1 += 1;
            vy -= 1;
          }
          while (vy >= y0 && bin[vy * width + ix] === 0 && vc0 < mod * 2.5) {
            vc0 += 1;
            vy -= 1;
          }
          const topDark = vy >= 0 && bin[vy * width + ix] === 1;
          vy = y + 1;
          while (vy <= y1 && bin[vy * width + ix] === 1) {
            vc1 += 1;
            vy += 1;
          }
          while (vy <= y1 && bin[vy * width + ix] === 0 && vc2 < mod * 2.5) {
            vc2 += 1;
            vy += 1;
          }
          const botDark = vy < height && bin[vy * width + ix] === 1;
          if (topDark && botDark && isAlignRatio([vc0, vc1, vc2])) {
            const cy = vy - vc2 - vc1 / 2;
            const localMod = (c[0] + c[1] + c[2] + vc0 + vc1 + vc2) / 6;
            if (qrVerifyAlign5x5(bin, width, height, cx, cy, localMod)) {
              let merged = false;
              for (let i = 0; i < found.length; i += 1) {
                const f = found[i];
                if (Math.abs(f.x - cx) <= localMod && Math.abs(f.y - cy) <= localMod) {
                  const n = f.count + 1;
                  f.x = (f.x * f.count + cx) / n;
                  f.y = (f.y * f.count + cy) / n;
                  f.count = n;
                  merged = true;
                  break;
                }
              }
              if (!merged) {
                found.push({ x: cx, y: cy, count: 1, dist: Math.hypot(cx - estX, cy - estY) });
              }
            }
          }
        }
        c[0] = c[2];
        c[1] = 1;
        c[2] = 0;
        state = 1;
      }
    }
  }
  found.sort((a, b) => a.dist - b.dist);
  return found.slice(0, 4);
}

/* ==================== Projective Homography & Grid Sampler ==================== */

function qrSquareToQuad(x0, y0, x1, y1, x2, y2, x3, y3) {
  const dx3 = x0 - x1 + x2 - x3;
  const dy3 = y0 - y1 + y2 - y3;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    return [x1 - x0, x2 - x1, x0, y1 - y0, y2 - y1, y0, 0, 0, 1];
  }
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const denom = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(denom) < 1e-9) return null;
  const a13 = (dx3 * dy2 - dx2 * dy3) / denom;
  const a23 = (dx1 * dy3 - dx3 * dy1) / denom;
  return [
    x1 - x0 + a13 * x1,
    x3 - x0 + a23 * x3,
    x0,
    y1 - y0 + a13 * y1,
    y3 - y0 + a23 * y3,
    y0,
    a13,
    a23,
    1,
  ];
}

function qrAdjugate3(m) {
  return [
    m[4] * m[8] - m[5] * m[7],
    m[2] * m[7] - m[1] * m[8],
    m[1] * m[5] - m[2] * m[4],
    m[5] * m[6] - m[3] * m[8],
    m[0] * m[8] - m[2] * m[6],
    m[2] * m[3] - m[0] * m[5],
    m[3] * m[7] - m[4] * m[6],
    m[1] * m[6] - m[0] * m[7],
    m[0] * m[4] - m[1] * m[3],
  ];
}

function qrMul3(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function qrQuadToQuad(src, dst) {
  const s2qSrc = qrSquareToQuad(src[0], src[1], src[2], src[3], src[4], src[5], src[6], src[7]);
  const s2qDst = qrSquareToQuad(dst[0], dst[1], dst[2], dst[3], dst[4], dst[5], dst[6], dst[7]);
  if (!s2qSrc || !s2qDst) return null;
  return qrMul3(s2qDst, qrAdjugate3(s2qSrc));
}

function qrSampleGrid(bin, width, height, dim, homography) {
  const grid = new Uint8Array(dim * dim);
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = homography;
  for (let r = 0; r < dim; r += 1) {
    const sy = r + 0.5;
    const rowOff = r * dim;
    for (let c = 0; c < dim; c += 1) {
      const sx = c + 0.5;
      const w = m6 * sx + m7 * sy + m8;
      if (Math.abs(w) < 1e-9) return null;
      const px = Math.floor((m0 * sx + m1 * sy + m2) / w);
      const py = Math.floor((m3 * sx + m4 * sy + m5) / w);
      if (px < 0 || px >= width || py < 0 || py >= height) return null;
      grid[rowOff + c] = bin[py * width + px];
    }
  }
  return grid;
}

function qrTransposeGrid(grid, dim) {
  const out = new Uint8Array(dim * dim);
  for (let r = 0; r < dim; r += 1) {
    for (let c = 0; c < dim; c += 1) {
      out[c * dim + r] = grid[r * dim + c];
    }
  }
  return out;
}

function qrTryDecodeTriple(bin, width, height, triple) {
  const { tl, tr, bl, avgMod } = triple;
  const dTop = qrDist(tl, tr) / avgMod;
  const dLeft = qrDist(tl, bl) / avgMod;
  const rawDim = Math.round((dTop + dLeft) / 2) + 7;
  let estDim = rawDim - ((rawDim - 17) % 4);
  if ((rawDim - 17) % 4 >= 2) estDim += 4;
  estDim = Math.min(177, Math.max(21, estDim));

  const dimsToTry = [estDim];
  if (estDim - 4 >= 21) dimsToTry.push(estDim - 4);
  if (estDim + 4 <= 177) dimsToTry.push(estDim + 4);

  for (const dim of dimsToTry) {
    const transforms = [];
    if (dim >= 25) {
      const corr = (dim - 10) / (dim - 7);
      const estAx = tl.x + (tr.x - tl.x + bl.x - tl.x) * corr;
      const estAy = tl.y + (tr.y - tl.y + bl.y - tl.y) * corr;
      const estAlignMod = Math.max(avgMod * 0.55, Math.min(avgMod * 1.9, tr.mod + bl.mod - tl.mod));
      let aligns = qrFindAlignmentPatterns(bin, width, height, estAx, estAy, estAlignMod, 5);
      if (aligns.length === 0) {
        aligns = qrFindAlignmentPatterns(bin, width, height, estAx, estAy, estAlignMod, 12);
      }
      for (const align of aligns) {
        const h = qrQuadToQuad(
          [3.5, 3.5, dim - 3.5, 3.5, dim - 6.5, dim - 6.5, 3.5, dim - 3.5],
          [tl.x, tl.y, tr.x, tr.y, align.x, align.y, bl.x, bl.y],
        );
        if (h) transforms.push(h);
      }
    }

    // Fallback 3-point affine transform (always valid for V1 and straight screenshots).
    const brX = tr.x + bl.x - tl.x;
    const brY = tr.y + bl.y - tl.y;
    const affine = qrQuadToQuad(
      [3.5, 3.5, dim - 3.5, 3.5, dim - 3.5, dim - 3.5, 3.5, dim - 3.5],
      [tl.x, tl.y, tr.x, tr.y, brX, brY, bl.x, bl.y],
    );
    if (affine) transforms.push(affine);

    for (const h of transforms) {
      const grid = qrSampleGrid(bin, width, height, dim, h);
      if (!grid) continue;
      const decoded = decodeQrMatrix(grid, dim);
      if (decoded !== null) return decoded;
      const mirrored = decodeQrMatrix(qrTransposeGrid(grid, dim), dim);
      if (mirrored !== null) return mirrored;
    }
  }
  return null;
}

function qrDecodeBinary(bin, width, height) {
  const fastStep = Math.max(1, Math.min(3, Math.floor(height / 320)));
  const steps = fastStep > 1 ? [fastStep, 1] : [1];
  for (const step of steps) {
    const candidates = qrFindFinderPatterns(bin, width, height, step);
    const triples = qrSelectFinderTriples(candidates);
    for (const triple of triples) {
      const result = qrTryDecodeTriple(bin, width, height, triple);
      if (result !== null) return result;
    }
  }
  return null;
}

/**
 * Decode a QR code from raw RGBA pixel data (`Uint8ClampedArray` / `Uint8Array`, `4 * width * height`).
 * Returns the decoded UTF-8 text string or `null` if no valid QR code was found.
 */
export function decodeQrFromRgba(rgba, width, height) {
  if (!rgba || width < 21 || height < 21 || rgba.length < width * height * 4) return null;
  const normal = qrBinarize(rgba, width, height, false);
  const direct = qrDecodeBinary(normal, width, height);
  if (direct !== null) return direct;

  // Retry inverted polarity for light-on-dark QR renders.
  const inverted = qrBinarize(rgba, width, height, true);
  return qrDecodeBinary(inverted, width, height);
}

/* ==================== Browser Helpers (Native BarcodeDetector + Pure-JS Fallback) ==================== */

let cachedNativeDetectorPromise = null;

function getNativeQrDetector() {
  if (cachedNativeDetectorPromise) return cachedNativeDetectorPromise;
  cachedNativeDetectorPromise = (async () => {
    if (typeof globalThis.BarcodeDetector !== "function") return null;
    try {
      if (typeof globalThis.BarcodeDetector.getSupportedFormats === "function") {
        const formats = await globalThis.BarcodeDetector.getSupportedFormats();
        if (!Array.isArray(formats) || !formats.includes("qr_code")) return null;
      }
      return new globalThis.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      return null;
    }
  })();
  return cachedNativeDetectorPromise;
}

function qrReadCanvasRgba(source, srcW, srcH, maxDim, canvasRef) {
  const scale = maxDim > 0 && Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = canvasRef || document.createElement("canvas");
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = scale < 1;
  ctx.drawImage(source, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h);
  return { data: imgData.data, width: w, height: h };
}

/**
 * Decode a QR code from an `HTMLVideoElement`, `HTMLImageElement`, `ImageBitmap`, or `HTMLCanvasElement`.
 * Prefers native `BarcodeDetector` and transparently falls back to pure-JS `decodeQrFromRgba`.
 */
export async function decodeQrFromSource(
  source,
  { maxDim = 960, canvas = null, multiScale = false } = {},
) {
  if (!source) return null;

  const detector = await getNativeQrDetector();
  if (detector) {
    try {
      const results = await detector.detect(source);
      if (Array.isArray(results)) {
        for (const item of results) {
          if (item && typeof item.rawValue === "string" && item.rawValue.trim()) {
            return item.rawValue.trim();
          }
        }
      }
    } catch {
      // Fall through to pure-JS decoder.
    }
  }

  const srcW = source.videoWidth || source.naturalWidth || source.width || 0;
  const srcH = source.videoHeight || source.naturalHeight || source.height || 0;
  if (srcW < 21 || srcH < 21) return null;

  const dims = multiScale
    ? Math.max(srcW, srcH) <= 1600
      ? [0, 960]
      : [1400, 2400, 900]
    : [maxDim];

  for (const limit of dims) {
    const frame = qrReadCanvasRgba(source, srcW, srcH, limit, canvas);
    if (!frame) continue;
    const text = decodeQrFromRgba(frame.data, frame.width, frame.height);
    if (text !== null) return text;
  }
  return null;
}

/**
 * Decode a QR code from a user-selected image `File` / `Blob`.
 */
export async function decodeQrFromImageFile(file) {
  if (!file) return null;
  if (typeof createImageBitmap === "function") {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file);
      return await decodeQrFromSource(bitmap, { multiScale: true });
    } catch {
      // Fall back to HTMLImageElement below.
    } finally {
      try {
        bitmap?.close?.();
      } catch {
        // ignore
      }
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image"));
      el.src = url;
    });
    return await decodeQrFromSource(img, { multiScale: true });
  } finally {
    URL.revokeObjectURL(url);
  }
}
