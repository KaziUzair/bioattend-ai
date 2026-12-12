import base64
import hashlib
import hmac
import io
import os
import time
from datetime import date, time as dt_time
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
import openpyxl
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from openpyxl.styles import Alignment, Font, PatternFill
from pydantic import BaseModel

import database
from face_engine import FaceEngine

load_dotenv(Path(__file__).parent / ".env")

ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "Admin@1234")
SESSION_SECRET = os.getenv("BIOMETRIC_ENCRYPTION_KEY", "bioattend-enterprise-secret").encode("utf-8")

app = FastAPI(title="BioAttend AI Enterprise API", version="2.6.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

database.init_db()
engine = FaceEngine()


# ---------- Auth Helpers ----------
def create_admin_token(expires_in_sec: int = 86400) -> str:
    exp = str(int(time.time()) + expires_in_sec)
    sig = hmac.new(SESSION_SECRET, exp.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{exp}.{sig}"


def verify_admin_token(authorization: Optional[str] = Header(default=None)) -> bool:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Admin login required.")
    token = authorization.split(" ", 1)[1].strip()
    if "." not in token:
        raise HTTPException(status_code=401, detail="Invalid admin token.")
    exp_str, sig = token.split(".", 1)
    expected_sig = hmac.new(SESSION_SECRET, exp_str.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        raise HTTPException(status_code=401, detail="Invalid session signature.")
    if int(exp_str) < int(time.time()):
        raise HTTPException(status_code=401, detail="Admin session expired. Please log in again.")
    return True


# ---------- Pydantic Schemas ----------
class AdminLoginRequest(BaseModel):
    password: str


class EnrollRequest(BaseModel):
    participant_code: str
    full_name: str
    department: str = "AI & ML"
    email: str = ""
    consent_given: bool
    frames_base64: list[str]


class UpdateParticipantRequest(BaseModel):
    full_name: str
    department: str
    email: str = ""


class ManualAttendanceRequest(BaseModel):
    participant_id: int
    attendance_date: str
    override_type: str = "present"  # "present" or "absent"
    reason_category: str = "Field Work / Client Visit"
    reason_note: str = ""
    check_in_time: Optional[str] = "09:30"
    check_out_time: Optional[str] = ""


class ShiftUpdateRequest(BaseModel):
    department: str
    shift_start: str
    shift_end: str
    grace_minutes: int = 15
    half_day_hours: float = 4.0
    overtime_hours: float = 8.5


# ---------- Image & Biometric Helpers ----------
def decode_base64_image(b64_str: str) -> np.ndarray:
    if "," in b64_str:
        b64_str = b64_str.split(",", 1)[1]
    img_bytes = base64.b64decode(b64_str)
    np_arr = np.frombuffer(img_bytes, np.uint8)
    frame = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
    if frame is None:
        raise ValueError("Invalid image data")
    return frame


def _process_enrollment_frames(frames_base64: list[str]) -> np.ndarray:
    embeddings = []
    for idx, b64_frame in enumerate(frames_base64[:3], start=1):
        try:
            frame = decode_base64_image(b64_frame)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"Sample {idx} could not be decoded.") from exc

        h, w = frame.shape[:2]
        if w > 480:
            scale = 480.0 / w
            frame = cv2.resize(frame, (480, int(h * scale)))

        ok, msg, _, emb = engine.extract_single_face(frame)
        del frame
        if not ok or emb is None:
            raise HTTPException(status_code=400, detail=f"Sample {idx} rejected: {msg}")
        embeddings.append(emb)

    return engine.average_embeddings(embeddings)


# ---------- Auth Endpoints ----------
@app.post("/api/admin/login")
def admin_login(payload: AdminLoginRequest):
    if not hmac.compare_digest(payload.password, ADMIN_PASSWORD):
        raise HTTPException(status_code=401, detail="Incorrect HR/Admin password.")
    return {"status": "authenticated", "token": create_admin_token()}


@app.get("/api/admin/verify")
def admin_verify(_: bool = Depends(verify_admin_token)):
    return {"authenticated": True}


# ---------- Dashboard, Reports, Shifts & Admin Endpoints ----------
@app.get("/api/dashboard")
def get_dashboard_stats():
    today_str = date.today().isoformat()
    participants = database.get_all_participants()
    all_today_logs = database.get_attendance_logs(filter_date=today_str)

    present_logs = [r for r in all_today_logs if not r["status"].startswith("Absent")]
    hr_absent_logs = [r for r in all_today_logs if r["status"].startswith("Absent")]
    logged_codes = {r["participant_code"] for r in all_today_logs}

    # Combine HR-marked Absent employees + Unscanned Absent employees
    absent_employees = []
    for r in hr_absent_logs:
        absent_employees.append(
            {
                "id": r["participant_id"],
                "participant_code": r["participant_code"],
                "full_name": r["full_name"],
                "department": r["department"],
                "email": "",
                "consent_timestamp": "",
                "absent_status": r["status"],
                "marked_by": r["marked_by"],
                "hr_reason": r["hr_reason"],
            }
        )
    for p in participants:
        if p["participant_code"] not in logged_codes:
            absent_employees.append(
                {
                    **p,
                    "absent_status": "Absent",
                    "marked_by": "System (No Scan)",
                    "hr_reason": "",
                }
            )

    total_enrolled = len(participants)
    present_today = len(present_logs)
    absent_today = len(absent_employees)
    on_time = sum(1 for r in present_logs if r["status"].startswith("On Time"))
    late = sum(1 for r in present_logs if r["status"].startswith("Late"))
    rate = round((present_today / total_enrolled * 100), 1) if total_enrolled > 0 else 0.0

    return {
        "total_enrolled": total_enrolled,
        "present_today": present_today,
        "absent_today": absent_today,
        "on_time": on_time,
        "late": late,
        "attendance_rate": rate,
        "today_logs": present_logs,
        "absent_employees": absent_employees,
        "participants": participants,
        "shifts": database.get_all_shifts(),
        "audit_logs": database.get_audit_logs(limit=35),
    }


@app.get("/api/reports/daily")
def get_daily_report(
    report_date: Optional[str] = None,
    status_filter: str = "all",
    _: bool = Depends(verify_admin_token),
):
    target_date = report_date or date.today().isoformat()
    rows = database.get_daily_full_report(target_date)

    if status_filter == "present":
        rows = [r for r in rows if r["category"] == "present"]
    elif status_filter == "absent":
        rows = [r for r in rows if r["category"] == "absent"]
    elif status_filter == "late":
        rows = [r for r in rows if r["is_late"]]
    elif status_filter == "hr":
        rows = [r for r in rows if r["marked_by"] == "HR / Admin"]

    return {"date": target_date, "records": rows}


@app.post("/api/shifts")
def save_department_shift(payload: ShiftUpdateRequest, _: bool = Depends(verify_admin_token)):
    database.update_department_shift(
        department=payload.department.strip(),
        shift_start=payload.shift_start,
        shift_end=payload.shift_end,
        grace_minutes=payload.grace_minutes,
        half_day_hours=payload.half_day_hours,
        overtime_hours=payload.overtime_hours,
    )
    return {"status": "success", "message": f"Saved shift rules for {payload.department}."}


@app.post("/api/attendance/override")
def override_attendance(payload: ManualAttendanceRequest, _: bool = Depends(verify_admin_token)):
    ok, message = database.manual_attendance_override(
        participant_id=payload.participant_id,
        attendance_date=payload.attendance_date,
        override_type=payload.override_type,
        reason_category=payload.reason_category,
        reason_note=payload.reason_note,
        check_in_time=payload.check_in_time,
        check_out_time=payload.check_out_time,
    )
    if not ok:
        raise HTTPException(status_code=400, detail=message)
    return {"status": "success", "message": message}


@app.post("/api/enroll")
def enroll_participant(payload: EnrollRequest, _: bool = Depends(verify_admin_token)):
    if not payload.consent_given:
        raise HTTPException(status_code=400, detail="Explicit informed consent is required.")
    if len(payload.frames_base64) < 3:
        raise HTTPException(status_code=400, detail="Please capture 3 face samples before submitting.")

    master_embedding = _process_enrollment_frames(payload.frames_base64)

    success, message = database.enroll_participant(
        participant_code=payload.participant_code,
        full_name=payload.full_name,
        email=payload.email,
        embedding=master_embedding,
        department=payload.department,
    )
    if not success:
        raise HTTPException(status_code=409, detail=message)

    return {"status": "success", "message": message}


@app.put("/api/participants/{participant_id}")
def update_participant(
    participant_id: int,
    payload: UpdateParticipantRequest,
    _: bool = Depends(verify_admin_token),
):
    if not payload.full_name.strip():
        raise HTTPException(status_code=400, detail="Full name cannot be empty.")
    ok, message = database.update_participant_details(
        participant_id=participant_id,
        full_name=payload.full_name,
        department=payload.department,
        email=payload.email,
    )
    if not ok:
        raise HTTPException(status_code=404, detail=message)
    return {"status": "success", "message": message}


@app.delete("/api/participants/{participant_id}")
def revoke_and_delete_participant(participant_id: int, _: bool = Depends(verify_admin_token)):
    database.delete_participant(participant_id)
    return {"status": "deleted", "message": "Biometric template and records permanently erased."}


@app.get("/api/export/excel")
def export_attendance_excel(
    filter_date: Optional[str] = None,
    status_filter: str = "all",
    _: bool = Depends(verify_admin_token),
):
    target_date = filter_date or date.today().isoformat()
    rows = database.get_daily_full_report(target_date)

    if status_filter == "present":
        rows = [r for r in rows if r["category"] == "present"]
    elif status_filter == "absent":
        rows = [r for r in rows if r["category"] == "absent"]
    elif status_filter == "late":
        rows = [r for r in rows if r["is_late"]]
    elif status_filter == "hr":
        rows = [r for r in rows if r["marked_by"] == "HR / Admin"]

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = f"Attendance_{target_date}"

    headers = [
        "Date",
        "Employee ID",
        "Full Name",
        "Department",
        "Status",
        "Recorded By",
        "HR Reason / Note",
        "Check-In",
        "Check-Out",
        "Working Hours",
        "Shift Result",
    ]
    keys = [
        "attendance_date",
        "participant_code",
        "full_name",
        "department",
        "status",
        "marked_by",
        "hr_reason",
        "check_in_time",
        "check_out_time",
        "working_hours",
        "shift_result",
    ]

    header_fill = PatternFill(start_color="0F172A", end_color="0F172A", fill_type="solid")
    header_font = Font(color="FFFFFF", bold=True)

    ws.append(headers)
    for cell in ws[1]:
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center")

    green_fill = PatternFill(start_color="DCFCE7", end_color="DCFCE7", fill_type="solid")
    amber_fill = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
    red_fill = PatternFill(start_color="FEE2E2", end_color="FEE2E2", fill_type="solid")

    for row_idx, r in enumerate(rows, start=2):
        ws.append([r.get(k, "") for k in keys])
        status_cell = ws.cell(row=row_idx, column=5)
        status_val = str(r.get("status", ""))
        if status_val.startswith("Absent"):
            status_cell.fill = red_fill
        elif status_val.startswith("Late"):
            status_cell.fill = amber_fill
        elif status_val.startswith("On Time"):
            status_cell.fill = green_fill

    for col in ws.columns:
        max_len = max(len(str(cell.value or "")) for cell in col)
        ws.column_dimensions[col[0].column_letter].width = min(max_len + 4, 42)

    output = io.BytesIO()
    wb.save(output)
    output.seek(0)

    return StreamingResponse(
        output,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f"attachment; filename=attendance_{target_date}_{status_filter}.xlsx"
        },
    )


# ---------- WebSocket: Real-Time Recognition & Blink Anti-Spoofing ----------
@app.websocket("/ws/recognize")
async def websocket_recognize(websocket: WebSocket):
    await websocket.accept()
    known_faces = database.load_active_embeddings()

    baseline_ear: dict[int, float] = {}
    verified_ids: set[int] = set()

    try:
        while True:
            data = await websocket.receive_json()
            b64_frame = data.get("frame")
            threshold = float(data.get("threshold", 0.50))
            require_liveness = bool(data.get("require_liveness", True))
            cutoff_str = data.get("cutoff_time", "09:30")

            if data.get("reload_db"):
                known_faces = database.load_active_embeddings()

            if not b64_frame:
                continue

            hh, mm = map(int, cutoff_str.split(":"))
            cutoff_t = dt_time(hh, mm)
            engine.threshold = threshold

            frame = decode_base64_image(b64_frame)
            h, w, _ = frame.shape
            detected = engine.detect_and_embed(frame)
            del frame

            detections_out = []
            newly_marked_event = None
            seen_pids_in_frame = set()

            for item in detected:
                x1, y1, x2, y2 = [int(v) for v in item["bbox"]]
                match, score = engine.match_face(item["embedding"], known_faces)

                if match:
                    pid = match["id"]
                    seen_pids_in_frame.add(pid)
                    ear_val = item.get("ear")

                    if not require_liveness:
                        verified_ids.add(pid)
                    elif ear_val is not None and pid not in verified_ids:
                        prev_max = baseline_ear.get(pid, ear_val)
                        if ear_val > prev_max:
                            baseline_ear[pid] = ear_val
                            prev_max = ear_val
                        else:
                            baseline_ear[pid] = prev_max

                        if (prev_max >= 0.21 and ear_val <= prev_max * 0.88) or ear_val < 0.235:
                            verified_ids.add(pid)

                    if pid in verified_ids:
                        newly_marked, status_msg = database.mark_attendance(pid, score, cutoff_t)
                        if newly_marked:
                            newly_marked_event = {
                                "participant_code": match["participant_code"],
                                "full_name": match["full_name"],
                                "status": status_msg,
                                "confidence": round(score, 3),
                            }
                        detections_out.append(
                            {
                                "bbox": [x1, y1, x2, y2],
                                "name": match["full_name"],
                                "code": match["participant_code"],
                                "score": round(score, 3),
                                "state": "verified",
                                "label": f"{match['full_name']} ({score:.2f}) • {status_msg}",
                            }
                        )
                    else:
                        ear_debug = f" [{ear_val:.2f}]" if ear_val is not None else ""
                        detections_out.append(
                            {
                                "bbox": [x1, y1, x2, y2],
                                "name": match["full_name"],
                                "code": match["participant_code"],
                                "score": round(score, 3),
                                "state": "liveness_pending",
                                "label": f"{match['full_name']} • Close Eyes Briefly{ear_debug}",
                            }
                        )
                else:
                    detections_out.append(
                        {
                            "bbox": [x1, y1, x2, y2],
                            "name": "Unregistered",
                            "code": "",
                            "score": round(score, 3),
                            "state": "unknown",
                            "label": f"Unknown ({score:.2f})",
                        }
                    )

            for tracked_pid in list(baseline_ear.keys()):
                if tracked_pid not in seen_pids_in_frame:
                    del baseline_ear[tracked_pid]
            for tracked_pid in list(verified_ids):
                if tracked_pid not in seen_pids_in_frame:
                    verified_ids.remove(tracked_pid)

            await websocket.send_json(
                {
                    "frame_size": [w, h],
                    "detections": detections_out,
                    "newly_marked": newly_marked_event,
                }
            )
    except WebSocketDisconnect:
        pass