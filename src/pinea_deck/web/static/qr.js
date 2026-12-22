(() => {
  "use strict";

  // ISO/IEC 18004: QR Code Version 1-6, ECC Level M (Byte Mode, up to 106 UTF-8 bytes)
  const VERSION_SPECS = [
    null,
    { version: 1, size: 21, totalData: 16, blocks: 1, dataPerBlock: 16, ecPerBlock: 10, align: [] },
    { version: 2, size: 25, totalData: 28, blocks: 1, dataPerBlock: 28, ecPerBlock: 16, align: [6, 18] },
    { version: 3, size: 29, totalData: 44, blocks: 1, dataPerBlock: 44, ecPerBlock: 26, align: [6, 22] },
    { version: 4, size: 33, totalData: 64, blocks: 2, dataPerBlock: 32, ecPerBlock: 18, align: [6, 26] },
    { version: 5, size: 37, totalData: 86, blocks: 2, dataPerBlock: 43, ecPerBlock: 24, align: [6, 30] },
    { version: 6, size: 41, totalData: 108, blocks: 4, dataPerBlock: 27, ecPerBlock: 16, align: [6, 34] },
  ];

  // GF(256) 指数与对数查表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11D）
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let val = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = val;
      GF_LOG[val] = i;
      val <<= 1;
      if (val & 0x100) {
        val ^= 0x11d;
      }
    }
    for (let i = 255; i < 512; i += 1) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i += 1) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecCount - 1; j += 1) {
        rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      }
      rem[ecCount - 1] = gfMul(gen[ecCount], factor);
    }
    return rem;
  }

  function utf8Bytes(text) {
    const str = String(text || "");
    if (typeof TextEncoder === "function") {
      return new TextEncoder().encode(str);
    }
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
      let code = str.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function selectVersionSpec(byteLength) {
    for (let v = 1; v < VERSION_SPECS.length; v += 1) {
      const spec = VERSION_SPECS[v];
      // 4-bit Byte Mode + 8-bit length + byteLength * 8 bits <= totalData * 8 bits
      if (byteLength <= spec.totalData - 2) {
        return spec;
      }
    }
    throw new Error(`二维码内容过长（${byteLength} 字节，当前最大支持 106 字节）`);
  }

  function buildDataCodewords(bytes, spec) {
    const bits = [];
    const pushBits = (val, count) => {
      for (let i = count - 1; i >= 0; i -= 1) {
        bits.push((val >>> i) & 1);
      }
    };

    // Byte Mode 标识 (0100) + 8 位字节数 + 数据负载
    pushBits(0b0100, 4);
    pushBits(bytes.length, 8);
    for (let i = 0; i < bytes.length; i += 1) {
      pushBits(bytes[i], 8);
    }

    const totalBits = spec.totalData * 8;
    const termLen = Math.min(4, totalBits - bits.length);
    for (let i = 0; i < termLen; i += 1) {
      bits.push(0);
    }
    while (bits.length % 8 !== 0) {
      bits.push(0);
    }

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j += 1) {
        b = (b << 1) | bits[i + j];
      }
      codewords.push(b);
    }

    let padIndex = 0;
    while (codewords.length < spec.totalData) {
      codewords.push(padIndex % 2 === 0 ? 0xec : 0x11);
      padIndex += 1;
    }
    return new Uint8Array(codewords);
  }

  function interleaveBlocks(dataCodewords, spec) {
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < spec.blocks; b += 1) {
      const slice = dataCodewords.subarray(offset, offset + spec.dataPerBlock);
      offset += spec.dataPerBlock;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
    }

    const interleaved = [];
    for (let i = 0; i < spec.dataPerBlock; i += 1) {
      for (let b = 0; b < spec.blocks; b += 1) {
        interleaved.push(dataBlocks[b][i]);
      }
    }
    for (let i = 0; i < spec.ecPerBlock; i += 1) {
      for (let b = 0; b < spec.blocks; b += 1) {
        interleaved.push(ecBlocks[b][i]);
      }
    }
    return new Uint8Array(interleaved);
  }

  function createMatrix(size) {
    const modules = new Array(size);
    const isFunc = new Array(size);
    for (let r = 0; r < size; r += 1) {
      modules[r] = new Uint8Array(size);
      isFunc[r] = new Uint8Array(size);
    }
    return { modules, isFunc };
  }

  function setFuncModule(grid, r, c, dark) {
    const size = grid.modules.length;
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid.modules[r][c] = dark ? 1 : 0;
    grid.isFunc[r][c] = 1;
  }

  function drawFinderPattern(grid, topRow, leftCol) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = topRow + dr;
        const c = leftCol + dc;
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inBox &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFuncModule(grid, r, c, dark);
      }
    }
  }

  function drawAlignmentPattern(grid, centerRow, centerCol) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFuncModule(grid, centerRow + dr, centerCol + dc, dist !== 1);
      }
    }
  }

  function reserveFunctionPatterns(grid, spec) {
    const size = spec.size;
    // 三个定位图形及其 1 模块白边分隔符
    drawFinderPattern(grid, 0, 0);
    drawFinderPattern(grid, 0, size - 7);
    drawFinderPattern(grid, size - 7, 0);

    // 时序图形（行 6 / 列 6）
    for (let i = 8; i < size - 8; i += 1) {
      setFuncModule(grid, 6, i, i % 2 === 0);
      setFuncModule(grid, i, 6, i % 2 === 0);
    }

    // 对齐图形（Version 2-6）
    if (spec.align.length > 0) {
      for (const r of spec.align) {
        for (const c of spec.align) {
          if (grid.isFunc[r][c]) continue;
          drawAlignmentPattern(grid, r, c);
        }
      }
    }

    // 固定深色模块
    setFuncModule(grid, size - 8, 8, true);

    // 预留格式信息 15 位双副本位置
    for (let i = 0; i <= 8; i += 1) {
      if (i !== 6) {
        setFuncModule(grid, 8, i, false);
        setFuncModule(grid, i, 8, false);
      }
    }
    for (let i = size - 8; i < size; i += 1) {
      setFuncModule(grid, 8, i, false);
      if (i > size - 8) {
        setFuncModule(grid, i, 8, false);
      }
    }
  }

  function placeDataBits(grid, codewords) {
    const size = grid.modules.length;
    const totalBits = codewords.length * 8;
    let bitIdx = 0;
    let upward = true;

    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
      if (rightCol === 6) {
        rightCol = 5;
      }
      for (let step = 0; step < size; step += 1) {
        const r = upward ? size - 1 - step : step;
        for (let offset = 0; offset < 2; offset += 1) {
          const c = rightCol - offset;
          if (grid.isFunc[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx += 1;
          }
          grid.modules[r][c] = bit;
        }
      }
      upward = !upward;
    }
  }

  function maskBit(maskId, r, c) {
    switch (maskId) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default:
        return false;
    }
  }

  function computeFormatBits(maskId) {
    // ECC Level M 格式标识为 00，后接 3 位掩码编号
    const data = (0b00 << 3) | (maskId & 0b111);
    let rem = data << 10;
    const gen = 0x537;
    for (let i = 14; i >= 10; i -= 1) {
      if ((rem >>> i) & 1) {
        rem ^= gen << (i - 10);
      }
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function writeFormatBits(modules, maskId) {
    const size = modules.length;
    const fmt = computeFormatBits(maskId);
    const getBit = (idx) => (fmt >>> idx) & 1;

    // 副本 1：左上定位图形周边（b14 -> b0）
    const topLeftCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i += 1) {
      const [r, c] = topLeftCoords[i];
      modules[r][c] = getBit(14 - i);
    }

    // 副本 2：左下（b14..b8）+ 右上（b7..b0）
    for (let i = 0; i < 7; i += 1) {
      modules[size - 1 - i][8] = getBit(14 - i);
    }
    for (let i = 0; i < 8; i += 1) {
      modules[8][size - 8 + i] = getBit(7 - i);
    }
  }

  function cloneAndApplyMask(grid, maskId) {
    const size = grid.modules.length;
    const out = new Array(size);
    for (let r = 0; r < size; r += 1) {
      const row = new Uint8Array(size);
      for (let c = 0; c < size; c += 1) {
        const val = grid.modules[r][c];
        row[c] = grid.isFunc[r][c] ? val : (maskBit(maskId, r, c) ? val ^ 1 : val);
      }
      out[r] = row;
    }
    writeFormatBits(out, maskId);
    return out;
  }

  function countFinderLikePatterns(line) {
    let penalty = 0;
    const len = line.length;
    for (let i = 0; i <= len - 11; i += 1) {
      const a =
        line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 &&
        line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 0 &&
        line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0;
      const b =
        line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 &&
        line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 &&
        line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1;
      if (a || b) {
        penalty += 40;
      }
    }
    return penalty;
  }

  function evaluatePenalty(modules) {
    const size = modules.length;
    let penalty = 0;
    let darkCount = 0;

    // 规则 N1（连续同色）与 N3（类定位图形）按行/列扫描
    const colBuf = new Uint8Array(size);
    for (let r = 0; r < size; r += 1) {
      const row = modules[r];
      let runColor = row[0];
      let runLen = 1;
      darkCount += row[0];
      for (let c = 1; c < size; c += 1) {
        darkCount += row[c];
        if (row[c] === runColor) {
          runLen += 1;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runColor = row[c];
          runLen = 1;
        }
      }
      penalty += countFinderLikePatterns(row);
    }

    for (let c = 0; c < size; c += 1) {
      let runColor = modules[0][c];
      let runLen = 1;
      colBuf[0] = modules[0][c];
      for (let r = 1; r < size; r += 1) {
        const val = modules[r][c];
        colBuf[r] = val;
        if (val === runColor) {
          runLen += 1;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runColor = val;
          runLen = 1;
        }
      }
      penalty += countFinderLikePatterns(colBuf);
    }

    // 规则 N2（2x2 同色块）
    for (let r = 0; r < size - 1; r += 1) {
      for (let c = 0; c < size - 1; c += 1) {
        const v = modules[r][c];
        if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    // 规则 N4（深色占比偏离 50%）
    const total = size * size;
    const pct = (darkCount * 100) / total;
    const k = Math.floor(Math.abs(pct - 50) / 5);
    penalty += k * 10;

    return penalty;
  }

  function encode(text) {
    const bytes = utf8Bytes(text);
    const spec = selectVersionSpec(bytes.length);
    const dataCodewords = buildDataCodewords(bytes, spec);
    const finalCodewords = interleaveBlocks(dataCodewords, spec);
    const grid = createMatrix(spec.size);
    reserveFunctionPatterns(grid, spec);
    placeDataBits(grid, finalCodewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestModules = null;
    for (let maskId = 0; maskId < 8; maskId += 1) {
      const candidate = cloneAndApplyMask(grid, maskId);
      const score = evaluatePenalty(candidate);
      if (score < bestScore) {
        bestScore = score;
        bestMask = maskId;
        bestModules = candidate;
      }
    }

    return {
      version: spec.version,
      size: spec.size,
      mask: bestMask,
      modules: bestModules,
    };
  }

  function renderToCanvas(canvas, text, options = {}) {
    if (!canvas || typeof canvas.getContext !== "function") {
      throw new Error("无效的二维码 Canvas 元素");
    }
    const quietZone = Number.isInteger(options.quietZone) && options.quietZone >= 4 ? options.quietZone : 4;
    const fgColor = options.fgColor || "#000000";
    const bgColor = options.bgColor || "#FFFFFF";

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法获取 Canvas 2D 渲染上下文");
    }

    const width = canvas.width || 220;
    const height = canvas.height || 220;
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    const trimmed = String(text || "").trim();
    if (!trimmed) {
      return null;
    }

    const qr = encode(trimmed);
    const totalModules = qr.size + quietZone * 2;
    const canvasSpan = Math.min(width, height);
    const scale = Math.max(1, Math.floor(canvasSpan / totalModules));
    const drawSpan = totalModules * scale;
    const originX = Math.floor((width - drawSpan) / 2);
    const originY = Math.floor((height - drawSpan) / 2);

    ctx.fillStyle = fgColor;
    for (let r = 0; r < qr.size; r += 1) {
      const row = qr.modules[r];
      for (let c = 0; c < qr.size; c += 1) {
        if (row[c]) {
          ctx.fillRect(
            originX + (c + quietZone) * scale,
            originY + (r + quietZone) * scale,
            scale,
            scale,
          );
        }
      }
    }

    return {
      version: qr.version,
      size: qr.size,
      mask: qr.mask,
      scale,
      quietZone,
      modules: qr.modules,
    };
  }

  const root = typeof window !== "undefined" ? window : globalThis;
  root.PineaQR = {
    encode,
    renderToCanvas,
  };
})();
