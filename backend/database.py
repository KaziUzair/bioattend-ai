import os
import sqlite3
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

import numpy as np
from cryptography.fernet import Fernet
from dotenv import load_dotenv

BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / ".env")

# Cooldown in seconds before Check-In becomes eligible for Check-Out (30s for testing; 300s in production)
CHECKOUT_COOLDOWN_SECONDS = 30

DEFAULT_SHIFTS = [
    ("Engineering", "10:00", "19:00", 15, 4.0, 8.5),
    ("AI & ML", "09:30", "18:30", 15, 4.0, 8.5),
    ("Operations", "08:00", "17:00", 10, 4.0, 8.5),
    ("HR & Admin", "09:30", "18:00", 15, 4.0, 8.5),
    ("Sales & Marketing", "10:00", "19:00", 15, 4.0, 8.5),
]


def _get_db_path() -> Path:
    existing_db = next(BASE_DIR.glob("*.db"), None)
    return existing_db if existing_db else BASE_DIR / "bioattend.db"


def _get_cipher() -> Fernet:
    env_path = BASE_DIR / ".env"
    key = os.getenv("BIOMETRIC_ENCRYPTION_KEY") or os.getenv("FERNET_KEY")
    if not key:
        key = Fernet.generate_key().decode("utf-8")
        with open(env_path, "a", encoding="utf-8") as f:
            f.write(f"\nBIOMETRIC_ENCRYPTION_KEY={key}\n")
        os.environ["BIOMETRIC_ENCRYPTION_KEY"] = key
    return Fernet(key.encode("utf-8"))


CIPHER = _get_cipher()


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(_get_db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db() -> None:
    conn = get_connection()
    cur = conn.cursor()

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS participants (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            participant_code TEXT UNIQUE NOT NULL,
            full_name TEXT NOT NULL,
            department TEXT DEFAULT 'AI & ML',
            email TEXT DEFAULT '',
            encrypted_embedding BLOB NOT NULL,
            consent_timestamp TEXT NOT NULL
        )
        """
    )

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS attendance_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            participant_id INTEGER NOT NULL,
            attendance_date TEXT NOT NULL,
            check_in_time TEXT NOT NULL,
            check_out_time TEXT DEFAULT NULL,
            working_hours TEXT DEFAULT 'Working...',
            shift_result TEXT DEFAULT 'In Progress',
            confidence_score REAL NOT NULL,
            status TEXT NOT NULL,
            marked_by TEXT DEFAULT 'Biometric Kiosk',
            hr_reason TEXT DEFAULT '',
            FOREIGN KEY (participant_id) REFERENCES participants(id) ON DELETE CASCADE,
            UNIQUE(participant_id, attendance_date)
        )
        """
    )

    # Auto-migrate existing attendance_logs columns safely
    cur.execute("PRAGMA table_info(attendance_logs)")
    existing_cols = {row["name"] for row in cur.fetchall()}
    if "check_out_time" not in existing_cols:
        cur.execute("ALTER TABLE attendance_logs ADD COLUMN check_out_time TEXT DEFAULT NULL")
    if "working_hours" not in existing_cols:
        cur.execute("ALTER TABLE attendance_logs ADD COLUMN working_hours TEXT DEFAULT 'Working...'")
    if "shift_result" not in existing_cols:
        cur.execute("ALTER TABLE attendance_logs ADD COLUMN shift_result TEXT DEFAULT 'In Progress'")
    if "marked_by" not in existing_cols:
        cur.execute("ALTER TABLE attendance_logs ADD COLUMN marked_by TEXT DEFAULT 'Biometric Kiosk'")
    if "hr_reason" not in existing_cols:
        cur.execute("ALTER TABLE attendance_logs ADD COLUMN hr_reason TEXT DEFAULT ''")

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS department_shifts (
            department TEXT PRIMARY KEY,
            shift_start TEXT NOT NULL,
            shift_end TEXT NOT NULL,
            grace_minutes INTEGER DEFAULT 15,
            half_day_hours REAL DEFAULT 4.0,
            overtime_hours REAL DEFAULT 8.5
        )
        """
    )

    for dept, s_start, s_end, grace, half_h, ot_h in DEFAULT_SHIFTS:
        cur.execute(
            """
            INSERT OR IGNORE INTO department_shifts (
                department, shift_start, shift_end, grace_minutes, half_day_hours, overtime_hours
            )
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (dept, s_start, s_end, grace, half_h, ot_h),
        )

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            event_type TEXT NOT NULL,
            participant_code TEXT DEFAULT '',
            details TEXT NOT NULL
        )
        """
    )

    conn.commit()
    conn.close()


def _format_duration(seconds: float) -> str:
    total_mins = max(0, int(seconds // 60))
    hrs = total_mins // 60
    mins = total_mins % 60
    if hrs == 0 and mins == 0:
        return "< 1m"
    return f"{hrs}h {mins}m"


def _normalize_hms(time_str: str) -> str:
    parts = time_str.strip().split(":")
    if len(parts) == 2:
        return f"{int(parts[0]):02d}:{int(parts[1]):02d}:00"
    if len(parts) == 3:
        return f"{int(parts[0]):02d}:{int(parts[1]):02d}:{int(parts[2]):02d}"
    raise ValueError("Invalid time format. Use HH:MM or HH:MM:SS.")


def _evaluate_shift_metrics(
    cur: sqlite3.Cursor,
    dept: str,
    target_date_str: str,
    check_in_hms: str,
    check_out_hms: Optional[str] = None,
) -> tuple[str, str, str]:
    cur.execute("SELECT * FROM department_shifts WHERE department = ?", (dept,))
    shift = cur.fetchone()
    if shift:
        s_hh, s_mm = map(int, shift["shift_start"].split(":"))
        grace_mins = int(shift["grace_minutes"])
        half_day_hrs = float(shift["half_day_hours"])
        overtime_hrs = float(shift["overtime_hours"])
    else:
        s_hh, s_mm = (9, 30)
        grace_mins = 15
        half_day_hrs = 4.0
        overtime_hrs = 8.5

    in_dt = datetime.strptime(f"{target_date_str} {check_in_hms}", "%Y-%m-%d %H:%M:%S")
    cutoff_dt = in_dt.replace(hour=s_hh, minute=s_mm, second=0, microsecond=0) + timedelta(minutes=grace_mins)
    status = "On Time" if in_dt <= cutoff_dt else "Late"

    if not check_out_hms:
        return status, "Working...", "In Progress"

    out_dt = datetime.strptime(f"{target_date_str} {check_out_hms}", "%Y-%m-%d %H:%M:%S")
    if out_dt < in_dt:
        out_dt += timedelta(days=1)

    elapsed_sec = (out_dt - in_dt).total_seconds()
    worked_str = _format_duration(elapsed_sec)
    worked_hours_float = elapsed_sec / 3600.0

    if worked_hours_float < half_day_hrs:
        shift_result = "Half Day"
    elif worked_hours_float > overtime_hrs:
        ot_seconds = (worked_hours_float - overtime_hrs) * 3600.0
        shift_result = f"Overtime (+{_format_duration(ot_seconds)})"
    else:
        shift_result = "Full Day"

    return status, worked_str, shift_result


def get_all_shifts() -> list[dict]:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute("SELECT * FROM department_shifts ORDER BY department ASC")
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows


def update_department_shift(
    department: str,
    shift_start: str,
    shift_end: str,
    grace_minutes: int,
    half_day_hours: float,
    overtime_hours: float,
) -> None:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute(
        """
        INSERT INTO department_shifts (
            department, shift_start, shift_end, grace_minutes, half_day_hours, overtime_hours
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(department) DO UPDATE SET
            shift_start = excluded.shift_start,
            shift_end = excluded.shift_end,
            grace_minutes = excluded.grace_minutes,
            half_day_hours = excluded.half_day_hours,
            overtime_hours = excluded.overtime_hours
        """,
        (department, shift_start, shift_end, grace_minutes, half_day_hours, overtime_hours),
    )
    cur.execute(
        "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
        (
            datetime.now().isoformat(timespec="seconds"),
            "SHIFT_UPDATED",
            department,
            f"Updated {department} shift to {shift_start}–{shift_end} (Grace: {grace_minutes}m, OT > {overtime_hours}h).",
        ),
    )
    conn.commit()
    conn.close()


def enroll_participant(
    participant_code: str,
    full_name: str,
    email: str,
    embedding: np.ndarray,
    department: str = "AI & ML",
) -> tuple[bool, str]:
    conn = get_connection()
    cur = conn.cursor()
    now_iso = datetime.now().isoformat(timespec="seconds")

    vec_bytes = np.asarray(embedding, dtype=np.float32).tobytes()
    encrypted_blob = CIPHER.encrypt(vec_bytes)

    try:
        cur.execute(
            """
            INSERT INTO participants (
                participant_code, full_name, department, email, encrypted_embedding, consent_timestamp
            )
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (participant_code.strip(), full_name.strip(), department, email.strip(), encrypted_blob, now_iso),
        )
        cur.execute(
            "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
            (
                now_iso,
                "ENROLLMENT",
                participant_code.strip(),
                f"Consent verified & encrypted 512-D template stored for {full_name.strip()} ({department}).",
            ),
        )
        conn.commit()
        return True, f"Enrolled {full_name.strip()} ({participant_code.strip()}) in {department}."
    except sqlite3.IntegrityError:
        return False, f"Employee ID '{participant_code.strip()}' is already enrolled."
    finally:
        conn.close()


def update_participant_details(
    participant_id: int,
    full_name: str,
    department: str,
    email: str,
) -> tuple[bool, str]:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute("SELECT participant_code FROM participants WHERE id = ?", (participant_id,))
    row = cur.fetchone()
    if not row:
        conn.close()
        return False, "Employee not found."

    cur.execute(
        """
        UPDATE participants
        SET full_name = ?, department = ?, email = ?
        WHERE id = ?
        """,
        (full_name.strip(), department.strip(), email.strip(), participant_id),
    )
    cur.execute(
        "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
        (
            datetime.now().isoformat(timespec="seconds"),
            "EMPLOYEE_UPDATED",
            row["participant_code"],
            f"HR updated profile for {full_name.strip()} ({row['participant_code']}): Dept={department.strip()}, Email={email.strip() or 'N/A'}.",
        ),
    )
    conn.commit()
    conn.close()
    return True, f"Updated profile for {full_name.strip()}."


def manual_attendance_override(
    participant_id: int,
    attendance_date: str,
    override_type: str,
    reason_category: str,
    reason_note: str,
    check_in_time: Optional[str] = "09:30",
    check_out_time: Optional[str] = "",
) -> tuple[bool, str]:
    """
    Allows HR/Admin to explicitly mark an employee as:
    - 'present' (e.g., Field Work, Client Site Visit, Remote Duty, Missed Scan)
    - 'absent'  (e.g., Approved Leave, Sick Leave, Field Absence, Unexcused)
    Every action records 'Marked by HR/Admin' + the reason so there is full transparency.
    """
    clean_note = reason_note.strip()
    clean_cat = reason_category.strip()
    if not clean_cat and not clean_note:
        return False, "Please select or enter a reason so both HR and the employee have clear proof."

    full_reason = f"{clean_cat}: {clean_note}" if (clean_cat and clean_note) else (clean_cat or clean_note)

    conn = get_connection()
    cur = conn.cursor()
    cur.execute("SELECT participant_code, full_name, department FROM participants WHERE id = ?", (participant_id,))
    person = cur.fetchone()
    if not person:
        conn.close()
        return False, "Selected employee does not exist."

    if override_type == "absent":
        status = "Absent (By HR)"
        in_hms = "--:--:--"
        out_hms = None
        worked_str = "0h 0m"
        shift_result = f"Absent • {full_reason}"
    else:
        try:
            in_hms = _normalize_hms(check_in_time or "09:30")
            out_hms = _normalize_hms(check_out_time) if check_out_time and check_out_time.strip() else None
        except ValueError as exc:
            conn.close()
            return False, str(exc)

        base_status, worked_str, base_shift_result = _evaluate_shift_metrics(
            cur, person["department"], attendance_date, in_hms, out_hms
        )
        status = f"{base_status} (By HR)"
        shift_result = (
            f"{base_shift_result} • {full_reason}"
            if base_shift_result != "In Progress"
            else f"Field / HR Duty • {full_reason}"
        )

    cur.execute(
        """
        INSERT INTO attendance_logs (
            participant_id, attendance_date, check_in_time, check_out_time,
            working_hours, shift_result, confidence_score, status, marked_by, hr_reason
        )
        VALUES (?, ?, ?, ?, ?, ?, 1.0, ?, 'HR / Admin', ?)
        ON CONFLICT(participant_id, attendance_date) DO UPDATE SET
            check_in_time = excluded.check_in_time,
            check_out_time = excluded.check_out_time,
            working_hours = excluded.working_hours,
            shift_result = excluded.shift_result,
            status = excluded.status,
            marked_by = 'HR / Admin',
            hr_reason = excluded.hr_reason
        """,
        (participant_id, attendance_date, in_hms, out_hms, worked_str, shift_result, status, full_reason),
    )

    cur.execute(
        "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
        (
            datetime.now().isoformat(timespec="seconds"),
            "HR_ATTENDANCE_ACTION",
            person["participant_code"],
            f"Marked by HR/Admin for {person['full_name']} on {attendance_date}: Status={status} | Reason: {full_reason}.",
        ),
    )

    conn.commit()
    conn.close()
    return True, f"Recorded '{status}' for {person['full_name']} (Marked by HR/Admin)."


def load_active_embeddings() -> list[dict]:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute("SELECT id, participant_code, full_name, department, encrypted_embedding FROM participants")
    rows = cur.fetchall()
    conn.close()

    active = []
    for r in rows:
        raw_bytes = CIPHER.decrypt(r["encrypted_embedding"])
        emb = np.frombuffer(raw_bytes, dtype=np.float32)
        active.append(
            {
                "id": r["id"],
                "participant_code": r["participant_code"],
                "full_name": r["full_name"],
                "department": r["department"],
                "embedding": emb,
            }
        )
    return active


def mark_attendance(participant_id: int, confidence_score: float, fallback_cutoff_time=None) -> tuple[bool, str]:
    conn = get_connection()
    cur = conn.cursor()
    today_str = date.today().isoformat()
    now_dt = datetime.now()
    now_time_str = now_dt.strftime("%H:%M:%S")

    cur.execute("SELECT participant_code, full_name, department FROM participants WHERE id = ?", (participant_id,))
    person = cur.fetchone()
    dept = person["department"] if person else "AI & ML"

    cur.execute(
        """
        SELECT id, check_in_time, check_out_time, working_hours, shift_result, status, marked_by
        FROM attendance_logs
        WHERE participant_id = ? AND attendance_date = ?
        """,
        (participant_id, today_str),
    )
    existing = cur.fetchone()

    # 1. First scan today -> Record CHECK-IN
    if not existing:
        status, _, _ = _evaluate_shift_metrics(cur, dept, today_str, now_time_str, None)
        cur.execute(
            """
            INSERT INTO attendance_logs (
                participant_id, attendance_date, check_in_time, check_out_time,
                working_hours, shift_result, confidence_score, status, marked_by, hr_reason
            )
            VALUES (?, ?, ?, NULL, 'Working...', 'In Progress', ?, ?, 'Biometric Kiosk', '')
            """,
            (participant_id, today_str, now_time_str, round(confidence_score, 4), status),
        )
        if person:
            cur.execute(
                "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
                (
                    now_dt.isoformat(timespec="seconds"),
                    "CHECK_IN",
                    person["participant_code"],
                    f"{person['full_name']} ({dept}) checked in at {now_time_str} ({status}).",
                ),
            )
        conn.commit()
        conn.close()
        return True, f"Checked In ({status})"

    # If HR already marked them Absent for today, do not overwrite HR decision automatically
    if existing["status"].startswith("Absent"):
        conn.close()
        return False, f"{existing['status']} • Contact HR"

    # 2. Check cooldown before Check-Out
    if existing["check_in_time"] == "--:--:--":
        conn.close()
        return False, f"{existing['status']}"

    check_in_dt = datetime.strptime(f"{today_str} {existing['check_in_time']}", "%Y-%m-%d %H:%M:%S")
    elapsed_sec = (now_dt - check_in_dt).total_seconds()

    if elapsed_sec < CHECKOUT_COOLDOWN_SECONDS:
        remaining = int(CHECKOUT_COOLDOWN_SECONDS - elapsed_sec)
        conn.close()
        return False, f"Checked In ({existing['status']}) • Wait {remaining}s for Out"

    # 3. Record CHECK-OUT & Classify Half Day / Full Day / Overtime
    if not existing["check_out_time"]:
        _, worked_str, shift_result = _evaluate_shift_metrics(
            cur, dept, today_str, existing["check_in_time"], now_time_str
        )

        cur.execute(
            """
            UPDATE attendance_logs
            SET check_out_time = ?, working_hours = ?, shift_result = ?
            WHERE id = ?
            """,
            (now_time_str, worked_str, shift_result, existing["id"]),
        )
        if person:
            cur.execute(
                "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
                (
                    now_dt.isoformat(timespec="seconds"),
                    "CHECK_OUT",
                    person["participant_code"],
                    f"{person['full_name']} ({dept}) checked out at {now_time_str} • {worked_str} ({shift_result}).",
                ),
            )
        conn.commit()
        conn.close()
        return True, f"Checked Out • {worked_str} ({shift_result})"

    conn.close()
    return False, f"{existing['shift_result']} ({existing['working_hours']})"


def get_all_participants() -> list[dict]:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute(
        "SELECT id, participant_code, full_name, department, email, consent_timestamp FROM participants ORDER BY id DESC"
    )
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows


def get_attendance_logs(filter_date: Optional[str] = None) -> list[dict]:
    conn = get_connection()
    cur = conn.cursor()
    if filter_date:
        cur.execute(
            """
            SELECT a.participant_id, a.attendance_date, a.check_in_time,
                   COALESCE(a.check_out_time, '--:--:--') AS check_out_time,
                   COALESCE(a.working_hours, 'Working...') AS working_hours,
                   COALESCE(a.shift_result, 'In Progress') AS shift_result,
                   COALESCE(a.marked_by, 'Biometric Kiosk') AS marked_by,
                   COALESCE(a.hr_reason, '') AS hr_reason,
                   p.participant_code, p.full_name, p.department,
                   a.confidence_score, a.status
            FROM attendance_logs a
            JOIN participants p ON a.participant_id = p.id
            WHERE a.attendance_date = ?
            ORDER BY a.id DESC
            """,
            (filter_date,),
        )
    else:
        cur.execute(
            """
            SELECT a.participant_id, a.attendance_date, a.check_in_time,
                   COALESCE(a.check_out_time, '--:--:--') AS check_out_time,
                   COALESCE(a.working_hours, 'Working...') AS working_hours,
                   COALESCE(a.shift_result, 'In Progress') AS shift_result,
                   COALESCE(a.marked_by, 'Biometric Kiosk') AS marked_by,
                   COALESCE(a.hr_reason, '') AS hr_reason,
                   p.participant_code, p.full_name, p.department,
                   a.confidence_score, a.status
            FROM attendance_logs a
            JOIN participants p ON a.participant_id = p.id
            ORDER BY a.attendance_date DESC, a.id DESC
            """
        )
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows


def get_daily_full_report(target_date: str) -> list[dict]:
    """
    Returns a complete roster report for `target_date` combining:
    - Employees who checked in (or were marked Present/Absent by HR)
    - Enrolled employees who have no log on `target_date` (listed as 'Absent (Unmarked)')
    """
    participants = get_all_participants()
    logs_for_date = get_attendance_logs(filter_date=target_date)
    by_code = {row["participant_code"]: row for row in logs_for_date}

    report = []
    for p in participants:
        code = p["participant_code"]
        if code in by_code:
            row = by_code[code]
            category = "absent" if row["status"].startswith("Absent") else "present"
            is_late = row["status"].startswith("Late")
            report.append(
                {
                    "participant_id": p["id"],
                    "attendance_date": target_date,
                    "participant_code": code,
                    "full_name": p["full_name"],
                    "department": p["department"],
                    "check_in_time": row["check_in_time"],
                    "check_out_time": row["check_out_time"],
                    "working_hours": row["working_hours"],
                    "status": row["status"],
                    "shift_result": row["shift_result"],
                    "marked_by": row["marked_by"],
                    "hr_reason": row["hr_reason"],
                    "category": category,
                    "is_late": is_late,
                }
            )
        else:
            report.append(
                {
                    "participant_id": p["id"],
                    "attendance_date": target_date,
                    "participant_code": code,
                    "full_name": p["full_name"],
                    "department": p["department"],
                    "check_in_time": "--:--:--",
                    "check_out_time": "--:--:--",
                    "working_hours": "0h 0m",
                    "status": "Absent",
                    "shift_result": "Not Checked In",
                    "marked_by": "System (No Scan)",
                    "hr_reason": "",
                    "category": "absent",
                    "is_late": False,
                }
            )
    return report


def delete_participant(participant_id: int) -> None:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute("SELECT participant_code, full_name FROM participants WHERE id = ?", (participant_id,))
    person = cur.fetchone()
    cur.execute("DELETE FROM participants WHERE id = ?", (participant_id,))
    if person:
        cur.execute(
            "INSERT INTO audit_logs (timestamp, event_type, participant_code, details) VALUES (?, ?, ?, ?)",
            (
                datetime.now().isoformat(timespec="seconds"),
                "RIGHT_TO_ERASURE",
                person["participant_code"],
                f"Permanently erased biometric template and records for {person['full_name']}.",
            ),
        )
    conn.commit()
    conn.close()


def get_audit_logs(limit: int = 35) -> list[dict]:
    conn = get_connection()
    cur = conn.cursor()
    cur.execute(
        "SELECT timestamp, event_type, participant_code, details FROM audit_logs ORDER BY id DESC LIMIT ?",
        (limit,),
    )
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows