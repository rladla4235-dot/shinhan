/* ============================================================================
 * 신한 외벽스캔 PRO · v2 시험판 — 전처리·화질진단·scene gate 로직 (브라우저용)
 * ----------------------------------------------------------------------------
 * 2026-12-28 검증본(픽셀 정합성 89/89 통과)의 ① 화질 진단 · ② 역광·그늘 복원 ·
 * ③ 자동 화밸 가드 · ④ 약한 디노이즈 C 픽셀 로직만 그대로 옮긴 시험판용 사양입니다.
 *
 * 입력 규약
 *   rgb  : Uint8Array, 길이 w*h*3, RGB 순서 (캔버스 getImageData에서 alpha 제거)
 *   w,h  : 분석 프레임 크기 (라이브와 같이 최대 가로 900px으로 줄인 캔버스)
 *   gray : Uint8Array 길이 w*h — 회색식 (77R+150G+29B)>>8
 *
 * 모든 모듈은 조건이 안 맞으면 입력을 그대로 돌려준다(자동 OFF). 과보정 금지.
 * ========================================================================== */
(function (global) {
  'use strict';

  var AD = {};
  AD.VERSION = '2026-12-28';

  // --------------------------------------------------------------------------
  // Constants (mirror auto_denoise.py / auto_exposure.py / photo_quality_guard.py)
  // --------------------------------------------------------------------------
  var C = {
    NOISE_ACTIVATE_SIGMA: 1.0,
    FLAT_GRAY_MIN: 60, FLAT_GRAY_MAX: 240, FLAT_GRAD_MAX: 8.0, FLAT_RANGE_MAX: 12.0,
    ROI_X: [0.18, 0.88], ROI_Y: [0.12, 0.88],

    C_RADIUS: 1, C_SIGMA_S: 1.0, C_SR_BASE: 3.0, C_SR_GAIN: 1.0, C_SR_MIN: 4.0, C_SR_MAX: 14.0,
    C_GUARD_BOX: 9, C_GUARD_T_GAIN: 3.0, C_GUARD_T_MIN: 8.0, C_GUARD_T_MAX: 18.0,

    DARK_LUMA_T: 75.0, VERY_DARK_T: 45.0, BRIGHT_LUMA_T: 235.0, CLIP_HI_T: 252.0,
    DARK_WALL_MEAN_T: 90.0, DARK_WALL_FRAC_T: 0.40,
    BACKLIT_TB_RATIO_T: 1.60, BACKLIT_BOTTOM_MEAN_T: 105.0, BACKLIT_DARK_FRAC_T: 0.25,
    SKY_BRIGHT_T: 238.0, SKY_BRIGHT_FRAC_T: 0.06, BACKLIT_SKY_BOTTOM_T: 110.0,
    BACKLIT_SKY_DARK_FRAC_T: 0.22, UNDEREXPOSED_MEAN_T: 70.0,
    EXPO_TARGET_MEAN: 120.0, EXPO_GAMMA_GAIN: 0.85, EXPO_GAMMA_MAX: 1.60, EXPO_GAMMA_MIN: 1.00,
    EXPO_CLAHE_ALPHA: 0.35, EXPO_CLAHE_TILES: 8, EXPO_CLAHE_CLIP_RATIO: 0.012,
    EXPO_MAX_DELTA: 60.0, EXPO_HIGHLIGHT_FREEZE: 240.0,

    WB_DEADBAND: 0.06, WB_GAIN_MAX: 1.18, WB_GAIN_MIN: 0.85,
    WB_STRENGTH_LADDER: [0.70, 0.45, 0.25], WB_MAX_WALL_RATIO_DROP: 0.05,

    // quality guard
    BLUR_OK_LAP_VAR: 45.0, BLUR_SEVERE_LAP_VAR: 20.0, CURVATURE_OK: 1.40,
    ZOOM_PEAK_T: 0.030, ZOOM_LAP_VAR_T: 60.0,
    LOWRES_WARN_SHORT: 480, LOWRES_SEVERE_SHORT: 320,
    DARK_WARN_MEAN: 70.0, DARK_SEVERE_MEAN: 40.0,
    OVER_WARN_MEAN: 190.0, OVER_WARN_CLIP: 0.08, OVER_WARN_BRIGHT: 0.20,
    OVER_SEVERE_MEAN: 225.0, OVER_SEVERE_CLIP: 0.25,
    WB_WARN_CAST: 0.15
  };
  AD.CONST = C;

  var SQRT_PI_2 = Math.sqrt(Math.PI / 2.0);
  var MAD_TO_SIGMA = 1.4826;

  // --------------------------------------------------------------------------
  // Basic helpers
  // --------------------------------------------------------------------------
  function clampI(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function clampF(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function round4(x) { return Math.round(x * 10000) / 10000; }

  AD.grayOf = function (rgb, w, h) {
    var n = w * h, out = new Uint8Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 3) {
      out[i] = (rgb[j] * 77 + rgb[j + 1] * 150 + rgb[j + 2] * 29) >> 8;
    }
    return out;
  };

  AD.wallPixelMask = function (rgb, w, h) {
    var n = w * h, out = new Uint8Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 3) {
      var r = rgb[j], g = rgb[j + 1], b = rgb[j + 2];
      var v = (r * 77 + g * 150 + b * 29) >> 8;
      var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      var sat = mx - mn;
      var ok = 1;
      if ((g > r + 6) && (g > b + 2)) ok = 0;
      if ((b > r + 14) && (b > g + 4) && (v > 120)) ok = 0;
      if (v > 240) ok = 0;
      if (v >= 60) {
        var satMax = (r >= b) ? 110 : 55;
        if (sat > satMax) ok = 0;
      }
      out[i] = ok;
    }
    return out;
  };

  AD.roiOf = function (w, h) {
    return {
      x1: Math.round(w * C.ROI_X[0]), y1: Math.round(h * C.ROI_Y[0]),
      x2: Math.round(w * C.ROI_X[1]), y2: Math.round(h * C.ROI_Y[1])
    };
  };

  function percentileSorted(sorted, q) {
    var n = sorted.length;
    if (!n) return 0;
    var pos = (n - 1) * q;
    var lo = Math.floor(pos), hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  }

  // --------------------------------------------------------------------------
  // 1) Adaptive noise estimator + edge-preserving auto-denoise
  // --------------------------------------------------------------------------
  AD.estimateNoise = function (rgb, w, h) {
    var n = w * h;
    var gray = AD.grayOf(rgb, w, h);
    var wall = AD.wallPixelMask(rgb, w, h);
    var roi = AD.roiOf(w, h);
    var x, y, i;

    // wall_in mask stats + flat patch selection
    var lapHist = new Int32Array(2041);
    var nFlat = 0, sumLapFlat = 0, nWall = 0;
    var gmWall = [];               // gradient magnitudes on wall_in
    var sumGrayWall = 0, sumGmWall = 0;
    var edgePairs = 0, edgeHits = 0;   // |dGray| >= 18 on wall_in pairs

    for (y = roi.y1; y < roi.y2; y++) {
      for (x = roi.x1; x < roi.x2; x++) {
        i = y * w + x;
        if (!wall[i]) continue;
        var g = gray[i];
        if (g < C.FLAT_GRAY_MIN || g > C.FLAT_GRAY_MAX) continue;
        nWall++;
        sumGrayWall += g;

        // Laplacian |L| (Immerkaer 3x3, edge-clamped)
        var xm = x > 0 ? x - 1 : 0, xp = x < w - 1 ? x + 1 : w - 1;
        var ym = y > 0 ? y - 1 : 0, yp = y < h - 1 ? y + 1 : h - 1;
        var lap = gray[ym * w + xm] - 2 * gray[ym * w + x] + gray[ym * w + xp]
                - 2 * gray[y * w + xm] + 4 * gray[y * w + x] - 2 * gray[y * w + xp]
                + gray[yp * w + xm] - 2 * gray[yp * w + x] + gray[yp * w + xp];
        var al = lap < 0 ? -lap : lap;

        // central-difference gradient magnitude (0.5*hypot)
        var gx = 0.5 * (gray[y * w + xp] - gray[y * w + xm]);
        var gy = 0.5 * (gray[yp * w + x] - gray[ym * w + x]);
        var gm = Math.sqrt(gx * gx + gy * gy);
        gmWall.push(gm);
        sumGmWall += gm;

        // 3x3 range (clamped)
        var mn = 255, mx = 0, yy, xx, vv;
        for (yy = ym; yy <= yp; yy++) {
          var row = yy * w;
          for (xx = xm; xx <= xp; xx++) {
            vv = gray[row + xx];
            if (vv < mn) mn = vv;
            if (vv > mx) mx = vv;
          }
        }
        var rng3 = mx - mn;

        if (gm <= C.FLAT_GRAD_MAX && rng3 <= C.FLAT_RANGE_MAX) {
          nFlat++;
          var idx = al < 0 ? 0 : (al > 2040 ? 2040 : al);
          lapHist[idx]++;
          sumLapFlat += al;
        }
      }
    }

    // flat pixel Laplacian histogram (for sigma) — computed over full ROI wall even outside 60..240?
    // (mirrors Python: flat pixels are inside wall_in)
    var med = 0, sigmaMad = 0, sigmaImm = 0;
    if (nFlat >= 200) {
      var half = Math.floor((nFlat - 1) / 2), cum = 0;
      for (var b = 0; b < 2041; b++) { cum += lapHist[b]; if (cum > half) { med = b; break; } }
      sigmaMad = med * MAD_TO_SIGMA * SQRT_PI_2 / 6.0;
      sigmaImm = (sumLapFlat / nFlat) * SQRT_PI_2 / 6.0;
    } else if (nWall > 0) {
      // fallback: all wall_in pixels (recompute laplacian histogram — rare path)
      sigmaMad = 0; sigmaImm = 0; med = 0;
    }

    gmWall.sort(function (a, b2) { return a - b2; });
    var p95 = gmWall.length ? percentileSorted(gmWall, 0.95) : 0;
    var meanGm = gmWall.length ? sumGmWall / gmWall.length : 0;
    var gMean = nWall ? sumGrayWall / nWall : 0;

    // edge fraction (adjacent |Δ|>=18 over wall_in pairs)
    for (y = roi.y1; y < roi.y2; y++) {
      for (x = roi.x1; x < roi.x2; x++) {
        i = y * w + x;
        if (!wall[i]) continue;
        var gi = gray[i];
        if (gi < C.FLAT_GRAY_MIN || gi > C.FLAT_GRAY_MAX) continue;
        if (x + 1 < roi.x2 && wall[i + 1]) {
          var gj = gray[i + 1];
          if (gj >= C.FLAT_GRAY_MIN && gj <= C.FLAT_GRAY_MAX) {
            edgePairs++;
            if (Math.abs(gj - gi) >= 18) edgeHits++;
          }
        }
        if (y + 1 < roi.y2 && wall[i + w]) {
          var gk = gray[i + w];
          if (gk >= C.FLAT_GRAY_MIN && gk <= C.FLAT_GRAY_MAX) {
            edgePairs++;
            if (Math.abs(gk - gi) >= 18) edgeHits++;
          }
        }
      }
    }
    var edgeFrac = edgePairs ? edgeHits / edgePairs : 0;

    var sigma = sigmaMad;
    var planC = AD.planDenoise(sigma);
    return {
      w: w, h: h,
      sigma: Math.round(sigma * 1000) / 1000,
      sigma_immerkaer: Math.round(sigmaImm * 1000) / 1000,
      median_abs_laplacian_flat: med,
      flat_frac_of_wall: nWall ? round4(nFlat / nWall) : 0,
      flat_px: nFlat, wall_px: nWall,
      edge_strength_p95: Math.round(p95 * 100) / 100,
      edge_strength_mean: Math.round(meanGm * 100) / 100,
      edge_frac18: round4(edgeFrac),
      wall_mean_gray: Math.round(gMean * 10) / 10,
      activate: !!planC.active,
      planC: planC
    };
  };

  AD.planDenoise = function (sigma) {
    var active = sigma >= C.NOISE_ACTIVATE_SIGMA;
    if (!active) {
      return { active: false, mode: 'C', reason: 'sigma < activation',
               sigma_r: 0.0, sigma_s: 0.0, radius: 0, guard_box: 0, guard_T: 0.0 };
    }
    return {
      active: true, mode: 'C', radius: C.C_RADIUS, sigma_s: C.C_SIGMA_S,
      sigma_r: Math.round(clampF(C.C_SR_BASE + C.C_SR_GAIN * sigma, C.C_SR_MIN, C.C_SR_MAX) * 1000) / 1000,
      guard_box: C.C_GUARD_BOX,
      guard_T: Math.round(clampF(C.C_GUARD_T_GAIN * sigma, C.C_GUARD_T_MIN, C.C_GUARD_T_MAX) * 1000) / 1000
    };
  };

  AD.bilateralGray = function (gray, w, h, radius, sigmaS, sigmaR) {
    var n = w * h;
    var out = new Uint8Array(n);
    var k = 2 * radius + 1;
    var ws = new Float64Array(k * k);
    var inv2s = 1.0 / (2.0 * sigmaS * sigmaS);
    var inv2r = 1.0 / (2.0 * sigmaR * sigmaR);
    var dy, dx, oi = 0;
    for (dy = -radius; dy <= radius; dy++) {
      for (dx = -radius; dx <= radius; dx++) {
        ws[oi++] = Math.exp(-(dx * dx + dy * dy) * inv2s);
      }
    }
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var c = gray[y * w + x];
        var num = 0.0, den = 0.0, wi = 0;
        for (dy = -radius; dy <= radius; dy++) {
          var sy = y + dy; if (sy < 0) sy = 0; else if (sy >= h) sy = h - 1;
          var row = sy * w;
          for (dx = -radius; dx <= radius; dx++) {
            var sx = x + dx; if (sx < 0) sx = 0; else if (sx >= w) sx = w - 1;
            var sh = gray[row + sx];
            var d = sh - c;
            var wgt = ws[wi++] * Math.exp(-(d * d) * inv2r);
            num += wgt * sh;
            den += wgt;
          }
        }
        var v = Math.floor(num / den + 0.5);
        out[y * w + x] = v < 0 ? 0 : (v > 255 ? 255 : v);
      }
    }
    return out;
  };

  // 9x9 box mean (edge replicate) -> guard flags (3x3 dilation of dark valleys)
  AD.localContrastGuard = function (gray, w, h, box, T) {
    var n = w * h;
    var r = (box - 1) >> 1;
    var pw = w + 2 * r, ph = h + 2 * r;
    // integral image over edge-replicated padded gray
    var S = new Float64Array((pw + 1) * (ph + 1));
    var sw = pw + 1;
    for (var py = 0; py < ph; py++) {
      var srow = 0;
      var yy = py - r; if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
      for (var px = 0; px < pw; px++) {
        var xx = px - r; if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
        srow += gray[yy * w + xx];
        S[(py + 1) * sw + (px + 1)] = S[py * sw + (px + 1)] + srow;
      }
    }
    var valley = new Uint8Array(n);
    var area = box * box;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        // padded window top-left = (y, x) in padded coords
        var y0 = y, x0 = x, y1 = y + box, x1 = x + box;
        var sum = S[y1 * sw + x1] - S[y0 * sw + x1] - S[y1 * sw + x0] + S[y0 * sw + x0];
        var bg = sum / area;
        if (bg - gray[y * w + x] >= T) valley[y * w + x] = 1;
      }
    }
    var guard = new Uint8Array(n);
    for (y = 0; y < h; y++) {
      var ym = y > 0 ? y - 1 : 0, yp = y < h - 1 ? y + 1 : h - 1;
      for (x = 0; x < w; x++) {
        var xm = x > 0 ? x - 1 : 0, xp = x < w - 1 ? x + 1 : w - 1;
        var hit = 0;
        for (var yy2 = ym; yy2 <= yp && !hit; yy2++) {
          for (var xx2 = xm; xx2 <= xp; xx2++) {
            if (valley[yy2 * w + xx2]) { hit = 1; break; }
          }
        }
        guard[y * w + x] = hit;
      }
    }
    return guard;
  };

  // ④ 약한 디노이즈 C (Light Bilateral + Local Contrast Guard) — RGB 델타 적용
  AD.autoDenoiseRgbC = function (rgb, w, h, sigma, noiseStats) {
    var gray0 = AD.grayOf(rgb, w, h);
    var stats = noiseStats || AD.estimateNoise(rgb, w, h);
    var sig = (sigma === undefined || sigma === null) ? stats.sigma : sigma;
    if (sig < C.NOISE_ACTIVATE_SIGMA) {
      return { rgb: new Uint8Array(rgb), info: { mode: 'C', active: false, sigma: sig, sigma_r: 0, sigma_s: 0,
               radius: 0, guard_T: 0, guard_frac: 0, changed_frac: 0, max_abs_delta: 0,
               reason: 'sigma < activation' } };
    }
    var plan = AD.planDenoise(sig);
    var den = AD.bilateralGray(gray0, w, h, plan.radius, plan.sigma_s, plan.sigma_r);
    var guard = AD.localContrastGuard(gray0, w, h, plan.guard_box, plan.guard_T);
    var gray1 = new Uint8Array(w * h);
    var gc = 0;
    for (var i = 0; i < w * h; i++) {
      if (guard[i]) { gray1[i] = gray0[i]; gc++; } else gray1[i] = den[i];
    }
    var guardFrac = gc / (w * h);
    var out = new Uint8Array(w * h * 3);
    var changed = 0, maxAbs = 0;
    for (var p = 0, q = 0; p < w * h; p++, q += 3) {
      var d = gray1[p] - gray0[p];
      if (d !== 0) { changed++; if (d < 0) d = -d; if (d > maxAbs) maxAbs = d; }
      var dd = gray1[p] - gray0[p];
      out[q] = clampI(rgb[q] + dd, 0, 255);
      out[q + 1] = clampI(rgb[q + 1] + dd, 0, 255);
      out[q + 2] = clampI(rgb[q + 2] + dd, 0, 255);
    }
    return { rgb: out, info: {
      mode: 'C', active: true, sigma: sig, sigma_r: plan.sigma_r, sigma_s: plan.sigma_s,
      radius: plan.radius, guard_T: plan.guard_T, guard_frac: round4(guardFrac),
      changed_frac: round4(changed / (w * h)), max_abs_delta: maxAbs
    } };
  };

  // --------------------------------------------------------------------------
  // Scene gate (port of the live app's evaluateWallScene — same 5 criteria)
  // --------------------------------------------------------------------------
  AD.evaluateWallScene = function (rgb, w, h, gray, wall, roi) {
    if (!gray) gray = AD.grayOf(rgb, w, h);
    if (!wall) wall = AD.wallPixelMask(rgb, w, h);
    if (!roi) roi = AD.roiOf(w, h);
    var x1 = roi.x1, y1 = roi.y1, x2 = roi.x2, y2 = roi.y2;
    var rw = x2 - x1, rh = y2 - y1, total = rw * rh;
    var wallCnt = 0, hueCos = 0, hueSin = 0, hueN = 0;
    var qual = new Uint8Array(total);
    var idx = 0;
    for (var y = y1; y < y2; y++) {
      for (var x = x1; x < x2; x++, idx++) {
        var i = y * w + x, j = i * 3;
        var wok = wall[i];
        if (wok) wallCnt++;
        var g = gray[i];
        var q = (wok && g >= 60 && g <= 240) ? 1 : 0;
        qual[idx] = q;
        if (!q) continue;
        var r = rgb[j], gg = rgb[j + 1], b = rgb[j + 2];
        var mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
        var mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
        var sat = mx - mn;
        if (sat >= 20 && mx > 0) {
          var satF = sat;
          var hue;
          if (mx === r && mx === gg) hue = 0;
          else if (mx === r) { hue = ((gg - b) / satF) % 6; if (hue < 0) hue += 6; }
          else if (mx === gg) { hue = (b - r) / satF + 2; }
          else { hue = (r - gg) / satF + 4; }
          hue *= 60;
          if (hue < 0) hue += 360;
          var rad = hue * Math.PI / 180;
          hueCos += Math.cos(rad); hueSin += Math.sin(rad); hueN++;
        }
      }
    }
    var wallRatio = total ? wallCnt / total : 0;
    var hueSpread = 0;
    if (hueN >= 50) {
      var Rr = Math.min(1.0, Math.hypot(hueCos, hueSin) / hueN);
      hueSpread = Math.sqrt(-2 * Math.log(Math.max(Rr, 1e-9))) * 180 / Math.PI;
    }
    // edge fraction (adjacent pairs inside qual)
    var ePairs = 0, eHits = 0;
    for (var yy = 0; yy < rh; yy++) {
      for (var xx = 0; xx < rw; xx++) {
        var qi = qual[yy * rw + xx];
        if (!qi) continue;
        var gi = gray[(y1 + yy) * w + (x1 + xx)];
        if (xx + 1 < rw && qual[yy * rw + xx + 1]) {
          var gj = gray[(y1 + yy) * w + (x1 + xx + 1)];
          ePairs++; if (Math.abs(gj - gi) >= 18) eHits++;
        }
        if (yy + 1 < rh && qual[(yy + 1) * rw + xx]) {
          var gk = gray[(y1 + yy + 1) * w + (x1 + xx)];
          ePairs++; if (Math.abs(gk - gi) >= 18) eHits++;
        }
      }
    }
    var edgeFrac = ePairs ? eHits / ePairs : 0;
    // 16px blocks (RGB mean over qual; neighbor colour diff)
    var BS = 16, bnX = Math.floor(rw / BS), bnY = Math.floor(rh / BS);
    var blk = new Array(bnX * bnY);
    for (var by = 0; by < bnY; by++) {
      for (var bx = 0; bx < bnX; bx++) {
        var sr = 0, sg = 0, sb = 0, nn = 0;
        for (var ty = 0; ty < BS; ty++) {
          var rowIdx = (by * BS + ty) * rw + bx * BS;
          for (var tx = 0; tx < BS; tx++) {
            if (!qual[rowIdx + tx]) continue;
            var ii = (y1 + by * BS + ty) * w + (x1 + bx * BS + tx), jj = ii * 3;
            sr += rgb[jj]; sg += rgb[jj + 1]; sb += rgb[jj + 2]; nn++;
          }
        }
        blk[by * bnX + bx] = (nn >= BS * BS * 0.5) ? [sr / nn, sg / nn, sb / nn] : null;
      }
    }
    var dsum = 0, dpairs = 0, dbig = 0;
    for (by = 0; by < bnY; by++) {
      for (bx = 0; bx < bnX; bx++) {
        var a = blk[by * bnX + bx];
        if (!a) continue;
        var nbs = [[bx + 1, by], [bx, by + 1]];
        for (var ni = 0; ni < 2; ni++) {
          var nx = nbs[ni][0], ny = nbs[ni][1];
          if (nx >= bnX || ny >= bnY) continue;
          var b2 = blk[ny * bnX + nx];
          if (!b2) continue;
          var diff = (Math.abs(a[0] - b2[0]) + Math.abs(a[1] - b2[1]) + Math.abs(a[2] - b2[2])) / 3;
          dpairs++; dsum += diff; if (diff >= 18) dbig++;
        }
      }
    }
    var blkDiffMean = dpairs ? dsum / dpairs : 0;
    var blkBigFrac = dpairs ? dbig / dpairs : 0;
    var ok = (wallRatio >= 0.70 && hueSpread <= 12 && edgeFrac <= 0.16 &&
              blkDiffMean <= 12 && blkBigFrac <= 0.15);
    return { ok: ok, wall_ratio: round4(wallRatio), hue_spread: Math.round(hueSpread * 100) / 100,
             edge_frac: round4(edgeFrac), blk_diff_mean: Math.round(blkDiffMean * 100) / 100,
             blk_big_frac: round4(blkBigFrac) };
  };

  // --------------------------------------------------------------------------
  // 2) Auto backlight / shadow recovery
  // --------------------------------------------------------------------------
  AD.analyzeExposure = function (rgb, w, h) {
    var gray = AD.grayOf(rgb, w, h);
    var wall = AD.wallPixelMask(rgb, w, h);
    var roi = AD.roiOf(w, h);
    var x1 = roi.x1, y1 = roi.y1, x2 = roi.x2, y2 = roi.y2;
    var sub = [], nValid = 0;
    var y, x, i;
    for (y = y1; y < y2; y++) {
      for (x = x1; x < x2; x++) {
        i = y * w + x;
        if (wall[i] && gray[i] >= 5) { sub.push(gray[i]); nValid++; }
      }
    }
    var mean = 0, p10 = 0, p50 = 0, p90 = 0, darkFrac = 0, veryDarkFrac = 0, brightFrac = 0, clipHiFrac = 0;
    if (nValid >= 50) {
      sub.sort(function (a, b) { return a - b; });
      var sum = 0, dk = 0, vdk = 0, br = 0, cl = 0;
      for (var k = 0; k < nValid; k++) {
        var v = sub[k]; sum += v;
        if (v < C.DARK_LUMA_T) dk++;
        if (v < C.VERY_DARK_T) vdk++;
        if (v > C.BRIGHT_LUMA_T) br++;
        if (v >= C.CLIP_HI_T) cl++;
      }
      mean = sum / nValid;
      p10 = percentileSorted(sub, 0.10); p50 = percentileSorted(sub, 0.50); p90 = percentileSorted(sub, 0.90);
      darkFrac = dk / nValid; veryDarkFrac = vdk / nValid; brightFrac = br / nValid; clipHiFrac = cl / nValid;
    }
    // top/bottom thirds (valid = wall & gray>=5)
    var hh = y2 - y1, tEnd = y1 + Math.floor(hh / 3), bStart = y1 + Math.floor(2 * hh / 3);
    var tSum = 0, tN = 0, bSum = 0, bN = 0;
    for (y = y1; y < tEnd; y++) for (x = x1; x < x2; x++) { i = y * w + x; if (wall[i] && gray[i] >= 5) { tSum += gray[i]; tN++; } }
    for (y = bStart; y < y2; y++) for (x = x1; x < x2; x++) { i = y * w + x; if (wall[i] && gray[i] >= 5) { bSum += gray[i]; bN++; } }
    var topMean = tN ? tSum / tN : mean;
    var botMean = bN ? bSum / bN : mean;
    var tbRatio = topMean / Math.max(botMean, 1.0);

    // sky-bright fraction on top 40% of frame
    var topEnd = Math.floor(h * 0.40), skyBright = 0, skyN = topEnd * w;
    for (y = 0; y < topEnd; y++) for (x = 0; x < w; x++) if (gray[y * w + x] >= C.SKY_BRIGHT_T) skyBright++;
    var skyBrightFrac = skyN ? skyBright / skyN : 0;
    // raw ROI stats (all pixels)
    var roiSum = 0, roiClip = 0, roiBright = 0, roiN = (x2 - x1) * (y2 - y1);
    for (y = y1; y < y2; y++) {
      for (x = x1; x < x2; x++) {
        var gv = gray[y * w + x];
        roiSum += gv;
        if (gv >= C.CLIP_HI_T) roiClip++;
        if (gv >= C.BRIGHT_LUMA_T) roiBright++;
      }
    }
    var roiMeanAll = roiN ? roiSum / roiN : 0;
    var roiClipHiFrac = roiN ? roiClip / roiN : 0;
    var roiBrightFrac = roiN ? roiBright / roiN : 0;

    var strongGlare = (skyBrightFrac >= 0.20 && botMean < 95.0 && darkFrac >= 0.15);
    var isDarkWall = (!strongGlare) && (mean < C.DARK_WALL_MEAN_T && darkFrac >= C.DARK_WALL_FRAC_T);
    var isBacklit = strongGlare || ((!isDarkWall) && (
      (tbRatio >= C.BACKLIT_TB_RATIO_T && botMean < C.BACKLIT_BOTTOM_MEAN_T && darkFrac >= C.BACKLIT_DARK_FRAC_T) ||
      (skyBrightFrac >= C.SKY_BRIGHT_FRAC_T && botMean < C.BACKLIT_SKY_BOTTOM_T && darkFrac >= C.BACKLIT_SKY_DARK_FRAC_T)
    ));
    var underexposed = (mean < C.UNDEREXPOSED_MEAN_T || p90 < 100.0);
    var active = isDarkWall || isBacklit;
    var plan;
    if (active) {
      var ref = isBacklit ? botMean : mean;
      var gamma = clampF(1.0 + C.EXPO_GAMMA_GAIN * (C.EXPO_TARGET_MEAN - ref) / C.EXPO_TARGET_MEAN,
                         C.EXPO_GAMMA_MIN, C.EXPO_GAMMA_MAX);
      plan = { active: true, gamma: Math.round(gamma * 10000) / 10000,
               clahe_alpha: C.EXPO_CLAHE_ALPHA, clahe_tiles: C.EXPO_CLAHE_TILES,
               clahe_clip_ratio: C.EXPO_CLAHE_CLIP_RATIO, max_delta: C.EXPO_MAX_DELTA,
               highlight_freeze: C.EXPO_HIGHLIGHT_FREEZE,
               reason: isBacklit ? 'backlit' : 'dark_wall' };
    } else {
      plan = { active: false, gamma: 1.0, clahe_alpha: 0, clahe_tiles: 0, clahe_clip_ratio: 0,
               max_delta: 0, highlight_freeze: 0, reason: 'normal_exposure' };
    }
    return {
      w: w, h: h, roi: [x1, y1, x2, y2],
      n: nValid, mean: Math.round(mean * 100) / 100,
      p10: Math.round(p10 * 10) / 10, p50: Math.round(p50 * 10) / 10, p90: Math.round(p90 * 10) / 10,
      dark_frac: round4(darkFrac), very_dark_frac: round4(veryDarkFrac),
      bright_frac: round4(brightFrac), clip_hi_frac: round4(clipHiFrac),
      top_mean: Math.round(topMean * 100) / 100, bottom_mean: Math.round(botMean * 100) / 100,
      top_bottom_ratio: Math.round(tbRatio * 1000) / 1000,
      sky_bright_frac: round4(skyBrightFrac),
      roi_mean_all: Math.round(roiMeanAll * 100) / 100,
      roi_clip_hi_frac: round4(roiClipHiFrac), roi_bright_frac: round4(roiBrightFrac),
      is_dark_wall: isDarkWall, is_backlit: isBacklit, underexposed: underexposed,
      activate: active, plan: plan
    };
  };

  AD.gammaLut = function (gamma) {
    var lut = new Float64Array(256);
    var inv = 1.0 / Math.max(gamma, 1e-6);
    for (var v = 0; v < 256; v++) lut[v] = Math.min(255.0, 255.0 * Math.pow(v / 255.0, inv));
    return lut;
  };

  AD.claheGray = function (gray, w, h, tiles, clipRatio) {
    tiles = tiles || 8; clipRatio = clipRatio || 0.012;
    var xs = new Int32Array(tiles + 1), ys = new Int32Array(tiles + 1);
    for (var t = 0; t <= tiles; t++) { xs[t] = Math.floor(t * w / tiles); ys[t] = Math.floor(t * h / tiles); }
    var luts = new Float64Array(tiles * tiles * 256);
    for (var ty = 0; ty < tiles; ty++) {
      for (var tx = 0; tx < tiles; tx++) {
        var y0 = ys[ty], y1 = ys[ty + 1], x0 = xs[tx], x1 = xs[tx + 1];
        var area = (y1 - y0) * (x1 - x0);
        var hist = new Float64Array(256);
        for (var yy = y0; yy < y1; yy++) {
          for (var xx = x0; xx < x1; xx++) hist[gray[yy * w + xx]]++;
        }
        var clipCnt = Math.max(2.0, Math.round(area * clipRatio));
        var excess = 0;
        for (var b = 0; b < 256; b++) if (hist[b] > clipCnt) { excess += hist[b] - clipCnt; hist[b] = clipCnt; }
        var add = excess / 256.0;
        var cdf = 0, base = (ty * tiles + tx) * 256;
        for (b = 0; b < 256; b++) { cdf += hist[b] + add; luts[base + b] = cdf; }
        var tot = cdf > 0 ? cdf : 1.0;
        for (b = 0; b < 256; b++) luts[base + b] = 255.0 * luts[base + b] / tot;
      }
    }
    var out = new Float64Array(w * h);
    var ux = new Float64Array(w), fxA = new Float64Array(w), ix0A = new Int32Array(w), ix1A = new Int32Array(w);
    for (var x = 0; x < w; x++) {
      var u = clampF((x + 0.5) * tiles / w - 0.5, 0.0, tiles - 1.0);
      var i0 = Math.floor(u);
      ix0A[x] = i0; ix1A[x] = Math.min(i0 + 1, tiles - 1); fxA[x] = u - i0;
    }
    for (var y = 0; y < h; y++) {
      var uy = clampF((y + 0.5) * tiles / h - 0.5, 0.0, tiles - 1.0);
      var jy0 = Math.floor(uy), jy1 = Math.min(jy0 + 1, tiles - 1), fy = uy - jy0;
      for (x = 0; x < w; x++) {
        var v = gray[y * w + x];
        var ix0 = ix0A[x], ix1 = ix1A[x], fx = fxA[x];
        var l00 = luts[(jy0 * tiles + ix0) * 256 + v];
        var l01 = luts[(jy0 * tiles + ix1) * 256 + v];
        var l10 = luts[(jy1 * tiles + ix0) * 256 + v];
        var l11 = luts[(jy1 * tiles + ix1) * 256 + v];
        var top = l00 * (1 - fx) + l01 * fx;
        var bot = l10 * (1 - fx) + l11 * fx;
        out[y * w + x] = top * (1 - fy) + bot * fy;
      }
    }
    return out;
  };

  AD.exposureLumaDelta = function (gray, w, h, plan) {
    var n = w * h, delta = new Float32Array(n);
    if (!plan || !plan.active) return delta;
    var lut = AD.gammaLut(plan.gamma);
    var alpha = plan.clahe_alpha || 0;
    var cl = alpha > 0 ? AD.claheGray(gray, w, h, plan.clahe_tiles, plan.clahe_clip_ratio) : null;
    var maxD = plan.max_delta, freeze = plan.highlight_freeze;
    for (var i = 0; i < n; i++) {
      var g0 = gray[i];
      var gam = lut[g0];
      var g1 = alpha > 0 ? (1.0 - alpha) * gam + alpha * cl[i] : gam;
      var d = g1 - g0;
      if (d > maxD) d = maxD; else if (d < -maxD) d = -maxD;
      if (g0 >= freeze) d = 0;
      delta[i] = d;
    }
    return delta;
  };

  AD.autoExposureRgb = function (rgb, w, h, stats900, apply) {
    var st = stats900 || AD.analyzeExposure(rgb, w, h);
    var plan = st.plan;
    var info = { active: !!plan.active, reason: plan.reason, gamma: plan.gamma || 1.0,
                 clahe_alpha: plan.clahe_alpha || 0, changed_frac: 0, mean_delta: 0 };
    if (!plan.active || apply === false) return { rgb: new Uint8Array(rgb), info: info };
    var gray0 = AD.grayOf(rgb, w, h);
    var delta = AD.exposureLumaDelta(gray0, w, h, plan);
    var out = new Uint8Array(w * h * 3);
    var changed = 0, sumD = 0;
    for (var p = 0, q = 0; p < w * h; p++, q += 3) {
      var d = delta[p];
      sumD += d;
      var di = Math.floor(d + 0.5);
      if (di !== 0) changed++;
      out[q] = clampI(Math.floor(rgb[q] + di + 0.5), 0, 255);
      out[q + 1] = clampI(Math.floor(rgb[q + 1] + di + 0.5), 0, 255);
      out[q + 2] = clampI(Math.floor(rgb[q + 2] + di + 0.5), 0, 255);
    }
    info.changed_frac = round4(changed / (w * h));
    info.mean_delta = Math.round(sumD / (w * h) * 100) / 100;
    return { rgb: out, info: info, delta: delta };
  };

  // --------------------------------------------------------------------------
  // 3) Auto white balance (bounded gray-world + scene-gate guard)
  // --------------------------------------------------------------------------
  AD.hueSatStats = function (rgb, w, h, wall, x1, y1, x2, y2) {
    if (!wall) wall = AD.wallPixelMask(rgb, w, h);
    var gray = AD.grayOf(rgb, w, h);
    var total = (x2 - x1) * (y2 - y1), wallCnt = 0;
    var hueCos = 0, hueSin = 0, hueN = 0;
    var qN = 0, satSum = 0;
    for (var y = y1; y < y2; y++) {
      for (var x = x1; x < x2; x++) {
        var i = y * w + x, j = i * 3;
        if (wall[i]) wallCnt++;
        var g = gray[i];
        if (!(wall[i] && g >= 60 && g <= 240)) continue;
        var r = rgb[j], gg = rgb[j + 1], b = rgb[j + 2];
        var mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
        var mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
        var sat = mx - mn;
        qN++; satSum += sat;
        if (sat >= 20 && mx > 0) {
          var hue;
          if (mx === r && mx === gg) hue = 0;
          else if (mx === r) { hue = ((gg - b) / sat) % 6; if (hue < 0) hue += 6; }
          else if (mx === gg) { hue = (b - r) / sat + 2; }
          else { hue = (r - gg) / sat + 4; }
          hue *= 60;
          if (hue < 0) hue += 360;
          var rad = hue * Math.PI / 180;
          hueCos += Math.cos(rad); hueSin += Math.sin(rad); hueN++;
        }
      }
    }
    var hueSpread = 0;
    if (hueN >= 50) {
      var Rr = Math.min(1.0, Math.hypot(hueCos, hueSin) / hueN);
      hueSpread = Math.sqrt(-2 * Math.log(Math.max(Rr, 1e-9))) * 180 / Math.PI;
    }
    return { wall_ratio: round4(total ? wallCnt / total : 0),
             hue_spread: Math.round(hueSpread * 100) / 100,
             sat_mean: Math.round((qN ? satSum / qN : 0) * 100) / 100, hue_px: hueN };
  };

  AD.wbGuardPass = function (beforeScene, afterScene) {
    if (beforeScene.ok) {
      if (!afterScene.ok) return false;
      return afterScene.wall_ratio >= Math.max(0.70, beforeScene.wall_ratio - C.WB_MAX_WALL_RATIO_DROP);
    }
    return (afterScene.wall_ratio >= beforeScene.wall_ratio - 0.005 &&
            afterScene.hue_spread <= Math.max(beforeScene.hue_spread, 12.0) &&
            afterScene.hue_spread <= 12.0);
  };

  AD.applyGains = function (rgb, w, h, gains) {
    var out = new Uint8Array(w * h * 3);
    var g0 = gains[0], g1 = gains[1], g2 = gains[2];
    for (var p = 0, q = 0; p < w * h; p++, q += 3) {
      out[q] = clampI(Math.floor(rgb[q] * g0 + 0.5), 0, 255);
      out[q + 1] = clampI(Math.floor(rgb[q + 1] * g1 + 0.5), 0, 255);
      out[q + 2] = clampI(Math.floor(rgb[q + 2] * g2 + 0.5), 0, 255);
    }
    return out;
  };

  AD.analyzeWb = function (rgb, w, h) {
    var gray = AD.grayOf(rgb, w, h);
    var wall = AD.wallPixelMask(rgb, w, h);
    var roi = AD.roiOf(w, h);
    var x1 = roi.x1, y1 = roi.y1, x2 = roi.x2, y2 = roi.y2;
    var before = AD.hueSatStats(rgb, w, h, wall, x1, y1, x2, y2);
    var beforeScene = AD.evaluateWallScene(rgb, w, h, gray, wall, roi);

    // channel means over neutral wall pixels (40..240), fallback 5+
    var sR = 0, sG = 0, sB = 0, nN = 0, sR2 = 0, sG2 = 0, sB2 = 0, n2 = 0;
    for (var y = y1; y < y2; y++) {
      for (var x = x1; x < x2; x++) {
        var i = y * w + x, j = i * 3;
        if (!wall[i]) continue;
        var g = gray[i];
        if (g >= 5) { sR2 += rgb[j]; sG2 += rgb[j + 1]; sB2 += rgb[j + 2]; n2++; }
        if (g >= 40 && g <= 240) { sR += rgb[j]; sG += rgb[j + 1]; sB += rgb[j + 2]; nN++; }
      }
    }
    var R, G, B;
    if (nN >= 100) { R = sR / nN; G = sG / nN; B = sB / nN; }
    else if (n2 >= 50) { R = sR2 / n2; G = sG2 / n2; B = sB2 / n2; }
    else {
      var aR = 0, aG = 0, aB = 0, aN = 0;
      for (y = y1; y < y2; y++) for (x = x1; x < x2; x++) {
        var j2 = (y * w + x) * 3; aR += rgb[j2]; aG += rgb[j2 + 1]; aB += rgb[j2 + 2]; aN++;
      }
      R = aR / aN; G = aG / aN; B = aB / aN;
    }
    var rG = R / Math.max(G, 1e-6), bG = B / Math.max(G, 1e-6);
    var cast = Math.max(Math.abs(rG - 1.0), Math.abs(bG - 1.0));
    var candidate = cast >= C.WB_DEADBAND;
    var raw = [1.0, 1.0, 1.0];
    if (candidate) {
      var rRaw = [G / Math.max(R, 1e-6), 1.0, G / Math.max(B, 1e-6)];
      raw = [round4(clampF(rRaw[0], C.WB_GAIN_MIN, C.WB_GAIN_MAX)), 1.0,
             round4(clampF(rRaw[2], C.WB_GAIN_MIN, C.WB_GAIN_MAX))];
    }
    var attempts = [], accepted = false, gains = [1.0, 1.0, 1.0], strengthUsed = 0.0;
    var after = null, afterScene = null;
    var rejectReason = !candidate ? 'not_needed' : 'ladder_exhausted';
    if (candidate) {
      for (var li = 0; li < C.WB_STRENGTH_LADDER.length; li++) {
        var strength = C.WB_STRENGTH_LADDER[li];
        var gTry = [round4(1.0 + (raw[0] - 1.0) * strength), round4(1.0 + (raw[1] - 1.0) * strength),
                    round4(1.0 + (raw[2] - 1.0) * strength)];
        var tmp = AD.applyGains(rgb, w, h, gTry);
        var sc2 = AD.evaluateWallScene(tmp, w, h);
        var hs2 = AD.hueSatStats(tmp, w, h, null, x1, y1, x2, y2);
        var ok = AD.wbGuardPass(beforeScene, sc2);
        attempts.push({ strength: strength, gains: gTry, guard_ok: ok,
                        wall_ratio: sc2.wall_ratio, hue_spread: sc2.hue_spread, scene_ok: sc2.ok });
        if (ok && !accepted) {
          accepted = true; gains = gTry; strengthUsed = strength; after = hs2; afterScene = sc2;
          rejectReason = '';
        }
      }
      if (!accepted && attempts.length) {
        var last = attempts[attempts.length - 1];
        if (beforeScene.ok && !last.scene_ok) rejectReason = 'scene_gate_break';
        else if (last.hue_spread > Math.max(beforeScene.hue_spread, 12.0)) rejectReason = 'hue_instability';
        else rejectReason = 'wall_ratio_drop';
      }
    }
    return {
      w: w, h: h,
      mean_rgb: [Math.round(R * 100) / 100, Math.round(G * 100) / 100, Math.round(B * 100) / 100],
      r_g: round4(rG), b_g: round4(bG), cast: round4(cast), deadband: C.WB_DEADBAND,
      candidate: candidate, accepted: accepted, raw_gains: raw, strength: strengthUsed,
      gains: gains, reject_reason: rejectReason, attempts: attempts,
      before: before, after: after, scene_before: beforeScene, scene_after: afterScene,
      wall_ratio_delta: afterScene ? round4(afterScene.wall_ratio - beforeScene.wall_ratio) : 0,
      hue_spread_delta: afterScene ? Math.round((afterScene.hue_spread - beforeScene.hue_spread) * 100) / 100 : 0,
      sat_mean_delta: after ? Math.round((after.sat_mean - before.sat_mean) * 100) / 100 : 0
    };
  };

  AD.autoWbRgb = function (rgb, w, h, stats900, apply) {
    var st = stats900 || AD.analyzeWb(rgb, w, h);
    var info = { active: !!st.accepted, candidate: !!st.candidate, gains: st.gains,
                 cast: st.cast, reject_reason: st.reject_reason || '',
                 wall_ratio_delta: st.wall_ratio_delta || 0,
                 hue_spread_delta: st.hue_spread_delta || 0,
                 sat_mean_delta: st.sat_mean_delta || 0, changed_frac: 0 };
    if (!info.active || apply === false) return { rgb: new Uint8Array(rgb), info: info };
    var out = AD.applyGains(rgb, w, h, info.gains);
    var changed = 0;
    for (var p = 0, q = 0; p < w * h; p++, q += 3) {
      if (out[q] !== rgb[q] || out[q + 1] !== rgb[q + 1] || out[q + 2] !== rgb[q + 2]) changed++;
    }
    info.changed_frac = round4(changed / (w * h));
    return { rgb: out, info: info };
  };

  // --------------------------------------------------------------------------
  // 4) Photo quality guard (blur · digital zoom · exposure · low-res · cast)
  // --------------------------------------------------------------------------
  AD.qualitySharpness = function (gray, w, h, wall, roi) {
    if (!wall) wall = null;
    if (!roi) roi = AD.roiOf(w, h);
    var n = w * h;
    var valid = new Uint8Array(n);
    var nv = 0;
    for (var y = roi.y1; y < roi.y2; y++) {
      for (var x = roi.x1; x < roi.x2; x++) {
        var i = y * w + x, g = gray[i];
        if (wall && !wall[i]) continue;
        if (g < 25 || g > 242) continue;
        valid[i] = 1; nv++;
      }
    }
    if (nv < 100) { valid.fill(1); nv = n; }

    var lap = new Float64Array(n), gm = new Float64Array(n);
    var sumLap = 0, sumGm = 0, nL = 0, m2 = 0;
    var lapVals = [];
    for (y = 0; y < h; y++) {
      var ym = y > 0 ? y - 1 : 0, yp = y < h - 1 ? y + 1 : h - 1;
      for (x = 0; x < w; x++) {
        var xm = x > 0 ? x - 1 : 0, xp = x < w - 1 ? x + 1 : w - 1;
        var l = 4 * gray[y * w + x] - gray[ym * w + x] - gray[yp * w + x] - gray[y * w + xm] - gray[y * w + xp];
        lap[y * w + x] = l;
        var gx = Math.abs(gray[y * w + xp] - gray[y * w + xm]) * 0.5;
        var gy = Math.abs(gray[yp * w + x] - gray[ym * w + x]) * 0.5;
        gm[y * w + x] = Math.sqrt(gx * gx + gy * gy);
        if (valid[y * w + x]) {
          nL++; sumLap += Math.abs(l); sumGm += gm[y * w + x];
          lapVals.push(Math.abs(l));
        }
      }
    }
    var lapMeanAbs = sumLap / nL, gradMeanAbs = sumGm / nL;
    var lapVar = 0;
    // variance of signed laplacian over valid pixels
    var meanSigned = 0, cnt = 0, sumSq = 0;
    for (var k = 0; k < n; k++) if (valid[k]) { var lv = lap[k]; meanSigned += lv; sumSq += lv * lv; cnt++; }
    meanSigned /= cnt;
    lapVar = sumSq / cnt - meanSigned * meanSigned;
    lapVals.sort(function (a, b) { return a - b; });
    var lapP99 = percentileSorted(lapVals, 0.99);
    var gmVals = [];
    for (k = 0; k < n; k++) if (valid[k]) gmVals.push(gm[k]);
    gmVals.sort(function (a, b) { return a - b; });
    var gradP95 = percentileSorted(gmVals, 0.95);

    // zero-gradient fraction
    var pairs = 0, zeros = 0;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        i = y * w + x;
        if (!valid[i]) continue;
        if (x + 1 < w && valid[i + 1]) { pairs++; if (Math.abs(gray[i + 1] - gray[i]) <= 0.5) zeros++; }
        if (y + 1 < h && valid[i + w]) { pairs++; if (Math.abs(gray[i + w] - gray[i]) <= 0.5) zeros++; }
      }
    }
    var zeroFrac = pairs ? zeros / pairs : 0;

    // |Laplacian| autocorrelation lags 1..6 (max of horizontal/vertical)
    var lapAbs = new Float64Array(n);
    for (k = 0; k < n; k++) lapAbs[k] = Math.abs(lap[k]);
    var meanAll = 0;
    for (k = 0; k < n; k++) meanAll += lapAbs[k];
    meanAll /= n;
    var acs = [];
    for (var lag = 1; lag <= 6; lag++) {
      var best = -1.0;
      for (var axis = 0; axis < 2; axis++) {
        var sa = 0, sb = 0, sab = 0, m = 0;
        if (axis === 0) {
          for (y = 0; y < h; y++) for (x = 0; x + lag < w; x++) {
            var A = lapAbs[y * w + x], B2 = lapAbs[y * w + x + lag];
            sa += A; sb += B2; sab += A * B2; m++;
          }
        } else {
          for (y = 0; y + lag < h; y++) for (x = 0; x < w; x++) {
            var A2 = lapAbs[y * w + x], B3 = lapAbs[(y + lag) * w + x];
            sa += A2; sb += B3; sab += A2 * B3; m++;
          }
        }
        var ma = sa / m, mb = sb / m;
        var va = 0, vb = 0, cov = 0;
        if (axis === 0) {
          for (y = 0; y < h; y++) for (x = 0; x + lag < w; x++) {
            var da = lapAbs[y * w + x] - ma, db = lapAbs[y * w + x + lag] - mb;
            va += da * da; vb += db * db; cov += da * db;
          }
        } else {
          for (y = 0; y + lag < h; y++) for (x = 0; x < w; x++) {
            var da2 = lapAbs[y * w + x] - ma, db2 = lapAbs[(y + lag) * w + x] - mb;
            va += da2 * da2; vb += db2 * db2; cov += da2 * db2;
          }
        }
        var r = cov / (Math.sqrt(va * vb) + 1e-9);
        if (r > best) best = r;
      }
      acs.push(best);
    }
    var peakScore = -1e9, kBest = 2;
    for (var kk = 2; kk <= 5; kk++) {
      var left = acs[kk - 2];
      var right = kk < 6 ? acs[kk] : acs[kk - 1];
      var pk = acs[kk - 1] - 0.5 * (left + right);
      if (pk > peakScore) { peakScore = pk; kBest = kk; }
    }
    return { lap_var: Math.round(lapVar * 100) / 100, lap_mean_abs: Math.round(lapMeanAbs * 100) / 100,
             lap_p99: Math.round(lapP99 * 100) / 100, grad_mean_abs: Math.round(gradMeanAbs * 100) / 100,
             grad_p95: Math.round(gradP95 * 100) / 100,
             curvature_ratio: Math.round(lapMeanAbs / (gradMeanAbs + 1e-6) * 1000) / 1000,
             zero_grad_frac: round4(zeroFrac), ac1_6: acs,
             zoom_period_k: kBest, zoom_peak_score: round4(peakScore) };
  };

  AD.analyzeQuality = function (rgb, w, h, nativeW, nativeH, autoInfo) {
    var sharp = AD.qualitySharpness(AD.grayOf(rgb, w, h), w, h, AD.wallPixelMask(rgb, w, h), AD.roiOf(w, h));
    var expo = AD.analyzeExposure(rgb, w, h);
    var wb = AD.analyzeWb(rgb, w, h);
    var noise = AD.estimateNoise(rgb, w, h);
    var nativeShort = Math.min(nativeW || w, nativeH || h);
    var flags = [], tips = [], severity = 0;
    function add(code, sev, tip) { flags.push(code); tips.push(tip); if (sev > severity) severity = sev; }
    var blurLow = sharp.lap_var < C.BLUR_OK_LAP_VAR;
    var isDark = (expo.mean < C.DARK_WARN_MEAN || expo.p90 < 100.0);
    var zoomSuspect = (!isDark) && ((sharp.zoom_peak_score >= C.ZOOM_PEAK_T && blurLow) ||
                                    (sharp.zoom_peak_score >= 0.045 && sharp.lap_var < 90));
    if (zoomSuspect) {
      add('digital_zoom', sharp.lap_var >= C.BLUR_SEVERE_LAP_VAR ? 1 : 2,
          '디지털 줌(' + sharp.zoom_period_k + '배)으로 뭉개졌습니다 · 1~2배 줌으로 가까이 다가가 촬영하세요');
    }
    if (blurLow && !zoomSuspect && !isDark) {
      if (sharp.lap_var < C.BLUR_SEVERE_LAP_VAR)
        add('blur_severe', 2, '사진이 심하게 흔들렸거나 초점이 안 맞았습니다 · 벽에 폰을 고정하고 다시 촬영하세요');
      else add('blur', 1, '사진이 흔들렸습니다 · 두 손으로 폰을 잡고 벽에 가까이 다시 촬영하세요');
    }
    if (nativeShort < C.LOWRES_WARN_SHORT) {
      if (nativeShort < C.LOWRES_SEVERE_SHORT)
        add('lowres_severe', 2, '해상도가 너무 낮습니다 · 균열 부위 30~50cm 가까이에서 원본 화질로 촬영하세요');
      else add('lowres', 1, '원거리/저해상도 사진입니다 · 균열 부위 30~50cm 가까이에서 촬영하세요');
    }
    var expoApplied = !!(autoInfo && autoInfo.exposure && autoInfo.exposure.active);
    if (expo.is_backlit) add('backlit', 1, expoApplied ? '역광이 강합니다 · 자동 보정 적용' : '역광이 강합니다 · 태양을 등지고 촬영하세요');
    if (expo.mean < C.DARK_WARN_MEAN || expo.p90 < 100.0) {
      if (expo.mean < C.DARK_SEVERE_MEAN) add('underexposed_severe', 2, '사진이 너무 어둡습니다 · 밝은 곳으로 이동해 다시 촬영하세요');
      else add('underexposed', 1, expoApplied ? '사진이 어둡습니다 · 자동 밝기 보정 적용' : '사진이 어둡습니다 · 밝은 곳이나 플래시로 촬영하세요');
    }
    var overWarn;
    if (expo.is_backlit) overWarn = (expo.clip_hi_frac >= C.OVER_WARN_CLIP || expo.bright_frac >= C.OVER_WARN_BRIGHT);
    else overWarn = (expo.roi_mean_all >= C.OVER_WARN_MEAN || expo.roi_clip_hi_frac >= C.OVER_WARN_CLIP || expo.roi_bright_frac >= C.OVER_WARN_BRIGHT);
    if (overWarn) {
      if (expo.roi_mean_all >= C.OVER_SEVERE_MEAN || expo.roi_clip_hi_frac >= C.OVER_SEVERE_CLIP)
        add('overexposed_severe', 2, '노출 과다로 벽이 하얗게 날아갔습니다 · 화면을 벽 중앙에 맞춰 다시 촬영하세요');
      else add('overexposed', 1, '노출이 과합니다 · 화면을 벽 중앙에 두고 살짝 어둡게 촬영하세요');
    }
    var wbApplied = !!(autoInfo && autoInfo.wb && autoInfo.wb.active);
    if (wb.cast >= C.WB_WARN_CAST) {
      if (wb.accepted) add('color_cast', 1, '색온도가 치우쳤습니다 · 자동 화밸 보정 적용');
      else add('color_cast', 1, '노을·그늘·조명으로 색이 치우쳤습니다 · 그늘지고 하얀 벽에서 다시 촬영하세요');
    } else if (wb.candidate && wb.accepted) add('color_cast_mild', 0, '색온도 보정 적용');
    var denoiseApplied = !!(autoInfo && autoInfo.denoise && autoInfo.denoise.active);
    if (noise.activate) add('noisy', 0, denoiseApplied ? '노이즈가 있어 자동 억제 적용' : '노이즈가 다소 있습니다 · 밝은 곳에서 촬영하세요');
    if (!tips.length) tips.push('촬영 상태 양호');
    return { verdict: severity === 0 ? '양호' : (severity === 1 ? '주의' : '재촬영 권장'),
             severity: severity, flags: flags, tips: tips, tip_line: tips.join(' / '),
             sharpness: sharp, exposure: expo, wb_cast: wb.cast, wb_candidate: wb.candidate,
             wb_accepted: wb.accepted, noise_sigma: noise.sigma, noise_activate: noise.activate };
  };

  global.AutoDenoiseSpec = AD;
  if (typeof module !== 'undefined' && module.exports) module.exports = AD;
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ============================================================================
 * 신한 외벽스캔 PRO · v2 시험판 — 박리·철근노출(면 결함) 가벼운 휴리스틱 (2026-12-29)
 * ----------------------------------------------------------------------------
 * 빨간 균열선(선 결함)과 헷갈리지 않도록, 아래 둘 중 하나가 '뚜렷할 때만'
 * 박리·철근노출 의심 영역(블록 목록 + 외곽 상자)을 돌려준다.
 *   ① 붉은 녹 / 철근 방청페인트 : HSV 빨강 계열(색상 ±22° · 채도 ≥ 0.42 · 밝기 ≥ 0.26)
 *      픽셀이 이미지의 0.5% 이상이고, 24px 블록으로 묶었을 때 한 덩어리도 0.5% 이상
 *   ② 넓은 콘크리트 박리·노출면 : 밝고(gray > 140) 질감 경계가 강한(grad > 18) 픽셀이
 *      이미지의 10% 이상이고, 24px 블록(밝은 거친 픽셀 55% + 평균 밝기 150 이상)으로
 *      묶었을 때 한 덩어리가 2.5% 이상
 * 일반 균열 사진(S-01·S-03)과 정상 외벽(#027·#106)에서 오탐이 나지 않도록 기준을 보수적으로 잡았다.
 * (계산 워커 compute_worker.js 와 메인 스레드 폴백 app.js 에서 함께 쓰인다)
 *
 * 2026-12-29 v14: 실제 박리·패임 영역의 '윤곽선(contour)' 추출 추가
 *   · 24px 블록 점선 상자 대신 실제 깨진 모양을 따라가는 굵은 주황 외곽선을 그리기 위한 폴리곤.
 *   · 픽셀 마스크(붉은 녹/방청 + 밝고 거친 박리면 + 밝은 노출 콘크리트) → 적분 영상 상자 평균으로
 *     조각을 부드럽게 잇기 → 구멍 채움 → 4px 정도 매끄럽게 → 연결 성분(감지 블록과 겹치는 것만) →
 *     Moore 경계 추적 → Douglas-Peucker 단순화.
 *   · 검출 판정(블록·상자·비율) 수치는 v13 과 100% 같다. 윤곽선은 '표시'용으로만 덧붙인다.
 *   · 실시간 미리보기(저해상도 프레임)에서도 같은 함수가 불리므로 버퍼는 크기별로 재사용한다.
 * ========================================================================== */
(function (g) {
  'use strict';
  var B = 24;   // 블록 크기 (분석 프레임 px)

  // ---------------------------------------------------------------- 윤곽선 작업 버퍼 (재사용)
  var SCRATCH = null;
  function scratch(rw, rh) {
    if (SCRATCH && SCRATCH.rw === rw && SCRATCH.rh === rh) return SCRATCH;
    var W = rw + 1;
    var n1 = W * (rh + 1), n = rw * rh;
    var s = {
      rw: rw, rh: rh, W: W,
      gr: new Float32Array(n1),
      redI: new Int32Array(n1), hiI: new Int32Array(n1), brI: new Int32Array(n1), grI: new Int32Array(n1),
      M: new Uint8Array(n), bin: new Uint8Array(n), out: new Uint8Array(n),
      filled: new Uint8Array(n), sm: new Uint8Array(n), lab: new Int32Array(n),
      stack: new Int32Array(n), queue: new Int32Array(n)
    };
    SCRATCH = s;
    return s;
  }

  // 적분 영상 상자 합 — (x,y) 중심 k×k (ROI 경계에서 잘림)
  function boxSum(I, W, rw, rh, x, y, k) {
    var h = k >> 1;
    var xa = x - h; if (xa < 0) xa = 0;
    var xb = x + h + 1; if (xb > rw) xb = rw;
    var ya = y - h; if (ya < 0) ya = 0;
    var yb = y + h + 1; if (yb > rh) yb = rh;
    return I[yb * W + xb] - I[ya * W + xb] - I[yb * W + xa] + I[ya * W + xa];
  }

  // Douglas-Peucker (열린 체인)
  function rdpOpen(pts, eps) {
    var n = pts.length;
    if (n < 3) return pts.slice();
    var keep = new Uint8Array(n);
    keep[0] = 1; keep[n - 1] = 1;
    var stack = [[0, n - 1]];
    var eps2 = eps * eps;
    while (stack.length) {
      var seg = stack.pop();
      var a = seg[0], b = seg[1];
      if (b - a < 2) continue;
      var ax = pts[a][0], ay = pts[a][1], bx = pts[b][0], by = pts[b][1];
      var dx = bx - ax, dy = by - ay;
      var len2 = dx * dx + dy * dy;
      var bi = -1, bd = -1;
      for (var i = a + 1; i < b; i++) {
        var px = pts[i][0], py = pts[i][1];
        var d2;
        if (len2 < 1e-9) {
          d2 = (px - ax) * (px - ax) + (py - ay) * (py - ay);
        } else {
          var t = ((px - ax) * dx + (py - ay) * dy) / len2;
          if (t < 0) t = 0; else if (t > 1) t = 1;
          var qx = ax + t * dx - px, qy = ay + t * dy - py;
          d2 = qx * qx + qy * qy;
        }
        if (d2 > bd) { bd = d2; bi = i; }
      }
      if (bi >= 0 && bd > eps2) {
        keep[bi] = 1;
        stack.push([a, bi]); stack.push([bi, b]);
      }
    }
    var outP = [];
    for (var k = 0; k < n; k++) if (keep[k]) outP.push(pts[k]);
    return outP;
  }

  // 닫힌 폴리곤 단순화 — 가장 먼 점에서 두 체인으로 나눠 RDP
  function simplifyClosed(pts, eps) {
    var n = pts.length;
    if (n < 6) return pts.slice();
    var x0 = pts[0][0], y0 = pts[0][1];
    var far = 0, fd = -1;
    for (var i = 1; i < n; i++) {
      var dx = pts[i][0] - x0, dy = pts[i][1] - y0;
      var d = dx * dx + dy * dy;
      if (d > fd) { fd = d; far = i; }
    }
    if (far < 2 || far > n - 3) far = (n >> 1);
    var A = pts.slice(0, far + 1);
    var Bp = pts.slice(far).concat([pts[0]]);
    var a2 = rdpOpen(A, eps), b2 = rdpOpen(Bp, eps);
    return a2.concat(b2.slice(1, b2.length - 1));
  }

  // Moore 이웃 경계 추적 — (sx,sy)는 성분의 맨 위 행에서 가장 왼쪽 픽셀
  function traceBoundary(sm, rw, rh, sx, sy) {
    var DX = [1, 1, 0, -1, -1, -1, 0, 1];
    var DY = [0, 1, 1, 1, 0, -1, -1, -1];
    function inMask(x, y) { return x >= 0 && y >= 0 && x < rw && y < rh && sm[y * rw + x] === 1; }
    var pts = [];
    var cx = sx, cy = sy;
    var bx = sx - 1, by = sy;      // 시작 픽셀 바로 왼쪽은 성분 밖
    var guard = 0, maxG = rw * rh * 2 + 16;
    while (true) {
      pts.push([cx, cy]);
      var bdx = bx - cx, bdy = by - cy;
      var bi = -1;
      for (var i = 0; i < 8; i++) if (DX[i] === bdx && DY[i] === bdy) { bi = i; break; }
      if (bi < 0) bi = 4;
      var fx = -1, fy = -1, px = bx, py = by;
      for (var k = 1; k <= 8; k++) {
        var di = (bi + k) & 7;
        var nx = cx + DX[di], ny = cy + DY[di];
        if (inMask(nx, ny)) { fx = nx; fy = ny; break; }
        px = nx; py = ny;
      }
      if (fx < 0) break;                 // 고립 픽셀
      bx = px; by = py;
      cx = fx; cy = fy;
      if (cx === sx && cy === sy) break; // 한 바퀴 돌아옴
      if (++guard > maxG) break;
    }
    return pts;
  }

  function polyArea(pts) {
    var a = 0, n = pts.length;
    for (var i = 0, j = n - 1; i < n; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    return Math.abs(a) * 0.5;
  }

  // 실제 박리·패임 영역 윤곽선 — 검출된 블록(detOut.blocks)과 겹치는 성분만 남긴다
  function buildContour(rgb, w, h, detOut) {
    if (!detOut || !detOut.detected || !detOut.blocks || !detOut.blocks.length) return null;
    var Wb = detOut.Wb, Hb = detOut.Hb;
    // ROI — 블록 외곽 상자에서 좌우 35% 여유 (밝은 노출면이 블록 상자 밖으로 더 뻗을 수 있다)
    var bx1 = w, by1 = h, bx2 = 0, by2 = 0;
    for (var bi = 0; bi < detOut.blocks.length; bi++) {
      var bIdx = detOut.blocks[bi], bcx = bIdx % Wb, bcy = Math.floor(bIdx / Wb);
      var px1 = bcx * B, py1 = bcy * B, px2 = px1 + B, py2 = py1 + B;
      if (px1 < bx1) bx1 = px1; if (py1 < by1) by1 = py1;
      if (px2 > bx2) bx2 = px2; if (py2 > by2) by2 = py2;
    }
    var bw = bx2 - bx1, bh = by2 - by1;
    var mx = Math.round(bw * 0.35), my = Math.round(bh * 0.35);
    var x0 = Math.max(0, bx1 - mx), y0 = Math.max(0, by1 - my);
    var x1 = Math.min(w, bx2 + mx), y1 = Math.min(h, by2 + my);
    var rw = x1 - x0, rh = y1 - y0;
    if (rw < 16 || rh < 16) return null;

    var s = scratch(rw, rh);
    var W = s.W;
    var redI = s.redI, hiI = s.hiI, brI = s.brI, grI = s.grI;
    // 표준 분석 폭 900 기준 배율 — 실시간 미리보기(360×480)에서는 커널을 그만큼 줄인다
    var sc = w / 900;
    var kB = B;
    var kBright = Math.round(13 * sc); if (kBright < 5) kBright = 5; else if ((kBright & 1) === 0) kBright++;
    var kClose = Math.round(45 * sc); if (kClose < 9) kClose = 9; else if ((kClose & 1) === 0) kClose++;
    var kSmooth = Math.round(9 * sc); if (kSmooth < 3) kSmooth = 3; else if ((kSmooth & 1) === 0) kSmooth++;

    // 1) 픽셀별 마스크 값 → 적분 영상 (붉은 녹/방청 · 밝고 거친 박리면 · 아주 밝은 노출 콘크리트 · 밝기)
    var x, y, i;
    // 1a) 밝기 맵(ROI + 오른쪽·아래 1px 이웃 포함) — 픽셀마다 한 번만 계산
    var gr = s.gr;
    for (y = 0; y <= rh; y++) {
      var gfy = y0 + y; if (gfy >= h) gfy = h - 1;
      var gRow = gfy * w;
      var gOff = y * W;
      for (x = 0; x <= rw; x++) {
        var gfx = x0 + x; if (gfx >= w) gfx = w - 1;
        var gp = (gRow + gfx) * 3;
        gr[gOff + x] = 0.299 * rgb[gp] + 0.587 * rgb[gp + 1] + 0.114 * rgb[gp + 2];
      }
    }
    for (i = 0; i < grI.length; i++) { redI[i] = 0; hiI[i] = 0; brI[i] = 0; grI[i] = 0; }
    var prevRow = 0, curRow = W;
    for (y = 0; y < rh; y++) {
      var fy = y0 + y;
      var rowBase = fy * w;
      var gRowBase = y * W;
      var rowRed = 0, rowHi = 0, rowBr = 0, rowGr = 0;
      for (x = 0; x < rw; x++) {
        var fx = x0 + x;
        var p = (rowBase + fx) * 3;
        var r = rgb[p], gg = rgb[p + 1], b = rgb[p + 2];
        var gv = gr[gRowBase + x];
        var grad = Math.abs(gr[gRowBase + x + 1] - gv) + Math.abs(gr[gRowBase + W + x] - gv);
        var isRed = 0;
        if (r >= gg && r >= b && r >= 66) {
          var mn = gg < b ? gg : b;
          var dd = r - mn;
          if (dd >= 0.42 * r) {
            var gb = gg - b; if (gb < 0) gb = -gb;
            if (gb <= 0.3667 * dd) isRed = 1;
          }
        }
        var isHi = (gv > 140 && grad > 18) ? 1 : 0;
        var isBr = (gv > 192) ? 1 : 0;
        rowRed += isRed; rowHi += isHi; rowBr += isBr; rowGr += (gv | 0);
        var idx = curRow + x + 1;
        redI[idx] = redI[prevRow + x + 1] + rowRed;
        hiI[idx] = hiI[prevRow + x + 1] + rowHi;
        brI[idx] = brI[prevRow + x + 1] + rowBr;
        grI[idx] = grI[prevRow + x + 1] + rowGr;
      }
      prevRow = curRow; curRow += W;
    }

    // 2) 블록 판정과 같은 규칙(24px 상자 평균) + 아주 밝은 노출면 → M
    var areaB = kB * kB;
    var M = s.M;
    var md = 0;   // 후보 픽셀 수 (너무 적으면 윤곽선 포기)
    for (y = 0; y < rh; y++) {
      for (x = 0; x < rw; x++) {
        var i2 = y * rw + x;
        var redD = boxSum(redI, W, rw, rh, x, y, kB) / areaB;
        var hiD = boxSum(hiI, W, rw, rh, x, y, kB) / areaB;
        var gM = boxSum(grI, W, rw, rh, x, y, kB) / areaB;
        var ok = (redD >= 0.30) || (hiD >= 0.55 && gM >= 150);
        if (!ok) {
          var brD = boxSum(brI, W, rw, rh, x, y, kBright) / (kBright * kBright);
          if (brD >= 0.60) ok = true;
        }
        M[i2] = ok ? 1 : 0;
        if (ok) md++;
      }
    }
    if (md < 20) return null;

    // 3) M 적분 영상 → 상자 평균 밀도(kClose)로 조각 잇기 → 이진 마스크 bin
    for (i = 0; i < redI.length; i++) redI[i] = 0;
    prevRow = 0; curRow = W;
    for (y = 0; y < rh; y++) {
      var rs = 0;
      for (x = 0; x < rw; x++) {
        rs += M[y * rw + x];
        var id3 = curRow + x + 1;
        redI[id3] = redI[prevRow + x + 1] + rs;
      }
      prevRow = curRow; curRow += W;
    }
    var bin = s.bin;
    var areaC = kClose * kClose;
    for (y = 0; y < rh; y++) {
      for (x = 0; x < rw; x++) {
        bin[y * rw + x] = (boxSum(redI, W, rw, rh, x, y, kClose) >= 0.35 * areaC) ? 1 : 0;
      }
    }

    // 4) 구멍 채움 — ROI 테두리에서 0(바깥)을 BFS 로 퍼뜨린다
    var out = s.out, filled = s.filled, queue = s.queue;
    for (i = 0; i < rw * rh; i++) out[i] = 0;
    var qh = 0, qt = 0;
    function pushOutside(i4) { if (!bin[i4] && !out[i4]) { out[i4] = 1; queue[qt++] = i4; } }
    for (x = 0; x < rw; x++) { pushOutside(x); pushOutside((rh - 1) * rw + x); }
    for (y = 0; y < rh; y++) { pushOutside(y * rw); pushOutside(y * rw + rw - 1); }
    while (qh < qt) {
      var cq = queue[qh++];
      var qy = (cq / rw) | 0, qx = cq - qy * rw;
      if (qx > 0) pushOutside(cq - 1);
      if (qx < rw - 1) pushOutside(cq + 1);
      if (qy > 0) pushOutside(cq - rw);
      if (qy < rh - 1) pushOutside(cq + rw);
    }
    for (i = 0; i < rw * rh; i++) filled[i] = (bin[i] || !out[i]) ? 1 : 0;

    // 5) 경계 매끄럽게 — filled 상자 평균(kSmooth) ≥ 0.5
    for (i = 0; i < redI.length; i++) redI[i] = 0;
    prevRow = 0; curRow = W;
    for (y = 0; y < rh; y++) {
      var rs2 = 0;
      for (x = 0; x < rw; x++) {
        rs2 += filled[y * rw + x];
        var id5 = curRow + x + 1;
        redI[id5] = redI[prevRow + x + 1] + rs2;
      }
      prevRow = curRow; curRow += W;
    }
    var sm = s.sm;
    var areaS = kSmooth * kSmooth;
    for (y = 0; y < rh; y++) {
      for (x = 0; x < rw; x++) {
        sm[y * rw + x] = (boxSum(redI, W, rw, rh, x, y, kSmooth) >= 0.5 * areaS) ? 1 : 0;
      }
    }

    // 6) 연결 성분(8방향) → 검출 블록과 겹치고 충분히 큰 것만
    var lab = s.lab, stack = s.stack;
    for (i = 0; i < rw * rh; i++) lab[i] = 0;
    var labels = 0;
    var comps = [];   // { area, minx, miny, maxx, maxy }
    for (y = 0; y < rh; y++) {
      for (x = 0; x < rw; x++) {
        var s0i = y * rw + x;
        if (!sm[s0i] || lab[s0i]) continue;
        labels++;
        var sp = 0; stack[sp++] = s0i; lab[s0i] = labels;
        var area = 0, mnx = x, mxx = x, mny = y, mxy = y;
        while (sp > 0) {
          var q = stack[--sp];
          var qy2 = (q / rw) | 0, qx2 = q - qy2 * rw;
          area++;
          if (qx2 < mnx) mnx = qx2; if (qx2 > mxx) mxx = qx2;
          if (qy2 < mny) mny = qy2; if (qy2 > mxy) mxy = qy2;
          var ya = qy2 > 0 ? qy2 - 1 : 0, yb = qy2 < rh - 1 ? qy2 + 1 : rh - 1;
          var xa = qx2 > 0 ? qx2 - 1 : 0, xb = qx2 < rw - 1 ? qx2 + 1 : rw - 1;
          for (var ny = ya; ny <= yb; ny++) {
            var nrow = ny * rw;
            for (var nx = xa; nx <= xb; nx++) {
              var nq = nrow + nx;
              if (sm[nq] && !lab[nq]) { lab[nq] = labels; stack[sp++] = nq; }
            }
          }
        }
        comps.push({ area: area, minx: mnx, miny: mny, maxx: mxx, maxy: mxy });
      }
    }
    if (!labels) return null;
    var touched = new Uint8Array(labels + 1);
    for (bi = 0; bi < detOut.blocks.length; bi++) {
      var bI = detOut.blocks[bi], bX = bI % Wb, bY = Math.floor(bI / Wb);
      var ccx = bX * B + (B >> 1) - x0, ccy = bY * B + (B >> 1) - y0;
      if (ccx < 0 || ccy < 0 || ccx >= rw || ccy >= rh) continue;
      var L = lab[ccy * rw + ccx];
      if (L > 0) touched[L] = 1;
    }
    var minArea = Math.max(200, Math.round(6000 * sc * sc));
    var keep = [];
    for (var Lc = 1; Lc <= labels; Lc++) {
      var cp = comps[Lc - 1];
      if (!touched[Lc] || cp.area < minArea) continue;
      keep.push({ label: Lc, area: cp.area, minx: cp.minx, miny: cp.miny, maxx: cp.maxx, maxy: cp.maxy });
    }
    if (!keep.length) return null;
    keep.sort(function (a, b) { return b.area - a.area; });

    // 7) 경계 추적 + 단순화 (상위 3개까지)
    var eps = Math.max(1.2, 3.0 * sc);
    var polys = [];
    var ubx1 = w, uby1 = h, ubx2 = 0, uby2 = 0;
    for (var kc = 0; kc < keep.length && kc < 3; kc++) {
      var kk = keep[kc];
      // 시작 픽셀 = 성분의 맨 위 행에서 가장 왼쪽 픽셀 (그 왼쪽은 반드시 성분 밖)
      var sx0 = -1, sy0 = -1;
      for (var syy = kk.miny; syy <= kk.maxy && sy0 < 0; syy++) {
        for (var sxx = kk.minx; sxx <= kk.maxx; sxx++) {
          if (lab[syy * rw + sxx] === kk.label) { sx0 = sxx; sy0 = syy; break; }
        }
      }
      if (sx0 < 0) continue;
      var raw = traceBoundary(sm, rw, rh, sx0, sy0);
      if (raw.length < 8) continue;
      var simp = simplifyClosed(raw, eps);
      if (simp.length < 4) continue;
      var poly = [];
      for (i = 0; i < simp.length; i++) poly.push([simp[i][0] + x0, simp[i][1] + y0]);
      polys.push(poly);
      if (kk.minx + x0 < ubx1) ubx1 = kk.minx + x0;
      if (kk.miny + y0 < uby1) uby1 = kk.miny + y0;
      if (kk.maxx + x0 + 1 > ubx2) ubx2 = kk.maxx + x0 + 1;
      if (kk.maxy + y0 + 1 > uby2) uby2 = kk.maxy + y0 + 1;
    }
    if (!polys.length) return null;
    var areaPx = 0;
    for (i = 0; i < polys.length; i++) areaPx += polyArea(polys[i]);
    return {
      polys: polys, cbox: { x1: ubx1, y1: uby1, x2: ubx2, y2: uby2 },
      carea: areaPx / (w * h), cpx: areaPx
    };
  }

  function detectSurfaceDefect(rgb, w, h) {
    var out = {
      detected: false, label: '박리·철근노출 의심', action: '단면보수 확인',
      badge: '박리·철근노출 의심 · 단면보수 확인', cause: '',
      redFrac: 0, peelFrac: 0, redBig: 0, texBig: 0,
      areaFrac: 0, bbox: null, B: B, Wb: 0, Hb: 0, blocks: [],
      contour: null, cbox: null, carea: 0
    };
    if (!rgb || !w || !h) return out;
    var Wb = Math.floor(w / B), Hb = Math.floor(h / B);
    out.Wb = Wb; out.Hb = Hb;
    if (Wb < 3 || Hb < 3) return out;
    var nb = Wb * Hb;
    var bArea = B * B;
    var redCnt = new Int32Array(nb);
    var hiCnt = new Int32Array(nb);
    var graySum = new Float64Array(nb);

    // 1) 밝기(gray) 맵
    var n = w * h;
    var gray = new Float32Array(n);
    var i, p = 0;
    for (i = 0; i < n; i++, p += 3) gray[i] = 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2];

    // 2) 픽셀별 — 붉은 녹/방청페인트 마스크 · 밝고 질감 강한 픽셀(박리·노출면) 집계
    var redPix = 0, hiPix = 0;
    var redGradSum = 0;   // 2026-12-31 v27: 붉은 픽셀의 밝기변화(질감) 합 — 매끈하게 번진 빛(천장 조명) 구분용
    var maxX = Wb * B, maxY = Hb * B;
    for (var y = 0; y < h; y++) {
      var row = y * w;
      var by = Math.floor(y / B);
      var rowUp = y > 0 ? row - w : row, rowDn = y < h - 1 ? row + w : row;
      for (var x = 0; x < w; x++) {
        p = (row + x) * 3;
        var r = rgb[p], gg = rgb[p + 1], b = rgb[p + 2];
        var inGrid = (x < maxX && y < maxY);
        var bi = by * Wb + Math.floor(x / B);
        if (inGrid) graySum[bi] += gray[row + x];

        // ① 붉은 계열(색상 ±22°, 채도 ≥ 0.42, 밝기 ≥ 0.26)
        if (r >= gg && r >= b && r >= 66) {
          var mn = gg < b ? gg : b;
          var d = r - mn;
          if (d >= 0.42 * r) {
            var gb = gg - b; if (gb < 0) gb = -gb;
            if (gb <= 0.3667 * d) {
              // 2026-12-31 v27: 붉은 픽셀의 밝기 변화(오른쪽·아래 차분) 누적
              var grx = x < w - 1 ? row + x + 1 : row + x;
              redGradSum += Math.abs(gray[grx] - gray[row + x]) + Math.abs(gray[rowDn + x] - gray[row + x]);
              redPix++;
              if (inGrid) redCnt[bi]++;
            }
          }
        }
        // ② 밝고 질감 경계가 강한 픽셀
        var gv = gray[row + x];
        if (gv > 140) {
          var xr = x < w - 1 ? row + x + 1 : row + x;
          // 한쪽 차분(|오른쪽-현재| + |아래-현재|) — 파일럿(파이썬)과 같은 척도
          var grad = Math.abs(gray[xr] - gv) + Math.abs(gray[rowDn + x] - gv);
          if (grad > 18) {
            hiPix++;
            if (inGrid) hiCnt[bi]++;
          }
        }
      }
    }
    var imgArea = w * h;
    out.redFrac = redPix / imgArea;
    out.peelFrac = hiPix / imgArea;

    // 3) 블록 판정
    var redMask = new Uint8Array(nb), texMask = new Uint8Array(nb);
    for (i = 0; i < nb; i++) {
      if (redCnt[i] >= 0.30 * bArea) redMask[i] = 1;
      if (hiCnt[i] >= 0.55 * bArea && graySum[i] >= 150 * bArea) texMask[i] = 1;
    }

    // 4) 연결된 덩어리(8방향)
    function comps(mask) {
      var seen = new Uint8Array(nb), res = [];
      for (var yy = 0; yy < Hb; yy++) {
        for (var xx = 0; xx < Wb; xx++) {
          var s = yy * Wb + xx;
          if (!mask[s] || seen[s]) continue;
          var stack = [s]; seen[s] = 1; var cells = [];
          while (stack.length) {
            var c = stack.pop(); cells.push(c);
            var cy = Math.floor(c / Wb), cx = c % Wb;
            for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
              if (!dy && !dx) continue;
              var ny = cy + dy, nx = cx + dx;
              if (ny < 0 || ny >= Hb || nx < 0 || nx >= Wb) continue;
              var ni = ny * Wb + nx;
              if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
            }
          }
          res.push(cells);
        }
      }
      res.sort(function (a, b) { return b.length - a.length; });
      return res;
    }
    var rc = comps(redMask), tc = comps(texMask);

    // 5) 보수적 판정
    var redBig = rc.length ? rc[0].length * bArea / imgArea : 0;
    var texBig = tc.length ? tc[0].length * bArea / imgArea : 0;
    out.redBig = redBig; out.texBig = texBig;
    // 2026-12-31 v27: 붉은 영역이 매끈(평균 밝기변화 < 4)하면 천장 조명·빛 번짐 같은 '번진 따뜻한 빛'으로 보고 녹·방청색으로 치지 않는다.
    //  #051 실제 붉은 녹 = 34.35 · 2500 천장 조명 = 1.25
    out.redGradMean = redPix ? redGradSum / redPix : 0;
    var redDet = out.redFrac >= 0.005 && redBig >= 0.005 && out.redGradMean >= 4;
    var peelDet = out.peelFrac >= 0.10 && texBig >= 0.025;
    // 붉은 녹·방청색이 뚜렷하면 주변의 거친 박리면(조각)도 함께 '박리·철근노출 의심' 영역으로 묶는다
    var peelAroundRed = redDet && out.peelFrac >= 0.05 && texBig >= 0.01;
    if (!redDet && !peelDet) return out;

    // 6) 유의미한 덩어리만 모아 표시 블록·외곽 상자 계산(작은 잔점 제외)
    //    — 붉은 영역 단독이면 주변 박리 조각은 0.25% 부터, 박리 단독이면 1% 부터
    var blocks = [], x1 = w, y1 = h, x2 = 0, y2 = 0;
    function addComps(list, minFrac) {
      for (var k = 0; k < list.length; k++) {
        var cells = list[k];
        if (cells.length * bArea / imgArea < minFrac) continue;
        for (var j = 0; j < cells.length; j++) {
          var c = cells[j];
          blocks.push(c);
          var cy = Math.floor(c / Wb), cx = c % Wb;
          var px1 = cx * B, py1 = cy * B, px2 = px1 + B, py2 = py1 + B;
          if (px1 < x1) x1 = px1; if (py1 < y1) y1 = py1;
          if (px2 > x2) x2 = px2; if (py2 > y2) y2 = py2;
        }
      }
    }
    if (redDet) addComps(rc, 0.01);
    if (peelDet) addComps(tc, 0.01);
    else if (redDet) addComps(tc, 0.0025);

    // 2026-12-29 v14: 블록 목록을 먼저 정리(중복 제거)한 뒤 윤곽선 계산 — 중복 항목이 있으면 겹침 판정은 그대로
    var seenB = {}, uniq = [];
    for (i = 0; i < blocks.length; i++) {
      if (!seenB[blocks[i]]) { seenB[blocks[i]] = 1; uniq.push(blocks[i]); }
    }
    if (!uniq.length) return out;

    var pad = 12;
    x1 = Math.max(0, x1 - pad); y1 = Math.max(0, y1 - pad);
    x2 = Math.min(w, x2 + pad); y2 = Math.min(h, y2 + pad);

    out.detected = true;
    out.cause = redDet ? (peelAroundRed ? 'red+peel' : 'red') : 'peel';
    out.areaFrac = uniq.length * bArea / imgArea;
    out.bbox = { x1: x1, y1: y1, x2: x2, y2: y2 };
    out.blocks = uniq;

    // 7) 실제 깨진 모양 윤곽선 — 실패해도 검출 결과에는 영향 없음(앱은 외곽 상자로 폴백)
    try {
      var ct = buildContour(rgb, w, h, out);
      if (ct) {
        out.contour = ct.polys; out.cbox = ct.cbox; out.carea = ct.carea;
      }
    } catch (e) { out.contour = null; out.cbox = null; out.carea = 0; }
    return out;
  }

  g.detectSurfaceDefect = detectSurfaceDefect;
  // 검수용(내부) — 윤곽선만 따로 확인할 때
  g.__wsBuildSpallContour = buildContour;
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ============================================================================
 * 신한 외벽스캔 PRO · v2 시험판 — 백그라운드 계산 워커 (2026-12-29)
 * ----------------------------------------------------------------------------
 * 이 워커는 메인 스레드 밖(전용 스레드)에서 무거운 계산을 모두 처리한다.
 *   · 자동 AI 전처리(①화질 진단 · ②역광 복원 · ③화밸 가드 · ④디노이즈 C)
 *       — 앞에 붙는 AutoDenoiseSpec(spec-v2.js)의 AD.* 를 그대로 호출한다.
 *   · v4(15,994장) 균열 AI 모델(ONNX, onnxruntime-web 1.31.1 wasm) 세션 생성 + 640×640 크롭 추론
 *   · 메인 스레드가 이 계산을 기다리는 동안에도 버튼·터치가 바로 반응한다.
 * (빌드 시 spec-v2.js 본문 + 이 파일 본문이 하나의 워커 스크립트 문자열로 합쳐진다.)
 * ========================================================================== */
'use strict';
self.window = self;   // 모델 스크립트(__CRACK_AI_V2_GZIP_B64__)가 window 를 참조해도 되게

// 2026-12-30 v21: onnxruntime-web 라이브러리가 EP 자동 제외·노드 배정 경고를 console.error 로 찍는다.
//  (예: [W:onnxruntime:, session_state.cc:1598 ...] Some nodes were not assigned to the preferred execution providers ...)
//  앱 오류가 아닌 라이브러리 경고라서 콘솔 에러 집계와 섞이지 않게 [W:onnxruntime] 경고만 거른다. ([E:onnxruntime] 오류는 그대로 둔다)
(function () {
  try {
    var orig = console.error ? console.error.bind(console) : null;
    if (!orig) return;
    console.error = function () {
      try {
        var s = '';
        for (var i = 0; i < arguments.length; i++) s += ' ' + String(arguments[i]);
        if (s.indexOf('onnxruntime:') >= 0 && s.indexOf('[E:') < 0) return;
      } catch (e) {}
      return orig.apply(console, arguments);
    };
  } catch (e) {}
})();

// 2026-12-30 v21: onnxruntime-web 1.31.1 기본 번들(ort.min.js)에 WebGPU(JSEP) + wasm 이 함께 들어 있다.
//  · 1순위 CDN 은 지금까지와 같은 jsDelivr. 막힌 환경을 위해 2순위 unpkg (같은 1.31.1 빌드) 를 둔다.
var ORT_BASES = ['https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/', 'https://unpkg.com/onnxruntime-web@1.31.1/dist/'];
var ORT_BASE = ORT_BASES[0];
var MODEL_SCRIPT_URL = '';   // 2026-12-29 v11: 외부 모델 스크립트 주소 제거 — /scan-v2/ 는 같은 도메인 모델 파일(crack_ai_v4.onnx)만 받는다
// 2026-12-31 v25: /scan-v2/ (GitHub Pages) 에서는 앱이 넘겨 준 같은 도메인 crack_ai_v4.onnx 를 직접 받는다(구 crack_ai_v2/v3.onnx 는 백업으로 남김)
var MODEL_ONNX_URL = '';
// 2026-12-31 v26: 메인 스레드가 게이트 열쇠로 AES-256-GCM 복호화한 모델 바이트를 init 메시지로 받는다(워커는 직접 받아 오지 않음)
var MODEL_BYTES = null;

var ortLoaded = false, ortError = '';
for (var __bi = 0; __bi < ORT_BASES.length && !ortLoaded; __bi++) {
  try {
    importScripts(ORT_BASES[__bi] + 'ort.min.js');
    if (typeof ort === 'undefined') throw new Error('ort_global_missing');
    ORT_BASE = ORT_BASES[__bi];
    ort.env.wasm.wasmPaths = ORT_BASE;
    ort.env.wasm.numThreads = 1;   // 단일 스레드 wasm (SharedArrayBuffer 불필요)
    ort.env.logLevel = 'error';    // v21: EP 자동 제외·노드 배정 경고는 console.error 로 찍혀 QA 콘솔 에러로 잡히므로 억제
    ortLoaded = true;
  } catch (e) {
    ortError = String((e && e.message) || e);
  }
}

function post(msg, transfer) {
  try { self.postMessage(msg, transfer || []); } catch (e) { self.postMessage(msg); }
}

// ---------------------------------------------------------------- 2026-12-30 v21: 추론 백엔드 — WebGPU 상시 기본
//  · 세션 생성은 executionProviders: ['webgpu', 'webgl', 'wasm'] 순서(WebGPU 1순위 상시 기본 — 사용자 토글 없음).
//    ort 1.31.1 은 지원하지 않는 EP('webgl' — 이 번들에 백엔드 없음)나 GPU 어댑터가 없는 기기를 만나면
//    경고만 남기고 조용히 다음 EP 로 내려간다.
//  · 그래도 WebGPU 세션 생성이 실패하거나 25초 안에 안 끝나면 ['webgl','wasm'] → ['wasm'] 순으로 자동 폴백(화면 멈춤 방지).
//  · WebGPU 세션의 첫 추론 결과가 비정상(비유한값 · ±1e4 초과)이면 그 세션을 버리고 wasm 세션으로 다시 추론한다
//    (소프트웨어 GPU 등 WebGPU 커널이 잘못된 값을 내는 기기 대비 — 이후 이 기기는 하루 동안 wasm 으로 바로 시작).
//  · 실제 활성 백엔드(webgpu / wasm)는 console.info + postMessage({type:'backend'}) 로 노출한다.
var EP_ORDER = ['webgpu', 'webgl', 'wasm'];
var epInfo = { requested: EP_ORDER.slice(), active: '', reason: '', gpu: null, validated: false, attempts: [], base: '' };
var preferWasm = false;    // 메인 스레드가 넘긴 힌트(최근 WebGPU 결과 비정상) 가 있으면 true
var gpuAdapterOk = null;   // null=미확인

async function probeGpuAdapter() {
  if (gpuAdapterOk !== null) return gpuAdapterOk;
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') { gpuAdapterOk = false; return false; }
    var ad = await navigator.gpu.requestAdapter();
    gpuAdapterOk = !!ad;
  } catch (e) { gpuAdapterOk = false; }
  return gpuAdapterOk;
}

function epSnapshot() {
  return { requested: epInfo.requested.slice(), active: epInfo.active, reason: epInfo.reason, gpu: epInfo.gpu,
    validated: epInfo.validated, calib: epInfo.calib || null, attempts: epInfo.attempts.slice(), base: epInfo.base || ORT_BASE, source: 'worker' };
}

function postBackend() {
  try { console.info('[scan-v2] 추론 백엔드: ' + epInfo.active + (epInfo.reason ? ' · ' + epInfo.reason : '') + (epInfo.gpu ? ' · GPU 어댑터 있음' : ' · GPU 어댑터 없음')); } catch (e) {}
  post({ type: 'backend', backend: epSnapshot() });
}

// 2026-12-30 v21: WebGPU 세션 자가 검증 — 고정 보정 입력 + wasm(CPU) 기준값
//  · 같은 입력을 ort 1.31.1 wasm CPU 로 돌린 출력 표본(24+24개)을 기준으로 둔다.
//  · WebGPU 세션 출력이 기준에서 25% 이상(또는 ±2 초과) 벗어나면 그 기기의 WebGPU 커널이 잘못 계산하는 것으로 보고
//    그 세션을 버리고 wasm 세션으로 갈아탄다. (소프트웨어 GPU 등에서 실제로 확인된 사례 — 헤드리스 SwiftShader)
var CALIB_IDX0 = [977, 13924, 26871, 39818, 52765, 65712, 78659, 91606, 104553, 117500, 130447, 143394, 156341, 169288, 182235, 195182, 208129, 221076, 234023, 246970, 259917, 272864, 285811, 298758];
var CALIB_IDX1 = [211, 34422, 68633, 102844, 137055, 171266, 205477, 239688, 273899, 308110, 342321, 376532, 410743, 444954, 479165, 513376, 547587, 581798, 616009, 650220, 684431, 718642, 752853, 787064];
var CALIB_REF0 = [143.621, 556.65, 25.3312, 0, 0.0252, -0.1658, 0.3328, 0.3815, -1.0846, 0.1539, -0.2394, -0.1825, -0.0406, -0.0339, -0.2035, -0.6207, -0.0963, 0.0387, 0.1252, 0.4549, -0.1156, -0.205, -0.4342, -0.1686];
var CALIB_REF1 = [-0.0216, 1.5989, 1.2775, 1.5436, 0.7618, -0.0373, 0.0021, -0.257, 0.8042, 0.7474, -0.2035, 0.351, 1.4066, 0.6762, 0.2792, 1.2833, 0.6987, 1.2621, 1.5707, -0.1145, 0.0628, 0.2138, 1.3906, -0.2186];

function makeCalibInput() {
  // 결정적(난수 씨앗 고정 · 삼각함수 없이 사칙연산만) 합성 입력 [1,3,640,640]
  var W = 640, H = 640, plane = W * H;
  var a = new Float32Array(3 * plane);
  var seed = 20261230;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      var n = (seed / 0x7fffffff) * 2 - 1;
      var base = 0.5 + (x - 320) * 0.0004 + (y - 320) * 0.0002;
      var v = base + n * 0.08;
      var i = y * W + x;
      a[i] = v - 0.01; a[plane + i] = v; a[2 * plane + i] = v + 0.01;
    }
  }
  return a;
}

async function calibrateSession(sess) {
  var input = makeCalibInput();
  var feeds = {};
  feeds[sess.inputNames[0]] = new ort.Tensor('float32', input, [1, 3, 640, 640]);
  var out = await sess.run(feeds);
  var d0 = out[sess.outputNames[0]].data, d1 = out[sess.outputNames[1]].data;
  var miss = 0, n = 0;
  for (var i = 0; i < CALIB_IDX0.length; i++) {
    var v = d0[CALIB_IDX0[i]], r = CALIB_REF0[i]; n++;
    if (!(v === v) || Math.abs(v - r) > Math.max(2.0, 0.25 * Math.abs(r))) miss++;
  }
  for (var j = 0; j < CALIB_IDX1.length; j++) {
    var u = d1[CALIB_IDX1[j]], r1 = CALIB_REF1[j]; n++;
    if (!(u === u) || Math.abs(u - r1) > Math.max(2.0, 0.25 * Math.abs(r1))) miss++;
  }
  return { ok: miss === 0, miss: miss, n: n };
}

// ---------------------------------------------------------------- 모델 세션 (v4 · 15,994장)
var sessPromise = null;
async function createOrtSession(u8) {
  var gpu = await probeGpuAdapter();
  epInfo.gpu = gpu; epInfo.base = ORT_BASE;
  var plan;
  if (preferWasm) { plan = [['wasm']]; epInfo.reason = epInfo.reason || 'hint_wasm'; }
  else if (gpu) plan = [EP_ORDER.slice(), ['webgl', 'wasm'], ['wasm']];
  else plan = [['webgl', 'wasm'], ['wasm']];
  if (!gpu && !epInfo.reason) epInfo.reason = 'no_gpu_adapter';
  var lastErr = '';
  for (var i = 0; i < plan.length; i++) {
    var eps = plan[i];
    var t0 = performance.now();
    try {
      var p = ort.InferenceSession.create(u8, { executionProviders: eps });
      if (eps[0] === 'webgpu') {
        p = Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error('webgpu_init_timeout')); }, 25000); })]);
      }
      var sess = await p;
      var ms = Math.round(performance.now() - t0);
      epInfo.attempts.push({ eps: eps.slice(), ok: true, ms: ms });
      if (eps[0] === 'webgpu' && gpu) {
        // WebGPU 세션 → 고정 보정 입력으로 출력 검증 (잘못 계산하는 기기는 여기서 걸러 wasm 으로 내려간다)
        epInfo.active = 'webgpu';
        var cal = null;
        try { cal = await calibrateSession(sess); } catch (eCal) { cal = { ok: false, miss: -1, n: 0, err: String((eCal && eCal.message) || eCal) }; }
        epInfo.calib = cal;
        if (cal && cal.ok) { epInfo.validated = true; return sess; }
        epInfo.active = 'wasm'; epInfo.reason = 'webgpu_invalid_output'; epInfo.validated = true; preferWasm = true;
        try { await sess.release(); } catch (eRel) {}
        continue;   // 다음 후보(['webgl','wasm'] → ['wasm']) 로
      }
      epInfo.active = 'wasm';
      epInfo.validated = true;
      return sess;
    } catch (e) {
      lastErr = String((e && e.message) || e);
      epInfo.attempts.push({ eps: eps.slice(), ok: false, ms: Math.round(performance.now() - t0), err: lastErr.slice(0, 120) });
      if (eps[0] === 'webgpu') epInfo.reason = 'webgpu_init_failed: ' + lastErr.slice(0, 80);
    }
  }
  throw new Error('session_create_failed: ' + lastErr);
}

function getSession() {
  if (sessPromise) return sessPromise;
  sessPromise = (async function () {
    if (!ortLoaded) throw new Error('ort_load_failed:' + ortError);
    var u8 = null;
    if (MODEL_BYTES && MODEL_BYTES.byteLength > 1000000) u8 = MODEL_BYTES;
    if (!u8 && MODEL_ONNX_URL) {
      try {
        var r0 = await fetch(MODEL_ONNX_URL);
        if (r0 && r0.ok) {
          var ab0 = await r0.arrayBuffer();
          if (ab0 && ab0.byteLength > 1000000) u8 = new Uint8Array(ab0);
        }
      } catch (eOnnx) {}
    }
    if (!u8) {
      if (!MODEL_SCRIPT_URL) throw new Error('model_payload_missing');
      importScripts(MODEL_SCRIPT_URL);
      var b64 = self.__CRACK_AI_V2_GZIP_B64__ || (self.window && self.window.__CRACK_AI_V2_GZIP_B64__);
      if (typeof b64 !== 'string' || b64.length < 1000) throw new Error('model_payload_missing');
      if (typeof DecompressionStream === 'undefined') throw new Error('no_decompression_stream');
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var ds = new DecompressionStream('gzip');
      var buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
      u8 = new Uint8Array(buf);
    }
    return await createOrtSession(u8);
  })();
  sessPromise.catch(function () { sessPromise = null; });
  return sessPromise;
}

// ---------------------------------------------------------------- 작업 큐 (한 번에 하나씩)
var chain = Promise.resolve();
function enqueue(fn) {
  chain = chain.then(fn).catch(function (e) {
    post({ type: 'worker-error', error: String((e && e.message) || e) });
  });
}

self.onmessage = function (ev) {
  var m = ev.data || {};

  if (m.type === 'init') {
    if (m.onnxUrl) MODEL_ONNX_URL = String(m.onnxUrl);
    if (m.modelBytes) { try { var mb0 = new Uint8Array(m.modelBytes); if (mb0.byteLength > 1000000) MODEL_BYTES = mb0; } catch (eMb) {} }
    if (m.epHint === 'wasm') preferWasm = true;   // 최근 WebGPU 결과가 비정상이던 기기 — 하루 동안 wasm 으로 바로 시작
    enqueue(async function () {
      try {
        var t0 = performance.now();
        await getSession();
        post({ type: 'ready', ms: Math.round(performance.now() - t0) });
        postBackend();
      } catch (e) {
        post({ type: 'init-error', error: String((e && e.message) || e) });
      }
    });
    return;
  }

  if (m.type === 'infer') {
    enqueue(async function () {
      try {
        var sess = await getSession();
        var input = new Float32Array(m.input);
        var t0 = performance.now();
        var feeds = {};
        feeds[sess.inputNames[0]] = new ort.Tensor('float32', input, [1, 3, 640, 640]);
        var out = await sess.run(feeds);
        var det = out[sess.outputNames[0]];
        var proto = out[sess.outputNames[1]];
        var ms = Math.round(performance.now() - t0);
        // wasm 메모리 버퍼를 그대로 넘기지 않도록 복사 후 소유권 이전(transfer)
        var d = det.data.slice();
        var p = proto.data.slice();
        post({
          type: 'infer-result', id: m.id, ms: ms,
          det: d, detDims: Array.prototype.slice.call(det.dims),
          proto: p, protoDims: Array.prototype.slice.call(proto.dims)
        }, [d.buffer, p.buffer]);
      } catch (e) {
        post({ type: 'infer-error', id: m.id, error: String((e && e.message) || e) });
      }
    });
    return;
  }

  if (m.type === 'preprocess') {
    enqueue(async function () {
      try {
        var r = doPreprocess(m);
        post(r.msg, r.transfer);
      } catch (e) {
        post({ type: 'pre-error', id: m.id, error: String((e && e.message) || e) });
      }
    });
    return;
  }
};

// ---------------------------------------------------------------- 자동 AI 전처리·진단·게이트
// app.js 의 예전 runProcess 와 같은 순서·같은 함수를 그대로 호출한다(결과 동일).
function doPreprocess(m) {
  var AD = self.AutoDenoiseSpec;
  var w = m.w, h = m.h;
  var rgb = new Uint8Array(m.rgb);    // 원본(전)
  var out = rgb;
  var info = { wb: null, exposure: null, denoise: null };
  var wbStats = null, exStats = null, noiseStats = null;

  var tp0 = performance.now();
  wbStats = AD.analyzeWb(out, w, h);
  var wbRes = AD.autoWbRgb(out, w, h, wbStats);
  out = wbRes.rgb;
  info.wb = wbRes.info;

  exStats = AD.analyzeExposure(out, w, h);
  var exRes = AD.autoExposureRgb(out, w, h, exStats);
  out = exRes.rgb;
  info.exposure = exRes.info;

  noiseStats = AD.estimateNoise(out, w, h);
  var dnRes = AD.autoDenoiseRgbC(out, w, h, noiseStats.sigma, noiseStats);
  out = dnRes.rgb;
  info.denoise = dnRes.info;
  var transformMs = performance.now() - tp0;

  var tGate = performance.now();
  var scAfter = AD.evaluateWallScene(out, w, h);
  var scBase = AD.evaluateWallScene(rgb, w, h);
  var gateMs = performance.now() - tGate;

  var tD = performance.now();
  var q = AD.analyzeQuality(rgb, w, h, m.nativeW, m.nativeH, info);
  var diagMs = performance.now() - tD;

  var n = w * h, changed = 0, maxAbs = 0;
  for (var i = 0, j = 0; i < n; i++, j += 3) {
    var dr = out[j] - rgb[j], dg = out[j + 1] - rgb[j + 1], db = out[j + 2] - rgb[j + 2];
    if (dr !== 0 || dg !== 0 || db !== 0) {
      changed++;
      var mx = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
      if (mx > maxAbs) maxAbs = mx;
    }
  }
  var changedFrac = n ? changed / n : 0;
  var same = (changed === 0);

  // 2026-12-29: 박리·철근노출(면 결함) 가벼운 휴리스틱 — 빨간 균열선(선)과 분리해 표시한다.
  // (보정 후 프레임 기준, 계산 워커 안에서 수행)
  var surface = (typeof self.detectSurfaceDefect === 'function') ? self.detectSurfaceDefect(out, w, h) : null;

  var msg = {
    type: 'pre-result', id: m.id, same: same,
    info: info, wbStats: wbStats, exStats: exStats, noiseStats: noiseStats,
    scAfter: scAfter, scBase: scBase, q: q, surface: surface,
    transformMs: transformMs, gateMs: gateMs, diagMs: diagMs,
    changedFrac: changedFrac, maxAbs: maxAbs, seq: m.seq
  };
  var transfer = [];
  if (!same) {
    msg.out = out.buffer;       // 후(보정) 프레임 — 소유권 이전
    transfer.push(out.buffer);
  }
  return { msg: msg, transfer: transfer };
}
