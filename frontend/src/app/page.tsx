"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import {
  ShieldCheck,
  Camera,
  UserPlus,
  FileSpreadsheet,
  Lock,
  Unlock,
  KeyRound,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  ScanFace,
  Activity,
  Clock,
  Save,
  Edit3,
  UserX,
  ClipboardCheck,
  FileBarChart2,
  X,
} from "lucide-react";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";
const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "ws://127.0.0.1:8000/ws/recognize";

interface DetectionBox {
  bbox: [number, number, number, number];
  name: string;
  code: string;
  score: number;
  state: "verified" | "liveness_pending" | "unknown";
  label: string;
}

interface AttendanceLog {
  participant_id: number;
  attendance_date: string;
  check_in_time: string;
  check_out_time: string;
  working_hours: string;
  shift_result: string;
  marked_by: string;
  hr_reason: string;
  participant_code: string;
  full_name: string;
  department: string;
  confidence_score: number;
  status: string;
}

interface ParticipantRecord {
  id: number;
  participant_code: string;
  full_name: string;
  department: string;
  email: string;
  consent_timestamp: string;
  absent_status?: string;
  marked_by?: string;
  hr_reason?: string;
}

interface DailyReportRecord {
  participant_id: number;
  attendance_date: string;
  participant_code: string;
  full_name: string;
  department: string;
  check_in_time: string;
  check_out_time: string;
  working_hours: string;
  status: string;
  shift_result: string;
  marked_by: string;
  hr_reason: string;
  category: "present" | "absent";
  is_late: boolean;
}

interface DepartmentShift {
  department: string;
  shift_start: string;
  shift_end: string;
  grace_minutes: number;
  half_day_hours: number;
  overtime_hours: number;
}

interface AuditLog {
  timestamp: string;
  event_type: string;
  participant_code: string;
  details: string;
}

interface DashboardData {
  total_enrolled: number;
  present_today: number;
  absent_today: number;
  on_time: number;
  late: number;
  attendance_rate: number;
  today_logs: AttendanceLog[];
  absent_employees: ParticipantRecord[];
  participants: ParticipantRecord[];
  shifts: DepartmentShift[];
  audit_logs: AuditLog[];
}

export default function BioAttendDashboard() {
  const [activeTab, setActiveTab] = useState<
    "scanner" | "reports" | "enroll" | "shifts" | "privacy"
  >("scanner");
  const [stats, setStats] = useState<DashboardData | null>(null);
  const [editableShifts, setEditableShifts] = useState<DepartmentShift[]>([]);

  // Admin & Kiosk Security State
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginPassword, setLoginPassword] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

  // Scanner Settings (requireLiveness defaults to false for buffalo_sc cloud compatibility)
  const [scannerActive, setScannerActive] = useState(false);
  const [threshold, setThreshold] = useState(0.5);
  const [requireLiveness, setRequireLiveness] = useState(false);
  const [toastMsg, setToastMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Live Video & Overlay Refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const isWaitingForFrameRef = useRef<boolean>(false);

  // Enrollment State
  const enrollVideoRef = useRef<HTMLVideoElement | null>(null);
  const [enrollCamOn, setEnrollCamOn] = useState(false);
  const [consentGiven, setConsentGiven] = useState(false);
  const [pCode, setPCode] = useState("");
  const [pName, setPName] = useState("");
  const [pDept, setPDept] = useState("AI & ML");
  const [pEmail, setPEmail] = useState("");
  const [capturedFrames, setCapturedFrames] = useState<string[]>([]);
  const [submittingEnroll, setSubmittingEnroll] = useState(false);

  // Edit Employee State
  const [editingEmpId, setEditingEmpId] = useState<number | null>(null);
  const [editEmpName, setEditEmpName] = useState("");
  const [editEmpDept, setEditEmpDept] = useState("AI & ML");
  const [editEmpEmail, setEditEmpEmail] = useState("");

  // HR Manual Mark Present / Absent with Reason State (initialized empty for Next.js 16 prerender safety)
  const [ovParticipantId, setOvParticipantId] = useState<number>(0);
  const [ovDate, setOvDate] = useState<string>("");
  const [ovType, setOvType] = useState<"present" | "absent">("present");
  const [ovReasonCategory, setOvReasonCategory] = useState("Field Work / Client Visit");
  const [ovReasonNote, setOvReasonNote] = useState("");
  const [ovCheckIn, setOvCheckIn] = useState("09:30");
  const [ovCheckOut, setOvCheckOut] = useState("");
  const [submittingOverride, setSubmittingOverride] = useState(false);

  // HR Attendance Report Viewer State
  const [reportDate, setReportDate] = useState<string>("");
  const [reportFilter, setReportFilter] = useState<"all" | "present" | "absent" | "late" | "hr">("all");
  const [reportRecords, setReportRecords] = useState<DailyReportRecord[]>([]);
  const [loadingReport, setLoadingReport] = useState(false);

  const isAdmin = Boolean(adminToken);

  const showToast = (type: "success" | "error", text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 5000);
  };

  const fetchDashboard = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/dashboard`);
      if (res.ok) {
        const data: DashboardData = await res.json();
        setStats(data);
        if (data.shifts) {
          setEditableShifts(data.shifts);
        }
        if (data.participants && data.participants.length > 0) {
          setOvParticipantId((prev) => (prev === 0 ? data.participants[0].id : prev));
        }
      }
    } catch {
      // Backend starting up
    }
  }, []);

  const fetchDailyReport = useCallback(async () => {
    if (!adminToken || !reportDate) return;
    setLoadingReport(true);
    try {
      const params = new URLSearchParams({
        report_date: reportDate,
        status_filter: reportFilter,
      });
      const res = await fetch(`${API_BASE}/api/reports/daily?${params.toString()}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (res.ok) {
        const data = await res.json();
        setReportRecords(data.records || []);
      }
    } catch {
      showToast("error", "Failed to load attendance report.");
    } finally {
      setLoadingReport(false);
    }
  }, [adminToken, reportDate, reportFilter]);

  useEffect(() => {
    const today = new Date().toISOString().slice(0, 10);
    setOvDate((prev) => prev || today);
    setReportDate((prev) => prev || today);

    const saved = sessionStorage.getItem("bioattend_admin_token");
    if (saved) {
      fetch(`${API_BASE}/api/admin/verify`, {
        headers: { Authorization: `Bearer ${saved}` },
      })
        .then((res) => {
          if (res.ok) setAdminToken(saved);
          else sessionStorage.removeItem("bioattend_admin_token");
        })
        .catch(() => {});
    }
    fetchDashboard();
  }, [fetchDashboard]);

  useEffect(() => {
    if (isAdmin && activeTab === "reports" && reportDate) {
      fetchDailyReport();
    }
  }, [isAdmin, activeTab, reportDate, fetchDailyReport]);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoggingIn(true);
    try {
      const res = await fetch(`${API_BASE}/api/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: loginPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast("error", data.detail || "Invalid password.");
      } else {
        setAdminToken(data.token);
        sessionStorage.setItem("bioattend_admin_token", data.token);
        setLoginPassword("");
        setShowLoginModal(false);
        showToast("success", "HR / Admin Mode unlocked.");
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLockKiosk = () => {
    setAdminToken(null);
    sessionStorage.removeItem("bioattend_admin_token");
    setEnrollCamOn(false);
    setEditingEmpId(null);
    setActiveTab("scanner");
    showToast("success", "Terminal locked in Entrance Kiosk Mode.");
  };

  const handleExportExcel = async (targetDate?: string, filter?: string) => {
    if (!adminToken) return;
    try {
      const params = new URLSearchParams();
      if (targetDate) params.set("filter_date", targetDate);
      if (filter) params.set("status_filter", filter);

      const res = await fetch(`${API_BASE}/api/export/excel?${params.toString()}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (!res.ok) {
        showToast("error", "Session expired. Please log in again.");
        handleLockKiosk();
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const dateLabel = targetDate || new Date().toISOString().slice(0, 10);
      const filterLabel = filter || "all";
      a.download = `attendance_${dateLabel}_${filterLabel}.xlsx`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch {
      showToast("error", "Failed to export Excel file.");
    }
  };

  const handleShiftFieldChange = (
    dept: string,
    field: keyof DepartmentShift,
    value: string | number
  ) => {
    setEditableShifts((prev) =>
      prev.map((s) => (s.department === dept ? { ...s, [field]: value } : s))
    );
  };

  const handleSaveShift = async (shift: DepartmentShift) => {
    if (!adminToken) return;
    try {
      const res = await fetch(`${API_BASE}/api/shifts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(shift),
      });
      const data = await res.json();
      if (res.status === 401) {
        showToast("error", "Admin session expired. Please log in again.");
        handleLockKiosk();
      } else if (!res.ok) {
        showToast("error", data.detail || "Failed to update shift.");
      } else {
        showToast("success", data.message);
        fetchDashboard();
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    }
  };

  const startEditEmployee = (p: ParticipantRecord) => {
    setEditingEmpId(p.id);
    setEditEmpName(p.full_name);
    setEditEmpDept(p.department);
    setEditEmpEmail(p.email || "");
  };

  const handleSaveEmployeeEdit = async (id: number) => {
    if (!adminToken) return;
    try {
      const res = await fetch(`${API_BASE}/api/participants/${id}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          full_name: editEmpName,
          department: editEmpDept,
          email: editEmpEmail,
        }),
      });
      const data = await res.json();
      if (res.status === 401) {
        showToast("error", "Admin session expired. Please log in again.");
        handleLockKiosk();
      } else if (!res.ok) {
        showToast("error", data.detail || "Failed to update employee.");
      } else {
        showToast("success", data.message);
        setEditingEmpId(null);
        fetchDashboard();
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    }
  };

  const openHrOverrideForm = (
    participantId: number,
    mode: "present" | "absent",
    dateStr?: string,
    inTime?: string,
    outTime?: string
  ) => {
    setOvParticipantId(participantId);
    setOvType(mode);
    setOvDate(dateStr || new Date().toISOString().slice(0, 10));
    if (mode === "present") {
      setOvReasonCategory("Field Work / Client Visit");
      setOvCheckIn(inTime || "09:30");
      setOvCheckOut(outTime && outTime !== "--:--:--" ? outTime : "");
      setOvReasonNote("");
    } else {
      setOvReasonCategory("Field Absence / Out of Office");
      setOvReasonNote("");
    }
    setActiveTab("privacy");
  };

  const handleManualOverrideSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || !ovParticipantId) return;
    setSubmittingOverride(true);
    try {
      const res = await fetch(`${API_BASE}/api/attendance/override`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          participant_id: ovParticipantId,
          attendance_date: ovDate,
          override_type: ovType,
          reason_category: ovReasonCategory,
          reason_note: ovReasonNote,
          check_in_time: ovCheckIn,
          check_out_time: ovCheckOut,
        }),
      });
      const data = await res.json();
      if (res.status === 401) {
        showToast("error", "Admin session expired. Please log in again.");
        handleLockKiosk();
      } else if (!res.ok) {
        showToast("error", data.detail || "Failed to save HR attendance record.");
      } else {
        showToast("success", data.message);
        setOvReasonNote("");
        fetchDashboard();
        fetchDailyReport();
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    } finally {
      setSubmittingOverride(false);
    }
  };

  const captureFrameBase64 = (videoEl: HTMLVideoElement | null): string | null => {
    if (!videoEl || videoEl.videoWidth === 0) return null;
    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = 360;
    tempCanvas.height = Math.round((videoEl.videoHeight / videoEl.videoWidth) * 360) || 270;
    const ctx = tempCanvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(videoEl, 0, 0, tempCanvas.width, tempCanvas.height);
    return tempCanvas.toDataURL("image/jpeg", 0.75);
  };

  const drawDetections = (detections: DetectionBox[], frameSize: [number, number]) => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    canvas.width = frameSize[0];
    canvas.height = frameSize[1];
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    detections.forEach((det) => {
      const [x1, y1, x2, y2] = det.bbox;
      const color =
        det.state === "verified"
          ? "#10b981"
          : det.state === "liveness_pending"
          ? "#f59e0b"
          : "#ef4444";

      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);

      ctx.font = "600 14px Inter, sans-serif";
      const textWidth = ctx.measureText(det.label).width;
      ctx.fillStyle = color;
      ctx.fillRect(x1, Math.max(0, y1 - 28), Math.max(x2 - x1, textWidth + 16), 28);

      ctx.fillStyle = "#ffffff";
      ctx.fillText(det.label, x1 + 8, Math.max(19, y1 - 9));
    });
  };

  useEffect(() => {
    let mediaStream: MediaStream | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    if (scannerActive && activeTab === "scanner") {
      navigator.mediaDevices
        .getUserMedia({ video: { width: 640, height: 480 } })
        .then((stream) => {
          mediaStream = stream;
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
          }

          const ws = new WebSocket(WS_URL);
          wsRef.current = ws;
          isWaitingForFrameRef.current = false;

          const sendNextFrame = () => {
            if (ws.readyState !== WebSocket.OPEN || isWaitingForFrameRef.current) return;
            const frameB64 = captureFrameBase64(videoRef.current);
            if (frameB64) {
              isWaitingForFrameRef.current = true;
              ws.send(
                JSON.stringify({
                  frame: frameB64,
                  threshold,
                  require_liveness: requireLiveness,
                })
              );
            }
          };

          ws.onopen = () => {
            sendNextFrame();
            pollTimer = setInterval(sendNextFrame, 60);
          };

          ws.onmessage = (event) => {
            isWaitingForFrameRef.current = false;
            const payload = JSON.parse(event.data);
            if (payload.frame_size && payload.detections) {
              drawDetections(payload.detections, payload.frame_size);
              const hasVerified = payload.detections.some(
                (d: DetectionBox) => d.state === "verified"
              );
              if (hasVerified) {
                fetchDashboard();
              }
            }
            if (payload.newly_marked) {
              showToast(
                "success",
                `${payload.newly_marked.full_name}: ${payload.newly_marked.status}`
              );
              fetchDashboard();
            }
          };

          ws.onerror = () => {
            isWaitingForFrameRef.current = false;
            showToast("error", "WebSocket connection failed. Ensure the backend server is awake.");
            setScannerActive(false);
          };
        })
        .catch(() => {
          showToast("error", "Camera permission denied or webcam unavailable.");
          setScannerActive(false);
        });
    }

    return () => {
      if (pollTimer) clearInterval(pollTimer);
      if (wsRef.current) wsRef.current.close();
      if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
      isWaitingForFrameRef.current = false;
      const canvas = overlayCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
    };
  }, [scannerActive, activeTab, threshold, requireLiveness, fetchDashboard]);

  useEffect(() => {
    let stream: MediaStream | null = null;
    if (isAdmin && enrollCamOn && activeTab === "enroll" && consentGiven) {
      navigator.mediaDevices
        .getUserMedia({ video: { width: 640, height: 480 } })
        .then((s) => {
          stream = s;
          if (enrollVideoRef.current) enrollVideoRef.current.srcObject = s;
        })
        .catch(() => showToast("error", "Unable to access webcam for enrollment."));
    }
    return () => {
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [isAdmin, enrollCamOn, activeTab, consentGiven]);

  const handleAutoCapture3Samples = () => {
    setCapturedFrames([]);
    let count = 0;
    const interval = setInterval(() => {
      const b64 = captureFrameBase64(enrollVideoRef.current);
      if (b64) {
        setCapturedFrames((prev) => [...prev, b64]);
        count++;
      }
      if (count >= 3) clearInterval(interval);
    }, 450);
  };

  const handleEnrollmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setSubmittingEnroll(true);

    try {
      const res = await fetch(`${API_BASE}/api/enroll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          participant_code: pCode,
          full_name: pName,
          department: pDept,
          email: pEmail,
          consent_given: consentGiven,
          frames_base64: capturedFrames,
        }),
      });

      const data = await res.json();
      if (res.status === 401) {
        showToast("error", "Admin session expired. Please log in again.");
        handleLockKiosk();
      } else if (!res.ok) {
        showToast("error", data.detail || "Enrollment failed.");
      } else {
        showToast("success", data.message);
        setPCode("");
        setPName("");
        setPEmail("");
        setCapturedFrames([]);
        setEnrollCamOn(false);
        fetchDashboard();
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    } finally {
      setSubmittingEnroll(false);
    }
  };

  const handleRevokeDelete = async (id: number, name: string) => {
    if (!adminToken) return;
    try {
      const res = await fetch(`${API_BASE}/api/participants/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (res.status === 401) {
        showToast("error", "Admin session expired. Please log in again.");
        handleLockKiosk();
      } else if (res.ok) {
        showToast("success", `Permanently erased biometric template for ${name}.`);
        fetchDashboard();
      } else {
        showToast("error", "Failed to delete participant record.");
      }
    } catch {
      showToast("error", "Cannot reach backend server.");
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-sans">
      {/* Top Navigation Bar */}
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-white">BioAttend AI</h1>
                <span
                  className={`text-[11px] px-2.5 py-0.5 rounded-full font-semibold border ${
                    isAdmin
                      ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                      : "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                  }`}
                >
                  {isAdmin ? "HR / Admin Unlocked" : "Entrance Kiosk Mode"}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Encrypted 512-D Biometrics • HR Field Duty & Attendance Governance
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {isAdmin ? (
              <>
                <nav className="flex flex-wrap items-center gap-1.5 bg-slate-950 p-1.5 rounded-xl border border-slate-800">
                  <button
                    onClick={() => setActiveTab("scanner")}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition ${
                      activeTab === "scanner"
                        ? "bg-emerald-600 text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    <Camera className="w-4 h-4" /> Live Scanner
                  </button>
                  <button
                    onClick={() => {
                      setScannerActive(false);
                      setActiveTab("reports");
                    }}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition ${
                      activeTab === "reports"
                        ? "bg-emerald-600 text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    <FileBarChart2 className="w-4 h-4" /> Reports & Excel
                  </button>
                  <button
                    onClick={() => {
                      setScannerActive(false);
                      setActiveTab("privacy");
                    }}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition ${
                      activeTab === "privacy"
                        ? "bg-emerald-600 text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    <ClipboardCheck className="w-4 h-4" /> HR Override & Staff
                  </button>
                  <button
                    onClick={() => {
                      setScannerActive(false);
                      setActiveTab("shifts");
                    }}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition ${
                      activeTab === "shifts"
                        ? "bg-emerald-600 text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    <Clock className="w-4 h-4" /> Shifts
                  </button>
                  <button
                    onClick={() => {
                      setScannerActive(false);
                      setActiveTab("enroll");
                    }}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition ${
                      activeTab === "enroll"
                        ? "bg-emerald-600 text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    <UserPlus className="w-4 h-4" /> Enroll
                  </button>
                </nav>

                <button
                  onClick={handleLockKiosk}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold transition"
                >
                  <Lock className="w-3.5 h-3.5" /> Lock Kiosk
                </button>
              </>
            ) : (
              <button
                onClick={() => setShowLoginModal(true)}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold transition"
              >
                <KeyRound className="w-3.5 h-3.5 text-emerald-400" /> HR / Admin Login
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Admin Login Modal */}
      {showLoginModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Unlock className="w-5 h-5 text-emerald-400" />
                <h2 className="text-lg font-bold text-white">HR / Admin Authentication</h2>
              </div>
              <button
                onClick={() => setShowLoginModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs text-slate-400">
              Enter the HR/Admin password to mark field duty / absences with documented reasons, view Present/Absent/Late reports, and export Excel files.
            </p>
            <form onSubmit={handleAdminLogin} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1.5">Admin Password</label>
                <input
                  type="password"
                  required
                  autoFocus
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Enter HR/Admin password"
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white focus:outline-none focus:border-emerald-500"
                />
              </div>
              <button
                type="submit"
                disabled={loggingIn}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-sm font-semibold text-white transition"
              >
                {loggingIn ? "Verifying..." : "Unlock Admin Controls"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Notification Toast */}
      {toastMsg && (
        <div
          className={`fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5 rounded-xl shadow-2xl border ${
            toastMsg.type === "success"
              ? "bg-emerald-950/95 border-emerald-500/50 text-emerald-200"
              : "bg-rose-950/95 border-rose-500/50 text-rose-200"
          }`}
        >
          {toastMsg.type === "success" ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-400" />
          ) : (
            <AlertTriangle className="w-5 h-5 text-rose-400" />
          )}
          <span className="text-sm font-medium">{toastMsg.text}</span>
        </div>
      )}

      <main className="max-w-7xl mx-auto px-6 py-8 space-y-8">
        {/* KPI Row */}
        <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
          <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
            <p className="text-xs uppercase tracking-wider text-slate-400">Enrolled Employees</p>
            <p className="text-3xl font-bold mt-2 text-white">{stats?.total_enrolled ?? 0}</p>
          </div>
          <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
            <p className="text-xs uppercase tracking-wider text-slate-400">Present Today</p>
            <div className="flex items-baseline gap-2 mt-2">
              <p className="text-3xl font-bold text-emerald-400">{stats?.present_today ?? 0}</p>
              <span className="text-xs text-slate-400">({stats?.attendance_rate ?? 0}%)</span>
            </div>
          </div>
          <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
            <p className="text-xs uppercase tracking-wider text-slate-400">Absent Today</p>
            <p className="text-3xl font-bold mt-2 text-rose-400">{stats?.absent_today ?? 0}</p>
          </div>
          <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
            <p className="text-xs uppercase tracking-wider text-slate-400">On-Time Check-Ins</p>
            <p className="text-3xl font-bold mt-2 text-sky-400">{stats?.on_time ?? 0}</p>
          </div>
          <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
            <p className="text-xs uppercase tracking-wider text-slate-400">Late Arrivals</p>
            <p className="text-3xl font-bold mt-2 text-amber-400">{stats?.late ?? 0}</p>
          </div>
        </section>

        {/* TAB 1: LIVE SCANNER */}
        {activeTab === "scanner" && (
          <div className="grid lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <ScanFace className="w-5 h-5 text-emerald-400" />
                  <h2 className="font-semibold text-lg">Real-Time Recognition Stream</h2>
                </div>
                <button
                  onClick={() => setScannerActive((prev) => !prev)}
                  className={`px-5 py-2.5 rounded-xl text-sm font-semibold transition ${
                    scannerActive
                      ? "bg-rose-600 hover:bg-rose-500 text-white"
                      : "bg-emerald-600 hover:bg-emerald-500 text-white"
                  }`}
                >
                  {scannerActive ? "Stop Camera" : "Start Live Camera"}
                </button>
              </div>

              <div className="relative aspect-video bg-slate-950 rounded-xl overflow-hidden border border-slate-800 flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover"
                />
                <canvas
                  ref={overlayCanvasRef}
                  className="absolute inset-0 w-full h-full pointer-events-none"
                />
                {!scannerActive && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 text-slate-400">
                    <Camera className="w-12 h-12 mb-3 opacity-40" />
                    <p className="text-sm">
                      Click “Start Live Camera” to begin automated attendance
                    </p>
                  </div>
                )}
              </div>

              {/* Scanner Tuning Controls */}
              {isAdmin ? (
                <div className="grid sm:grid-cols-2 gap-4 pt-2 border-t border-slate-800 text-sm">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Similarity Threshold:{" "}
                      <span className="text-white font-semibold">{threshold.toFixed(2)}</span>
                    </label>
                    <input
                      type="range"
                      min="0.35"
                      max="0.80"
                      step="0.02"
                      value={threshold}
                      onChange={(e) => setThreshold(parseFloat(e.target.value))}
                      className="w-full accent-emerald-500"
                    />
                  </div>
                  <div className="flex items-center justify-between sm:justify-end gap-3 pt-2 sm:pt-0">
                    <span className="text-xs text-slate-300">Blink Liveness Anti-Spoofing</span>
                    <input
                      type="checkbox"
                      checked={requireLiveness}
                      onChange={(e) => setRequireLiveness(e.target.checked)}
                      className="w-4 h-4 accent-emerald-500"
                    />
                  </div>
                </div>
              ) : (
                <div className="pt-2 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                  <span>
                    Kiosk locked • Department shifts active •{" "}
                    <span className="text-emerald-400 font-medium">
                      {requireLiveness ? "Blink Anti-Spoofing Active" : "Instant Scan"}
                    </span>
                  </span>
                  <span>Log in as HR/Admin to manage attendance</span>
                </div>
              )}
            </div>

            {/* Right Column: Present Today + Absent Today */}
            <div className="space-y-6">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-semibold text-lg">Present Today</h2>
                  {isAdmin && (
                    <button
                      onClick={() => handleExportExcel(reportDate || undefined, "all")}
                      className="flex items-center gap-1.5 text-xs bg-slate-800 hover:bg-slate-700 px-3 py-1.5 rounded-lg text-slate-200"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" /> Export Excel
                    </button>
                  )}
                </div>

                <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
                  {stats?.today_logs && stats.today_logs.length > 0 ? (
                    stats.today_logs.map((log, idx) => (
                      <div
                        key={idx}
                        className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="font-medium text-sm text-white">{log.full_name}</p>
                            <p className="text-xs text-slate-400">
                              {log.participant_code} • {log.department}
                            </p>
                            <p className="text-xs text-slate-300 mt-1 font-mono">
                              In: <span className="text-emerald-400">{log.check_in_time}</span> • Out:{" "}
                              <span className="text-sky-400">{log.check_out_time}</span>
                            </p>
                          </div>
                          <div className="text-right space-y-1">
                            <span
                              className={`inline-block text-[11px] px-2 py-0.5 rounded-full font-medium ${
                                log.status.startsWith("On Time")
                                  ? "bg-emerald-500/15 text-emerald-400"
                                  : "bg-amber-500/15 text-amber-400"
                              }`}
                            >
                              {log.status}
                            </span>
                            <p className="text-xs font-semibold text-white">{log.working_hours}</p>
                          </div>
                        </div>

                        {log.marked_by === "HR / Admin" && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200">
                            <span className="font-semibold">Marked by HR/Admin:</span>{" "}
                            {log.hr_reason}
                          </div>
                        )}
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-slate-500 text-center py-6">
                      No check-ins recorded yet today.
                    </p>
                  )}
                </div>
              </div>

              {/* Absent Employees List */}
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <UserX className="w-4 h-4 text-rose-400" />
                    <h3 className="font-semibold text-sm text-white">
                      Absent Today ({stats?.absent_today ?? 0})
                    </h3>
                  </div>
                </div>
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {stats?.absent_employees && stats.absent_employees.length > 0 ? (
                    stats.absent_employees.map((emp) => (
                      <div
                        key={emp.id}
                        className="p-3 rounded-xl bg-slate-950 border border-slate-800/90 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <p className="text-xs font-semibold text-slate-200">{emp.full_name}</p>
                            <p className="text-[11px] text-slate-500">
                              {emp.participant_code} • {emp.department}
                            </p>
                          </div>
                          <span className="text-[11px] text-rose-400 font-medium">
                            {emp.absent_status || "Absent"}
                          </span>
                        </div>
                        {emp.marked_by === "HR / Admin" && emp.hr_reason && (
                          <p className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-lg px-2 py-1">
                            <span className="font-semibold">Marked Absent by HR/Admin:</span>{" "}
                            {emp.hr_reason}
                          </p>
                        )}
                      </div>
                    ))
                  ) : (
                    <p className="text-xs text-emerald-400/80 text-center py-4">
                      All enrolled employees are present today!
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: HR ATTENDANCE REPORTS (PRESENT / ABSENT / LATE / HR OVERRIDES + EXCEL DOWNLOAD) */}
        {isAdmin && activeTab === "reports" && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="font-semibold text-lg">
                  Daily Attendance Report (Present, Absent & Late)
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  Inspect who is Present, Absent, Late, or Marked by HR/Admin on any date, and download the filtered Excel (.xlsx) sheet.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="date"
                  value={reportDate}
                  onChange={(e) => setReportDate(e.target.value)}
                  className="bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                />
                <button
                  onClick={() => handleExportExcel(reportDate, reportFilter)}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition"
                >
                  <FileSpreadsheet className="w-4 h-4" /> Download Excel (.xlsx)
                </button>
              </div>
            </div>

            {/* Filter Pills */}
            <div className="flex flex-wrap items-center gap-2">
              {[
                { key: "all", label: "All Employees" },
                { key: "present", label: "Present Only" },
                { key: "absent", label: "Absent Only" },
                { key: "late", label: "Late Arrivals" },
                { key: "hr", label: "Marked by HR / Admin" },
              ].map((tab) => (
                <button
                  key={tab.key}
                  onClick={() =>
                    setReportFilter(tab.key as "all" | "present" | "absent" | "late" | "hr")
                  }
                  className={`px-3.5 py-1.5 rounded-full text-xs font-semibold border transition ${
                    reportFilter === tab.key
                      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                      : "bg-slate-950 text-slate-400 border-slate-800 hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Report Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 uppercase text-slate-400">
                    <th className="py-3 px-3">Employee</th>
                    <th className="py-3 px-3">Department</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 px-3">Recorded By</th>
                    <th className="py-3 px-3">HR Reason / Shift Note</th>
                    <th className="py-3 px-3">In / Out</th>
                    <th className="py-3 px-3">Hours</th>
                    <th className="py-3 px-3 text-right">HR Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {loadingReport ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-400">
                        Loading attendance report...
                      </td>
                    </tr>
                  ) : reportRecords.length > 0 ? (
                    reportRecords.map((rec) => (
                      <tr key={rec.participant_code} className="hover:bg-slate-950/60">
                        <td className="py-3 px-3 font-semibold text-white">
                          {rec.full_name}{" "}
                          <span className="text-slate-400 font-mono font-normal">
                            ({rec.participant_code})
                          </span>
                        </td>
                        <td className="py-3 px-3 text-slate-300">{rec.department}</td>
                        <td className="py-3 px-3">
                          <span
                            className={`px-2.5 py-0.5 rounded-full font-semibold ${
                              rec.category === "absent"
                                ? "bg-rose-500/15 text-rose-300"
                                : rec.is_late
                                ? "bg-amber-500/15 text-amber-300"
                                : "bg-emerald-500/15 text-emerald-300"
                            }`}
                          >
                            {rec.status}
                          </span>
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`px-2 py-0.5 rounded font-medium ${
                              rec.marked_by === "HR / Admin"
                                ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                                : "text-slate-400"
                            }`}
                          >
                            {rec.marked_by}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-slate-300 max-w-xs">
                          {rec.hr_reason || rec.shift_result}
                        </td>
                        <td className="py-3 px-3 font-mono text-slate-300">
                          {rec.check_in_time} / {rec.check_out_time}
                        </td>
                        <td className="py-3 px-3 font-semibold text-white">{rec.working_hours}</td>
                        <td className="py-3 px-3 text-right space-x-2">
                          <button
                            onClick={() =>
                              openHrOverrideForm(
                                rec.participant_id,
                                "present",
                                rec.attendance_date,
                                rec.check_in_time !== "--:--:--"
                                  ? rec.check_in_time.slice(0, 5)
                                  : "09:30",
                                rec.check_out_time !== "--:--:--"
                                  ? rec.check_out_time.slice(0, 5)
                                  : ""
                              )
                            }
                            className="text-emerald-400 hover:underline font-medium"
                          >
                            Mark Present
                          </button>
                          <button
                            onClick={() =>
                              openHrOverrideForm(rec.participant_id, "absent", rec.attendance_date)
                            }
                            className="text-rose-400 hover:underline font-medium"
                          >
                            Mark Absent
                          </button>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-500">
                        No records match this filter for {reportDate}.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 3: HR OVERRIDE (MARK PRESENT/ABSENT WITH REASON) + STAFF DIRECTORY + AUDIT LOG */}
        {isAdmin && activeTab === "privacy" && (
          <div className="space-y-6">
            {/* Top Panel: HR Authority Mark Present / Mark Absent with Mandatory Reason */}
            <form
              onSubmit={handleManualOverrideSubmit}
              className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ClipboardCheck className="w-5 h-5 text-emerald-400" />
                  <h2 className="font-semibold text-lg">
                    HR / Admin Authority: Mark Present or Absent with Reason
                  </h2>
                </div>
                <span className="text-xs px-3 py-1 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 font-semibold">
                  Stamps “Marked by HR/Admin” on Record & Excel
                </span>
              </div>

              <p className="text-xs text-slate-400">
                Use this when an employee is working on-field, visiting a client site, on authorized leave, or missed a scanner punch. Your typed reason is saved permanently on the attendance status and audit log to protect both HR and the employee.
              </p>

              {/* Toggle Present vs Absent */}
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setOvType("present");
                    setOvReasonCategory("Field Work / Client Visit");
                  }}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border transition ${
                    ovType === "present"
                      ? "bg-emerald-600 text-white border-emerald-500"
                      : "bg-slate-950 text-slate-400 border-slate-800"
                  }`}
                >
                  Mark Present (Field Duty / Missed Scan)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOvType("absent");
                    setOvReasonCategory("Field Absence / Out of Office");
                  }}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border transition ${
                    ovType === "absent"
                      ? "bg-rose-600 text-white border-rose-500"
                      : "bg-slate-950 text-slate-400 border-slate-800"
                  }`}
                >
                  Mark Absent (Leave / Field Absence)
                </button>
              </div>

              <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Select Employee*</label>
                  <select
                    required
                    value={ovParticipantId}
                    onChange={(e) => setOvParticipantId(Number(e.target.value))}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                  >
                    {stats?.participants?.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.full_name} ({p.participant_code})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">Date*</label>
                  <input
                    type="date"
                    required
                    value={ovDate}
                    onChange={(e) => setOvDate(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">Reason Category*</label>
                  <select
                    value={ovReasonCategory}
                    onChange={(e) => setOvReasonCategory(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                  >
                    {ovType === "present" ? (
                      <>
                        <option value="Field Work / Client Visit">Field Work / Client Visit</option>
                        <option value="Remote / Off-Site Duty">Remote / Off-Site Duty</option>
                        <option value="Missed Biometric Scan">Missed Biometric Scan</option>
                        <option value="Official Training / Event">Official Training / Event</option>
                      </>
                    ) : (
                      <>
                        <option value="Field Absence / Out of Office">
                          Field Absence / Out of Office
                        </option>
                        <option value="Approved Casual / Sick Leave">
                          Approved Casual / Sick Leave
                        </option>
                        <option value="Uninformed Absence">Uninformed Absence</option>
                        <option value="Half-Day Leave">Half-Day Leave</option>
                      </>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Detailed Reason / Location Note*
                  </label>
                  <input
                    type="text"
                    required
                    value={ovReasonNote}
                    onChange={(e) => setOvReasonNote(e.target.value)}
                    placeholder={
                      ovType === "present"
                        ? "e.g., On field at client office instead of HQ"
                        : "e.g., Informed HR about medical leave"
                    }
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>

              {ovType === "present" && (
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-1">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Check-In Time*</label>
                    <input
                      type="time"
                      required
                      value={ovCheckIn}
                      onChange={(e) => setOvCheckIn(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Check-Out Time (Optional)
                    </label>
                    <input
                      type="time"
                      value={ovCheckOut}
                      onChange={(e) => setOvCheckOut(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white"
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={submittingOverride || !ovParticipantId}
                  className={`px-5 py-2.5 rounded-xl text-xs font-semibold text-white transition ${
                    ovType === "present"
                      ? "bg-emerald-600 hover:bg-emerald-500"
                      : "bg-rose-600 hover:bg-rose-500"
                  } disabled:opacity-40`}
                >
                  {submittingOverride
                    ? "Saving..."
                    : ovType === "present"
                    ? "Confirm Present (Marked by HR/Admin)"
                    : "Confirm Absent (Marked by HR/Admin)"}
                </button>
              </div>
            </form>

            {/* Bottom Grid: Employee Directory (Edit & Delete) + Security Audit Log */}
            <div className="grid lg:grid-cols-2 gap-6">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
                <h2 className="font-semibold text-lg">
                  Employee Directory (Edit & Right-to-Erasure)
                </h2>
                <div className="space-y-3 max-h-112.5 overflow-y-auto">
                  {stats?.participants && stats.participants.length > 0 ? (
                    stats.participants.map((p) => (
                      <div
                        key={p.id}
                        className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3"
                      >
                        {editingEmpId === p.id ? (
                          <div className="space-y-2.5">
                            <div className="grid sm:grid-cols-2 gap-2">
                              <input
                                value={editEmpName}
                                onChange={(e) => setEditEmpName(e.target.value)}
                                placeholder="Full Name"
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                              />
                              <select
                                value={editEmpDept}
                                onChange={(e) => setEditEmpDept(e.target.value)}
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                              >
                                {editableShifts.map((s) => (
                                  <option key={s.department} value={s.department}>
                                    {s.department}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="flex items-center gap-2">
                              <input
                                type="email"
                                value={editEmpEmail}
                                onChange={(e) => setEditEmpEmail(e.target.value)}
                                placeholder="Work Email"
                                className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                              />
                              <button
                                onClick={() => handleSaveEmployeeEdit(p.id)}
                                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                              >
                                Save
                              </button>
                              <button
                                onClick={() => setEditingEmpId(null)}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <p className="font-semibold text-sm text-white">
                                {p.full_name}{" "}
                                <span className="text-xs font-mono text-emerald-400">
                                  ({p.participant_code})
                                </span>
                              </p>
                              <p className="text-xs text-slate-400">
                                {p.department} {p.email ? `• ${p.email}` : ""} • Consented:{" "}
                                {p.consent_timestamp}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => startEditEmployee(p)}
                                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 border border-sky-500/30 text-xs font-medium"
                              >
                                <Edit3 className="w-3.5 h-3.5" /> Edit
                              </button>
                              <button
                                onClick={() => handleRevokeDelete(p.id, p.full_name)}
                                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-xs font-medium"
                              >
                                <Trash2 className="w-3.5 h-3.5" /> Purge
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-slate-500">No enrolled employees.</p>
                  )}
                </div>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <Activity className="w-5 h-5 text-sky-400" />
                  <h2 className="font-semibold text-lg">Security & Consent Audit Log</h2>
                </div>
                <div className="space-y-2.5 max-h-112.5 overflow-y-auto font-mono text-xs">
                  {stats?.audit_logs && stats.audit_logs.length > 0 ? (
                    stats.audit_logs.map((a, idx) => (
                      <div
                        key={idx}
                        className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1"
                      >
                        <div className="flex justify-between text-slate-400">
                          <span className="text-emerald-400 font-semibold">{a.event_type}</span>
                          <span>{a.timestamp}</span>
                        </div>
                        <p className="text-slate-200">{a.details}</p>
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-slate-500 font-sans">No audit events recorded yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: DEPARTMENT SHIFT SCHEDULES & OVERTIME RULES */}
        {isAdmin && activeTab === "shifts" && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-6">
            <div>
              <h2 className="font-semibold text-lg">Department Shift Rosters & Overtime Rules</h2>
              <p className="text-xs text-slate-400 mt-1">
                Configure per-department shift timings, late-arrival grace periods, and automatic Half-Day / Overtime thresholds for payroll export.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                    <th className="py-3 px-4">Department</th>
                    <th className="py-3 px-4">Shift Start</th>
                    <th className="py-3 px-4">Shift End</th>
                    <th className="py-3 px-4">Grace (Mins)</th>
                    <th className="py-3 px-4">Half-Day (Under Hrs)</th>
                    <th className="py-3 px-4">Overtime (Over Hrs)</th>
                    <th className="py-3 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {editableShifts.map((shift) => (
                    <tr key={shift.department} className="hover:bg-slate-950/50">
                      <td className="py-3.5 px-4 font-semibold text-white">{shift.department}</td>
                      <td className="py-3.5 px-4">
                        <input
                          type="time"
                          value={shift.shift_start}
                          onChange={(e) =>
                            handleShiftFieldChange(shift.department, "shift_start", e.target.value)
                          }
                          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs"
                        />
                      </td>
                      <td className="py-3.5 px-4">
                        <input
                          type="time"
                          value={shift.shift_end}
                          onChange={(e) =>
                            handleShiftFieldChange(shift.department, "shift_end", e.target.value)
                          }
                          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs"
                        />
                      </td>
                      <td className="py-3.5 px-4">
                        <input
                          type="number"
                          min="0"
                          max="120"
                          value={shift.grace_minutes}
                          onChange={(e) =>
                            handleShiftFieldChange(
                              shift.department,
                              "grace_minutes",
                              parseInt(e.target.value || "0", 10)
                            )
                          }
                          className="w-20 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs"
                        />
                      </td>
                      <td className="py-3.5 px-4">
                        <input
                          type="number"
                          step="0.5"
                          min="1"
                          max="8"
                          value={shift.half_day_hours}
                          onChange={(e) =>
                            handleShiftFieldChange(
                              shift.department,
                              "half_day_hours",
                              parseFloat(e.target.value || "4")
                            )
                          }
                          className="w-20 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs"
                        />
                      </td>
                      <td className="py-3.5 px-4">
                        <input
                          type="number"
                          step="0.5"
                          min="4"
                          max="16"
                          value={shift.overtime_hours}
                          onChange={(e) =>
                            handleShiftFieldChange(
                              shift.department,
                              "overtime_hours",
                              parseFloat(e.target.value || "8.5")
                            )
                          }
                          className="w-20 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs"
                        />
                      </td>
                      <td className="py-3.5 px-4 text-right">
                        <button
                          onClick={() => handleSaveShift(shift)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition"
                        >
                          <Save className="w-3.5 h-3.5" /> Save
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 5: HR ADMIN ENROLLMENT */}
        {isAdmin && activeTab === "enroll" && (
          <div className="grid lg:grid-cols-2 gap-6">
            <form
              onSubmit={handleEnrollmentSubmit}
              className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5"
            >
              <h2 className="font-semibold text-lg">Employee Registration & Consent</h2>

              <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2 text-xs text-slate-300">
                <p className="font-semibold text-emerald-400">Biometric Privacy & Data Notice</p>
                <p>
                  • Facial geometry is converted into an encrypted 512-D vector (AES-128 Fernet).
                </p>
                <p>• Zero raw camera photos are written to disk; buffers are purged immediately.</p>
                <label className="flex items-start gap-2.5 pt-2 cursor-pointer text-slate-100 font-medium">
                  <input
                    type="checkbox"
                    checked={consentGiven}
                    onChange={(e) => setConsentGiven(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-emerald-500"
                  />
                  <span>
                    Employee explicitly consents to the extraction and encrypted storage of their facial
                    biometric template.
                  </span>
                </label>
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Employee ID*</label>
                  <input
                    required
                    value={pCode}
                    onChange={(e) => setPCode(e.target.value)}
                    placeholder="e.g., EMP-102"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Department</label>
                  <select
                    value={pDept}
                    onChange={(e) => setPDept(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm"
                  >
                    {editableShifts.map((s) => (
                      <option key={s.department} value={s.department}>
                        {s.department} ({s.shift_start}–{s.shift_end})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Full Name*</label>
                  <input
                    required
                    value={pName}
                    onChange={(e) => setPName(e.target.value)}
                    placeholder="e.g., Rahul Sharma"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Work Email (Optional)</label>
                  <input
                    type="email"
                    value={pEmail}
                    onChange={(e) => setPEmail(e.target.value)}
                    placeholder="name@company.com"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={
                  !consentGiven || !pCode || !pName || capturedFrames.length < 3 || submittingEnroll
                }
                className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 font-semibold text-sm transition"
              >
                {submittingEnroll
                  ? "Encrypting & Enrolling..."
                  : `Complete Encrypted Enrollment (${capturedFrames.length}/3 Samples)`}
              </button>
            </form>

            {/* Camera Burst Capture */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold text-lg">Multi-Angle Biometric Capture</h2>
                <button
                  type="button"
                  disabled={!consentGiven}
                  onClick={() => setEnrollCamOn((prev) => !prev)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs font-semibold"
                >
                  {enrollCamOn ? "Close Camera" : "Open Enrollment Camera"}
                </button>
              </div>

              <div className="aspect-video bg-slate-950 rounded-xl overflow-hidden border border-slate-800 flex items-center justify-center">
                {enrollCamOn && consentGiven ? (
                  <video
                    ref={enrollVideoRef}
                    autoPlay
                    playsInline
                    muted
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <p className="text-sm text-slate-500 px-6 text-center">
                    {consentGiven
                      ? "Click 'Open Enrollment Camera' to capture 3 facial angles."
                      : "Check the informed consent box on the left to unlock camera capture."}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-4">
                <button
                  type="button"
                  disabled={!enrollCamOn || !consentGiven}
                  onClick={handleAutoCapture3Samples}
                  className="flex-1 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-sm font-semibold"
                >
                  Auto-Capture 3 Face Samples
                </button>
                <span className="text-xs text-slate-400 font-mono">
                  {capturedFrames.length} / 3 Ready
                </span>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}