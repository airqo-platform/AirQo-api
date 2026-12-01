"""Authorization header helpers shared by routers."""
import base64
import json
import logging
from typing import Any, Dict

from fastapi import HTTPException

logger = logging.getLogger(__name__)


def extract_token(authorization: str) -> str:
    """Return the token from a ``JWT <token>`` header, or raise 401."""
    if not authorization or not authorization.startswith("JWT "):
        raise HTTPException(status_code=401, detail="Invalid authorization header format. Expected 'JWT <token>'")
    parts = authorization.split(" ")
    if len(parts) < 2 or not parts[1]:
        raise HTTPException(status_code=401, detail="Invalid authorization header format. Missing token.")
    return parts[1]


def decode_unverified_claims(token: str) -> Dict[str, Any]:
    """Read a JWT's payload WITHOUT checking its signature.

    Only use the result to address the platform, which verifies the same
    token; never to grant access on its own.
    """
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return {}
        payload_b64 = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64).decode("utf-8"))
        return payload if isinstance(payload, dict) else {}
    except Exception:  # malformed tokens are simply unreadable
        logger.debug("Could not decode token payload")
        return {}
