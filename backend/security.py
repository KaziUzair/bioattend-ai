import os
import numpy as np
from cryptography.fernet import Fernet
from dotenv import load_dotenv

load_dotenv()

BIOMETRIC_KEY = os.getenv("BIOMETRIC_KEY")
if not BIOMETRIC_KEY:
    raise ValueError("BIOMETRIC_KEY is missing in .env! Generate one using Fernet.generate_key().")

cipher = Fernet(BIOMETRIC_KEY.encode() if isinstance(BIOMETRIC_KEY, str) else BIOMETRIC_KEY)


def encrypt_embedding(embedding: np.ndarray) -> bytes:
    """Serializes a 512-D float32 numpy embedding into encrypted bytes."""
    normalized = embedding / np.linalg.norm(embedding)
    raw_bytes = normalized.astype(np.float32).tobytes()
    return cipher.encrypt(raw_bytes)


def decrypt_embedding(encrypted_bytes: bytes) -> np.ndarray:
    """Decrypts stored bytes back into a float32 numpy vector."""
    raw_bytes = cipher.decrypt(encrypted_bytes)
    return np.frombuffer(raw_bytes, dtype=np.float32)