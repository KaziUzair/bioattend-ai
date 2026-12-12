import numpy as np
from insightface.app import FaceAnalysis


class FaceEngine:
    def __init__(self, model_name: str = "buffalo_sc", threshold: float = 0.50):
        self.threshold = threshold
        self.app = FaceAnalysis(
            name=model_name,
            allowed_modules=["detection", "recognition"],
            providers=["CPUExecutionProvider"],
        )
        # Smaller det_size (256x256) doubles CPU FPS and keeps memory well under 512 MB
        self.app.prepare(ctx_id=-1, det_size=(256, 256))

    @staticmethod
    def _compute_ear(lmk106: np.ndarray) -> float:
        """
        Compute average Eye Aspect Ratio (EAR) from InsightFace 106-point 2D landmarks.
        """
        l_horiz = np.linalg.norm(lmk106[35] - lmk106[39]) + 1e-6
        l_vert1 = np.linalg.norm(lmk106[37] - lmk106[41])
        l_vert2 = np.linalg.norm(lmk106[38] - lmk106[40])
        left_ear = (l_vert1 + l_vert2) / (2.0 * l_horiz)

        r_horiz = np.linalg.norm(lmk106[89] - lmk106[93]) + 1e-6
        r_vert1 = np.linalg.norm(lmk106[90] - lmk106[95])
        r_vert2 = np.linalg.norm(lmk106[91] - lmk106[94])
        right_ear = (r_vert1 + r_vert2) / (2.0 * r_horiz)

        return float((left_ear + right_ear) / 2.0)

    def extract_single_face(self, frame: np.ndarray) -> tuple[bool, str, np.ndarray | None, np.ndarray | None]:
        faces = self.app.get(frame)
        if len(faces) == 0:
            return False, "No face detected in frame.", None, None
        if len(faces) > 1:
            return False, "Multiple faces detected. Only one person allowed during enrollment.", None, None

        face = faces[0]
        return True, "Face captured", face.bbox, face.normed_embedding

    @staticmethod
    def average_embeddings(embeddings: list[np.ndarray]) -> np.ndarray:
        avg = np.mean(np.stack(embeddings, axis=0), axis=0)
        norm = np.linalg.norm(avg) + 1e-8
        return (avg / norm).astype(np.float32)

    def detect_and_embed(self, frame: np.ndarray) -> list[dict]:
        faces = self.app.get(frame)
        results = []
        for face in faces:
            ear = None
            lmk106 = getattr(face, "landmark_2d_106", None)
            if lmk106 is not None and len(lmk106) >= 96:
                ear = self._compute_ear(lmk106)

            results.append(
                {
                    "bbox": face.bbox,
                    "embedding": face.normed_embedding,
                    "ear": ear,
                }
            )
        return results

    def match_face(self, query_emb: np.ndarray, known_faces: list[dict]) -> tuple[dict | None, float]:
        if not known_faces:
            return None, 0.0

        best_match = None
        best_score = -1.0

        for person in known_faces:
            score = float(np.dot(query_emb, person["embedding"]))
            if score > best_score:
                best_score = score
                best_match = person

        if best_score >= self.threshold:
            return best_match, best_score
        return None, max(0.0, best_score)