"""Bring a log from before the October 2026 firmware fixes up to the current format.

Logs such as rowing_log003/005 were written with the MPU6050 FIFO shift (see
imu_layout) and with stroke_flag set by PicoStrokeDetector, which counted
most strokes twice. The UI takes its per-stroke pace from stroke_flag, so
those logs read wrong in it. This rewrites them the way the current firmware
would have written them:

  - A rows: the IMU columns un-shifted (imu_layout.real_imu), in the
    firmware's own format, and stroke_flag set on the samples where the
    firmware's SPM detector (PicoGyroSpmDetector, on the fore-aft
    acceleration) completes a catch.
  - G rows: spm as that detector reported it at the time, as in
    convert_spm_gyro.
  - S rows: dropped. The current firmware writes none (PicoStrokeDetector is
    disabled), and these were computed from the shifted columns.

Kept as recorded: everything the GPS measured, the G rows' rate (1 Hz in old
logs), and the A rows' timestamps (in logs 003/005 they end within 0.5 s of
the G rows, so the catches still line up with the GPS).

A log that is already current comes out with its IMU columns unchanged, and
stroke_flag and spm recomputed by the same detector.

Requires the OpenCox-RP2350 firmware repo alongside this one, like
convert_spm_gyro.

Usage (from the repo root):
    python -m analysis_pipeline.convert_old_log --input rowing_log003.csv --output rowing_log003_current.csv
    python -m analysis_pipeline.convert_old_log --input-dir old_logs --output-dir current_logs
"""

import argparse
import csv
import glob
import os
import sys

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

# convert_spm_gyro finds the firmware repo and imports the detector from it.
from analysis_pipeline.convert_spm_gyro import PicoGyroSpmDetector  # noqa: E402
from analysis_pipeline.imu_layout import IMU_COLUMNS, is_shifted_layout, real_imu, spm_signal  # noqa: E402
from analysis_pipeline.process_csv import MIXED_HEADER_COLUMNS  # noqa: E402

# The firmware's MIN_SPM and SPM_MAX in main.py; must match.
MIN_SPM = 14
MAX_SPM = 50


def convert_rows(rows):
    """Return (rows in the current format, was shifted, catches, S rows dropped)."""
    shifted = is_shifted_layout(rows)
    detector = PicoGyroSpmDetector(min_spm=MIN_SPM, max_spm=MAX_SPM)

    out_rows = []
    catches = 0
    dropped = 0
    for row in rows:
        record_type = (row.get('record_type') or '').strip().upper()
        if record_type == 'S':
            dropped += 1
            continue
        out_row = {col: row.get(col, '') for col in MIXED_HEADER_COLUMNS}

        if record_type == 'A':
            imu = real_imu(row, shifted)
            for col, value in zip(IMU_COLUMNS, imu):
                out_row[col] = '%.4f' % value
            uptime_ms = int(float(row.get('uptime_ms') or 0))
            caught = detector.update(spm_signal(imu[:3]), uptime_ms)
            out_row['stroke_flag'] = '1' if caught else '0'
            catches += 1 if caught else 0
        elif record_type == 'G':
            out_row['spm'] = '%.2f' % detector.get_spm()

        out_rows.append(out_row)

    return out_rows, shifted, catches, dropped


def convert_file(input_path, output_path):
    with open(input_path, 'r', newline='') as f:
        reader = csv.DictReader(f)
        if list(reader.fieldnames or []) != MIXED_HEADER_COLUMNS:
            raise ValueError('%s: not a mixed Pico log (unexpected header)' % input_path)
        rows = list(reader)

    out_rows, shifted, catches, dropped = convert_rows(rows)

    os.makedirs(os.path.dirname(output_path) or '.', exist_ok=True)
    with open(output_path, 'w', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=MIXED_HEADER_COLUMNS, lineterminator='\n')
        writer.writeheader()
        writer.writerows(out_rows)

    return shifted, catches, dropped


def _report(input_path, output_path, result):
    shifted, catches, dropped = result
    layout = 'shifted IMU columns, fixed' if shifted else 'IMU columns already correct'
    print('%s -> %s: %s; %d catches; %d S rows dropped' % (input_path, output_path, layout, catches, dropped))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--input', help='Single input CSV file (overrides --input-dir)')
    parser.add_argument('--output', help='Output path for --input (required if --input is set)')
    parser.add_argument('--input-dir', default='.', help='Directory of mixed CSV logs (default: repo root)')
    parser.add_argument('--output-dir', default='current_logs', help='Directory for converted logs (default: current_logs)')
    parser.add_argument('--pattern', default='rowing_log*.csv', help='Glob pattern within --input-dir')
    args = parser.parse_args()

    if args.input:
        if not args.output:
            parser.error('--output is required when --input is set')
        _report(args.input, args.output, convert_file(args.input, args.output))
        return

    input_paths = sorted(glob.glob(os.path.join(args.input_dir, args.pattern)))
    if not input_paths:
        print('No files matching %s in %s' % (args.pattern, args.input_dir))
        return
    for input_path in input_paths:
        output_path = os.path.join(args.output_dir, os.path.basename(input_path))
        _report(input_path, output_path, convert_file(input_path, output_path))


if __name__ == '__main__':
    main()
