// Stroke shape: per-stroke catch/exit transient widths and the whole-stroke
// curve, measured from the A rows (fore-aft accel, gyro_z, stroke_flag).
// The anchors and the whole-stroke shape mirror OpenCox-RP2350
// analysis/stroke_measure.py, which dumps them as CSV for development checks;
// keep those in sync. Both sides use the same conventions so they agree
// exactly: edge-replicated (clamped) smoothing and detrend by the median of
// the smoothed signal — analysis/check_shape_sync.py verifies it on a log.
// (The Python extract keeps the older accel-band entry/exit durations on
// purpose; see its docstring for the differences.)
//
// The functions up to medianProfile() are pure (no DOM, no Chart), so they
// can be replayed under node against a real log. The render* functions at
// the bottom are the browser side.

// main.py SPM_AXIS_WEIGHTS, normalised: fore-aft acceleration in g.
const SHAPE_AXIS_WEIGHTS = (() => {
    const w = [0.0, 0.766, 0.643];
    const norm = Math.sqrt(w[0] * w[0] + w[1] * w[1] + w[2] * w[2]);
    return w.map((v) => v / norm);
})();

const SHAPE_SMOOTH_K = 5;          // samples, like the Python side
const SHAPE_DIP_WINDOW = [0.35, 0.85];  // catch dip searched in this fraction of the window
const SHAPE_CATCH_FRAC = 0.5;      // catch width measured at this fraction of the dip depth
const SHAPE_EXIT_WINDOW = 0.25;    // gyro exit spike searched in the first 25% of the window
const SHAPE_POINTS = 25;            // whole-stroke curve sampled at 0,4,...,100% of the stroke

// imu = {t, ax, ay, az, gz, flag} parallel arrays from loadLogFromCsvText.
// Returns one record per stroke (consecutive stroke_flag ticks within the
// firmware's stroke limits, monotonically stamped):
//   {win, flagMs, catchDipMs, catchBeginMs, catchEndMs, catchWidthMs,
//    exitBeginMs, exitEndMs, exitWidthMs, exitProminenceDps,
//    driveStartMs, driveEndMs, driveDurationMs, catchIdx, shape: [SHAPE_POINTS]}
// catch = accel dip transient (width at 50% of dip depth); exit = gyro_z
// spike just after the flag (width at half prominence). Both widths are
// representative widths of the transient, not real blade in/out durations.
// shape is the fore-aft accel over the whole stroke (this catch dip -> the
// next stroke's catch dip, i.e. drive + recovery), normalised by the
// stroke's peak |accel| (the drive peak). Strokes with no valid successor
// window get no shape.
function measureStrokeShapes(imu) {
    if (!imu || !imu.t.length) {
        return [];
    }
    const W = SHAPE_AXIS_WEIGHTS;
    const n = imu.t.length;
    const fa = new Array(n);
    for (let i = 0; i < n; i++) {
        fa[i] = W[0] * imu.ax[i] + W[1] * imu.ay[i] + W[2] * imu.az[i];
    }
    const gz = imu.gz;

    const flagIdx = [];
    for (let i = 0; i < n; i++) {
        if (imu.flag[i] === 1) {
            flagIdx.push(i);
        }
    }

    // Globally smoothed fore-aft accel, used for the whole-stroke shape
    // segments (each spans parts of two flag-to-flag windows). Clamped at
    // the log edges (= edge replication, like the Python side's edge-padded
    // convolve). The per-window measurements below keep their own clamped
    // smoothing.
    const gfa = new Array(n);
    {
        const half = SHAPE_SMOOTH_K >> 1;
        for (let i = 0; i < n; i++) {
            let sum = 0;
            for (let j = -half; j <= half; j++) {
                sum += fa[Math.min(n - 1, Math.max(0, i + j))];
            }
            gfa[i] = sum / SHAPE_SMOOTH_K;
        }
    }

    const strokes = [];
    for (let k = 0; k + 1 < flagIdx.length; k++) {
        const i0 = flagIdx[k];
        const i1 = flagIdx[k + 1];
        const spanMs = imu.t[i1] - imu.t[i0];
        if (spanMs < MIN_STROKE_MS || spanMs > MAX_STROKE_MS) {
            continue;
        }
        let monotonic = true;
        for (let i = i0 + 1; i <= i1; i++) {
            if (imu.t[i] <= imu.t[i - 1]) {
                monotonic = false;
                break;
            }
        }
        if (!monotonic) {
            continue;
        }

        const m = i1 - i0 + 1;
        // Smoothed, median-detrended fore-aft accel over the window. Clamped
        // (edge-replicated) smoothing, then detrend by the median of the
        // smoothed signal: the same convention as analysis/stroke_measure.py
        // (which edge-pads in numpy on purpose, see its docstring), so the
        // two implementations agree exactly.
        const s = new Array(m);
        {
            const raw = new Array(m);
            for (let i = 0; i < m; i++) {
                raw[i] = fa[i0 + i];
            }
            const half = SHAPE_SMOOTH_K >> 1;
            for (let i = 0; i < m; i++) {
                let sum = 0;
                for (let j = -half; j <= half; j++) {
                    const idx = Math.min(m - 1, Math.max(0, i + j));
                    sum += raw[idx];
                }
                s[i] = sum / SHAPE_SMOOTH_K;
            }
            const med = median(s);
            for (let i = 0; i < m; i++) {
                s[i] -= med;
            }
        }

        const dipLo = Math.floor(SHAPE_DIP_WINDOW[0] * m);
        const dipHi = Math.min(m - 1, Math.floor(SHAPE_DIP_WINDOW[1] * m));
        let dip = dipLo;
        for (let i = dipLo + 1; i <= dipHi; i++) {
            if (s[i] < s[dip]) dip = i;
        }

        // catch transient: width at 50% of the dip depth
        const catchThr = s[dip] + (-s[dip]) * 0.5;
        let lo = dip;
        while (lo > 0 && s[lo] < catchThr) lo--;
        let hi = dip;
        while (hi < m - 1 && s[hi] < catchThr) hi++;

        // exit transient: gyro_z spike in the first quarter of the window,
        // width at half prominence
        const gzs = new Array(m);
        {
            const raw = new Array(m);
            for (let i = 0; i < m; i++) raw[i] = gz[i0 + i];
            const half = SHAPE_SMOOTH_K >> 1;
            for (let i = 0; i < m; i++) {
                let sum = 0;
                for (let j = -half; j <= half; j++) {
                    sum += raw[Math.min(m - 1, Math.max(0, i + j))];
                }
                gzs[i] = sum / SHAPE_SMOOTH_K;
            }
            const gmed = median(gzs);
            for (let i = 0; i < m; i++) {
                gzs[i] -= gmed;
            }
        }
        const pkHi = Math.floor(0.25 * m);
        let pk = 0;
        for (let i = 1; i <= pkHi; i++) {
            if (gzs[i] > gzs[pk]) pk = i;
        }
        const prom = gzs[pk];
        const halfP = prom / 2;
        let lo2 = pk;
        while (lo2 > 0 && gzs[lo2] > halfP) lo2--;
        let hi2 = pk;
        while (hi2 < m - 1 && gzs[hi2] > halfP) hi2++;

        strokes.push({
            win: k,
            flagMs: imu.t[i0],
            catchDipMs: imu.t[i0 + dip],
            catchBeginMs: imu.t[i0 + lo],
            catchEndMs: imu.t[i0 + hi],
            catchWidthMs: imu.t[i0 + hi] - imu.t[i0 + lo],
            exitBeginMs: imu.t[i0 + lo2],
            exitEndMs: imu.t[i0 + hi2],
            exitWidthMs: imu.t[i0 + hi2] - imu.t[i0 + lo2],
            exitProminenceDps: prom,
            driveStartMs: imu.t[i0 + dip],
            driveEndMs: imu.t[i1],
            driveDurationMs: imu.t[i1] - imu.t[i0 + dip],
            catchIdx: i0 + dip
        });
    }

    // Whole-stroke shape: this stroke's catch dip to the next stroke's catch
    // dip (drive + recovery), from the globally smoothed signal, detrended
    // per stroke and normalised by the stroke's peak |accel| (the drive
    // peak — the recovery sits near zero). Strokes whose successor window
    // was dropped (gap outside the stroke limits) get no shape.
    for (let k = 0; k + 1 < strokes.length; k++) {
        if (strokes[k + 1].win !== strokes[k].win + 1) {
            continue;
        }
        const c0 = strokes[k].catchIdx;
        const c1 = strokes[k + 1].catchIdx;
        if (c1 <= c0) {
            continue;
        }
        const len = c1 - c0 + 1;
        const seg = new Array(len);
        for (let i = 0; i < len; i++) {
            seg[i] = gfa[c0 + i];
        }
        const med = median(seg);
        let peak = 1e-9;
        for (let i = 0; i < len; i++) {
            seg[i] -= med;
            peak = Math.max(peak, Math.abs(seg[i]));
        }
        const shape = new Array(SHAPE_POINTS);
        for (let p = 0; p < SHAPE_POINTS; p++) {
            const g = (p / (SHAPE_POINTS - 1)) * (len - 1);
            const g0 = Math.floor(g);
            const g1 = Math.min(len - 1, g0 + 1);
            const frac = g - g0;
            shape[p] = (seg[g0] * (1 - frac) + seg[g1] * frac) / peak;
        }
        strokes[k].shape = shape;
    }
    return strokes;
}

// Full width at half maximum of a sample, via a histogram: the width between
// the outermost bins at or above half the peak bin's count.
function fwhm(values, binCount = 30) {
    if (!values.length) {
        return {fwhm: 0, peak: 0, binWidth: 0};
    }
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (max <= min) {
        return {fwhm: 0, peak: min, binWidth: 0};
    }
    const binWidth = (max - min) / binCount;
    const counts = new Array(binCount).fill(0);
    values.forEach((v) => {
        const idx = Math.min(binCount - 1, Math.floor((v - min) / binWidth));
        counts[idx]++;
    });
    let peakBin = 0;
    counts.forEach((c, i) => {
        if (c > counts[peakBin]) peakBin = i;
    });
    const half = counts[peakBin] / 2;
    let left = peakBin;
    while (left > 0 && counts[left - 1] >= half) left--;
    let right = peakBin;
    while (right < binCount - 1 && counts[right + 1] >= half) right++;
    return {
        fwhm: (right - left + 1) * binWidth,
        peak: min + (peakBin + 0.5) * binWidth,
        binWidth
    };
}

// Per-phase median of the whole-stroke curves: medianProfile[i] is the
// median of every stroke's shape[i].
function medianProfile(strokes) {
    if (!strokes.length) {
        return [];
    }
    const out = new Array(SHAPE_POINTS);
    for (let p = 0; p < SHAPE_POINTS; p++) {
        out[p] = median(strokes.map((s) => s.shape[p]));
    }
    return out;
}

// ---------------------------------------------------------------------------
// Browser side: the three stroke-shape charts.
// ---------------------------------------------------------------------------

let strokeMeasurements = [];

function updateStrokeShapeUI(imu) {
    strokeMeasurements = measureStrokeShapes(imu);
    renderDurationChart('catchWidthChart', 'catchWidthFwhm',
        strokeMeasurements.map((s) => s.catchWidthMs), 'ms');
    renderDurationChart('exitWidthChart', 'exitWidthFwhm',
        strokeMeasurements.map((s) => s.exitWidthMs), 'ms');
    renderDriveShapeChart();
}

// Histogram of a width sample with the median drawn as a vertical line on
// the distribution and the FWHM in the card's caption.
function renderDurationChart(canvasId, labelId, values, unit) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) {
        return;
    }
    const existing = Chart.getChart(canvasId);
    if (existing) {
        existing.destroy();
    }
    const label = document.getElementById(labelId);
    if (!values.length) {
        if (label) label.textContent = '';
        return;
    }
    const f = fwhm(values);
    const med = median(values);
    if (label) {
        label.textContent = 'FWHM ' + Math.round(f.fwhm) + ' ' + unit
            + ' · median ' + Math.round(med) + ' ' + unit;
    }
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    // A single distinct value would give a zero-width bin range.
    const hiSafe = hi > lo ? hi : lo + 1;
    const hist = buildHistogram(values, lo, hiSafe, 30);
    const medianLine = {
        id: 'medianLine',
        afterDatasetsDraw(chart) {
            const {ctx, chartArea, scales} = chart;
            if (!chartArea) return;
            const px = scales.x.getPixelForValue(med);
            ctx.save();
            ctx.strokeStyle = THEME.highlight;
            ctx.lineWidth = 2;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(px, chartArea.top);
            ctx.lineTo(px, chartArea.bottom);
            ctx.stroke();
            ctx.restore();
        }
    };
    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: {
            // {x, y} points on a linear x scale (not category labels), so the
            // median line below can be placed by value with getPixelForValue.
            datasets: [{
                data: hist.binCenters.map((c, i) => ({x: c, y: hist.percentages[i]})),
                backgroundColor: THEME.accentSoft,
                borderColor: THEME.accent,
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {legend: {display: false}},
            scales: {
                x: {
                    type: 'linear',
                    min: lo,
                    max: hiSafe,
                    title: {display: true, text: unit},
                    ticks: {maxTicksLimit: 8}
                },
                y: {title: {display: true, text: '% of strokes'}, beginAtZero: true}
            }
        },
        plugins: [medianLine]
    });
}

// The stroke plot: a density shade (opacity = how many strokes' curves pass
// through each cell) with the median profile as a solid line.
function renderDriveShapeChart() {
    const canvas = document.getElementById('driveShapeChart');
    if (!canvas) {
        return;
    }
    const existing = Chart.getChart('driveShapeChart');
    if (existing) {
        existing.destroy();
    }
    const emptyHint = document.getElementById('driveShapeEmpty');
    const shaped = strokeMeasurements.filter((s) => s.shape);
    if (!shaped.length) {
        if (emptyHint) {
            emptyHint.style.display = 'flex';
        }
        return;
    }
    if (emptyHint) {
        emptyHint.style.display = 'none';
    }

    const X_BINS = 50;
    const Y_MIN = -1.15;
    const Y_MAX = 1.15;
    const Y_BINS = 40;
    const grid = new Array(X_BINS).fill(0).map(() => new Array(Y_BINS).fill(0));
    shaped.forEach((s) => {
        // Sample every x-bin, interpolating between the shape points, so the
        // shade stays continuous when X_BINS > SHAPE_POINTS (otherwise only
        // every other column is hit and the shade stripes).
        for (let xb = 0; xb < X_BINS; xb++) {
            const g = (xb / X_BINS) * (SHAPE_POINTS - 1);
            const g0 = Math.floor(g);
            const g1 = Math.min(SHAPE_POINTS - 1, g0 + 1);
            const v = s.shape[g0] * (1 - (g - g0)) + s.shape[g1] * (g - g0);
            const yb = Math.min(Y_BINS - 1, Math.max(0, Math.floor((v - Y_MIN) / (Y_MAX - Y_MIN) * Y_BINS)));
            grid[xb][yb]++;
        }
    });
    let maxCount = 1;
    grid.forEach((col) => col.forEach((c) => { maxCount = Math.max(maxCount, c); }));

    const xs = [];
    for (let p = 0; p < SHAPE_POINTS; p++) {
        xs.push((p / (SHAPE_POINTS - 1)) * 100);
    }
    const med = medianProfile(shaped);

    const densityPlugin = {
        id: 'driveDensity',
        beforeDatasetsDraw(chart) {
            const {ctx, chartArea, scales} = chart;
            if (!chartArea) return;
            const x = scales.x;
            const y = scales.y;
            const cw = chartArea.right - chartArea.left;
            const chh = chartArea.bottom - chartArea.top;
            ctx.save();
            for (let xb = 0; xb < X_BINS; xb++) {
                for (let yb = 0; yb < Y_BINS; yb++) {
                    const c = grid[xb][yb];
                    if (!c) continue;
                    const alpha = 0.10 + 0.65 * (c / maxCount);
                    const px = x.getPixelForValue((xb / X_BINS) * 100);
                    const px2 = x.getPixelForValue(((xb + 1) / X_BINS) * 100);
                    // yb indexes value bands ascending (yb=0 is the lowest band):
                    // map the band's value range to pixels, top edge first.
                    const vTop = Y_MIN + ((yb + 1) / Y_BINS) * (Y_MAX - Y_MIN);
                    const vBot = Y_MIN + (yb / Y_BINS) * (Y_MAX - Y_MIN);
                    const py = y.getPixelForValue(vTop);
                    const py2 = y.getPixelForValue(vBot);
                    ctx.fillStyle = 'rgba(77, 163, 255, ' + alpha.toFixed(3) + ')';
                    ctx.fillRect(px, py, Math.max(1, px2 - px), Math.max(1, py2 - py));
                }
            }
            ctx.restore();
        }
    };

    new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: {
            labels: xs,
            datasets: [{
                label: 'median stroke',
                data: med,
                borderColor: THEME.highlight,
                borderWidth: 3,
                pointRadius: 0,
                tension: 0.3,
                fill: false
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {display: false},
                tooltip: {
                    callbacks: {
                        title: (items) => items[0].label + '% of stroke',
                        label: (item) => 'median ' + Number(item.parsed.y).toFixed(2)
                    }
                }
            },
            scales: {
                x: {
                    type: 'linear',
                    min: 0,
                    max: 100,
                    title: {display: true, text: '% of stroke (catch to next catch: drive + recovery)'},
                    ticks: {maxTicksLimit: 11}
                },
                y: {
                    min: Y_MIN,
                    max: Y_MAX,
                    title: {display: true, text: 'fore-aft accel (g, drive-peak normalised)'}
                }
            }
        },
        plugins: [densityPlugin]
    });
}
