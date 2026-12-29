"""
Where firmware files are kept.

Deployed environments keep them in the Google Cloud Storage bucket named by
GCS_BUCKET_NAME. For local work FIRMWARE_LOCAL_DIR can name a folder instead,
so firmware can be uploaded and downloaded without cloud credentials. The
folder is ignored when ENVIRONMENT is production.

The folder store copies the small part of the bucket API that crud_firmware
uses, with the same meaning: download_as_bytes(start, end) takes the first
and the last byte to include.
"""
import logging
from pathlib import Path
from typing import Optional, Union

from fastapi import HTTPException
from google.cloud import storage

from app.core.config import settings
from app.utils.gcp_utils import load_gcp_credentials

logger = logging.getLogger(__name__)


class LocalFirmwareBlob:
    def __init__(self, root: Path, name: str):
        path = (root / name).resolve()
        # Blob names are built from the firmware version, which comes from the uploader
        if root != path and root not in path.parents:
            raise HTTPException(status_code=400, detail="Invalid firmware file name.")
        self.name = name
        self._path = path

    @property
    def size(self) -> int:
        return self._path.stat().st_size

    def reload(self) -> None:
        if not self._path.is_file():
            raise HTTPException(status_code=404, detail="Firmware file is missing from storage.")

    def upload_from_string(self, data: Union[bytes, str]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_bytes(data.encode() if isinstance(data, str) else data)

    def upload_from_file(self, file_obj) -> None:
        self.upload_from_string(file_obj.read())

    def download_as_bytes(self, start: Optional[int] = None, end: Optional[int] = None) -> bytes:
        with self._path.open("rb") as f:
            if start is None and end is None:
                return f.read()
            first = start or 0
            f.seek(first)
            if end is None:
                return f.read()
            return f.read(end - first + 1)


class LocalFirmwareBucket:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.name = str(self.root)

    def exists(self) -> bool:
        self.root.mkdir(parents=True, exist_ok=True)
        return True

    def blob(self, name: str) -> LocalFirmwareBlob:
        return LocalFirmwareBlob(self.root, name)


def local_firmware_dir() -> Optional[Path]:
    folder = (settings.FIRMWARE_LOCAL_DIR or "").strip()
    if not folder:
        return None
    if settings.ENVIRONMENT == "production":
        logger.warning("FIRMWARE_LOCAL_DIR is ignored in production; using the storage bucket.")
        return None
    return Path(folder).expanduser()


def firmware_bucket(bucket_name: Optional[str] = None, credentials=None):
    """The firmware store: the local folder when one is set, otherwise the GCS bucket."""
    folder = local_firmware_dir()
    if folder is not None:
        return LocalFirmwareBucket(folder)
    if credentials is None:
        credentials = load_gcp_credentials()
        if credentials is None:
            raise HTTPException(
                status_code=500,
                detail="Google Cloud Storage credentials not available. Please check your GCP configuration.",
            )
    return storage.Client(credentials=credentials).bucket(bucket_name or settings.GCS_BUCKET_NAME)
