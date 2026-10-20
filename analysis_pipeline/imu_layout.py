"""Read the IMU columns of A rows correctly, whichever firmware wrote them.

Until October 2026 the firmware's MPU6050 FIFO overflowed during startup.
The FIFO is 1024 bytes, not a multiple of the 12-byte sample, so every value
read afterwards was filed two places off:

    logged column      actually is
    accel_x, accel_y   gyro Y, gyro Z  (in g units: deg/s / 125)
    accel_z            accel X
    gyro_x, gyro_y     accel Y, accel Z  (in deg/s units: g x 125)
    gyro_z             gyro X

Logs from the fixed firmware have the columns right. is_shifted_layout()
tells the two apart and real_imu() undoes the shift, so the rest of the
pipeline can treat every log alike.
"""

import math

ACCEL_SCALE = 16384.0  # MPU6050 counts per g at +-2 g
GYRO_SCALE = 131.0     # MPU6050 counts per deg/s at +-250 deg/s
_TO_G = GYRO_SCALE / ACCEL_SCALE  # a value logged as deg/s, back to g

IMU_COLUMNS = ('accel_x', 'accel_y', 'accel_z', 'gyro_x', 'gyro_y', 'gyro_z')

_SAMPLE_ROWS = 5000


def _to_float(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _median(values):
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2.0


def is_shifted_layout(rows):
    """True if these rows come from firmware with the FIFO shift.

    rows may hold any record types; only A rows are looked at. Gravity gives
    it away: a real accelerometer always reads ~1 g. In a shifted log the
    three logged accel columns add up to ~0.1 g, while accel_z, gyro_x and
    gyro_y (converted back to g) make the ~1 g instead. Returns None when
    there are no A rows.

    Limit: a shifted log from a device mounted with its X axis vertical would
    read ~1 g on both and be taken as correct. No log so far was mounted like
    that.
    """
    a_rows = [row for row in rows if (row.get('record_type') or '').strip().upper() == 'A']
    if not a_rows:
        return None
    step = max(1, len(a_rows) // _SAMPLE_ROWS)
    logged, moved = [], []
    for row in a_rows[::step]:
        ax, ay, az, gx, gy, _ = (_to_float(row.get(col)) for col in IMU_COLUMNS)
        logged.append(math.sqrt(ax * ax + ay * ay + az * az))
        moved.append(math.sqrt(az * az + (gx * _TO_G) ** 2 + (gy * _TO_G) ** 2))
    return _median(logged) < 0.5 and 0.8 < _median(moved) < 1.2


def real_imu(row, shifted):
    """(accel_x, accel_y, accel_z, gyro_x, gyro_y, gyro_z) of one A row, in g and deg/s."""
    ax, ay, az, gx, gy, gz = (_to_float(row.get(col)) for col in IMU_COLUMNS)
    if not shifted:
        return ax, ay, az, gx, gy, gz
    return az, gx * _TO_G, gy * _TO_G, gz, ax / _TO_G, ay / _TO_G


def spm_signal(accel_y):
    """The input PicoGyroSpmDetector was tuned on: accel Y in deg/s units.

    The detector was tuned on what shifted logs call gyro_x, which is accel
    Y x ACCEL_SCALE / GYRO_SCALE. The fixed firmware feeds it the same
    thing, so for an old log this returns exactly its logged gyro_x.
    """
    return accel_y * ACCEL_SCALE / GYRO_SCALE
