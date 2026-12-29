"""Firmware management routes"""
from fastapi import APIRouter, Depends, UploadFile, File, Form, HTTPException, Response, Request, Query
from sqlalchemy.orm import Session
from typing import Literal, Optional, List
import uuid as uuid_pkg
import re
import logging

from app.db.session import get_db
from app.schemas.firmware import FirmwareDevicesResponse, FirmwareRead, FirmwareUpdate
from app.models.firmware import FirmwareType
from app.crud.crud_firmware import crud_firmware
from app.core.config import settings
from app.services import device_service
from app.services.org_access import OrgContext, org_member, owned_device_select

logger = logging.getLogger(__name__)

router = APIRouter()

def validate_org_token(org_token: str) -> bool:
    """
    Validate organization token against the configured ORG_TOKEN.
    """
    if not settings.ORG_TOKEN:
        raise HTTPException(
            status_code=500,
            detail="ORG_TOKEN not configured on server."
        )
    
    if org_token != settings.ORG_TOKEN:
        raise HTTPException(
            status_code=403,
            detail="Invalid organization token."
        )
    
    return True

def parse_range_header(range_header: Optional[str], file_size: int) -> Optional[tuple[int, int]]:
    """
    Parse HTTP Range header and return start and end byte positions.
    """
    if not range_header:
        return None
    
    # Range header format: "bytes=start-end" or "bytes=start-" or "bytes=-suffix"
    range_match = re.match(r'bytes=(\d*)-(\d*)', range_header)
    if not range_match:
        return None
    
    start_str, end_str = range_match.groups()
    
    try:
        if start_str and end_str:
            start = int(start_str)
            end = int(end_str)
        elif start_str and not end_str:
            start = int(start_str)
            end = file_size - 1
        elif not start_str and end_str:
            suffix_length = int(end_str)
            start = max(0, file_size - suffix_length)
            end = file_size - 1
        else:
            return None
        
        if start < 0 or end >= file_size or start > end:
            raise HTTPException(
                status_code=416,
                detail=f"Range not satisfiable. File size: {file_size}"
            )
        
        return start, end
    except (ValueError, TypeError):
        return None

@router.post("/upload", response_model=FirmwareRead)
async def upload_firmware(
    firmware_version: str = Form(..., description="Firmware version (e.g., 1.0.0)"),
    firmware_type: FirmwareType = Form(FirmwareType.beta, description="Firmware type"),
    description: Optional[str] = Form(None, description="Firmware description"),
    vendor_id: Optional[uuid_pkg.UUID] = Form(None, description="Vendor UUID"),
    change1: Optional[str] = Form(None, description="Change log entry 1"),
    change2: Optional[str] = Form(None, description="Change log entry 2"),
    change3: Optional[str] = Form(None, description="Change log entry 3"),
    change4: Optional[str] = Form(None, description="Change log entry 4"),
    change5: Optional[str] = Form(None, description="Change log entry 5"),
    change6: Optional[str] = Form(None, description="Change log entry 6"),
    change7: Optional[str] = Form(None, description="Change log entry 7"),
    change8: Optional[str] = Form(None, description="Change log entry 8"),
    change9: Optional[str] = Form(None, description="Change log entry 9"),
    change10: Optional[str] = Form(None, description="Change log entry 10"),
    firmware_file: UploadFile = File(..., description="Firmware file (.bin or .hex)"),
    firmware_bootloader: Optional[UploadFile] = File(None, description="Optional bootloader file (.hex)"),
    db: Session = Depends(get_db)
):
    """
    Upload firmware files to cloud storage and create database record.
    """
    firmware_data = {
        "firmware_version": firmware_version,
        "firmware_type": firmware_type,
        "description": description,
        "vendor_id": vendor_id,
        "change1": change1,
        "change2": change2,
        "change3": change3,
        "change4": change4,
        "change5": change5,
        "change6": change6,
        "change7": change7,
        "change8": change8,
        "change9": change9,
        "change10": change10,
    }
    
    try:
        firmware = crud_firmware.upload_firmware(
            db=db,
            firmware_data=firmware_data,
            firmware_file=firmware_file,
            firmware_bootloader=firmware_bootloader,
            bucket_name=settings.GCS_BUCKET_NAME
        )
        logger.info(f"Successfully uploaded firmware version {firmware_version}")
        return firmware
    except HTTPException:
        # A duplicate version or a bad file name is the uploader's to fix, not a server error
        raise
    except Exception as e:
        logger.exception(f"Failed to upload firmware {firmware_version}")
        raise HTTPException(status_code=500, detail=f"Failed to upload firmware: {str(e)}")

@router.get("/", response_model=List[FirmwareRead])
def list_firmwares(
    skip: int = Query(0, ge=0, description="Number of items to skip"),
    limit: int = Query(100, ge=1, le=1000, description="Number of items to return"),
    firmware_type: Optional[FirmwareType] = Query(None, description="Filter by firmware type"),
    vendor_id: Optional[uuid_pkg.UUID] = Query(None, description="Filter by vendor UUID"),
    db: Session = Depends(get_db)
):
    """
    List all firmware versions.
    """
    if firmware_type:
        firmwares = crud_firmware.get_by_type(
            db=db,
            firmware_type=firmware_type,
            vendor_id=vendor_id,
            skip=skip,
            limit=limit
        )
    else:
        firmwares = crud_firmware.get_all(db=db, skip=skip, limit=limit, vendor_id=vendor_id)
    
    return firmwares

@router.get("/latest", response_model=FirmwareRead)
def get_latest_firmware(
    firmware_type: Optional[FirmwareType] = Query(None, description="Filter by firmware type"),
    vendor_id: Optional[uuid_pkg.UUID] = Query(None, description="Filter by vendor UUID"),
    db: Session = Depends(get_db)
):
    """
    Get the latest firmware version.
    """
    firmware = crud_firmware.get_latest(db=db, firmware_type=firmware_type, vendor_id=vendor_id)
    if not firmware:
        raise HTTPException(status_code=404, detail="No firmware found.")
    
    return firmware

# Declared before /{firmware_id}: FastAPI matches routes in order, and devices
# download over the air from /firmware/download?org_token=...&firmware_version=...
# which the /{firmware_id} route would otherwise answer with a 400.
@router.get("/download")
def download_firmware_file(
    request: Request,
    org_token: str = Query(..., description="Organization token"),
    file_type: str = Query(..., description="File type: 'bin', 'hex', or 'bootloader'"),
    firmware_id: Optional[str] = Query(None, description="Firmware UUID"),
    firmware_version: Optional[str] = Query(None, description="Firmware version string"),
    db: Session = Depends(get_db)
):
    """
    Download firmware file with flexible lookup.
    """
    validate_org_token(org_token)
    
    if not firmware_id and not firmware_version:
        raise HTTPException(
            status_code=400,
            detail="Either firmware_id or firmware_version must be provided."
        )
    
    if firmware_id and firmware_version:
        raise HTTPException(
            status_code=400,
            detail="Provide either firmware_id or firmware_version, not both."
        )
    
    range_header = request.headers.get("range")
    
    if firmware_id:
        try:
            firmware_uuid = uuid_pkg.UUID(firmware_id)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid firmware_id format. Must be UUID.")
        
        firmware = crud_firmware.get(db=db, id=firmware_uuid)
        if not firmware:
            raise HTTPException(status_code=404, detail="Firmware not found.")
        
        file_data, file_size, blob_path, _, _ = crud_firmware.download_firmware_file(
            db=db,
            firmware_id=firmware_uuid,
            file_type=file_type,
            bucket_name=settings.GCS_BUCKET_NAME
        )
        
        range_result = parse_range_header(range_header, file_size)
        if range_result:
            range_start, range_end = range_result
            file_data, file_size, blob_path, range_start, range_end = crud_firmware.download_firmware_file(
                db=db,
                firmware_id=firmware_uuid,
                file_type=file_type,
                bucket_name=settings.GCS_BUCKET_NAME,
                range_start=range_start,
                range_end=range_end
            )
        else:
            range_start, range_end = None, None
    else:
        firmware = crud_firmware.get_by_version(db=db, firmware_version=firmware_version)
        if not firmware:
            raise HTTPException(
                status_code=404,
                detail=f"Firmware version {firmware_version} not found."
            )
        
        file_data, file_size, blob_path, _, _ = crud_firmware.download_firmware_file_by_version(
            db=db,
            firmware_version=firmware_version,
            file_type=file_type,
            bucket_name=settings.GCS_BUCKET_NAME
        )
        
        range_result = parse_range_header(range_header, file_size)
        if range_result:
            range_start, range_end = range_result
            file_data, file_size, blob_path, range_start, range_end = crud_firmware.download_firmware_file_by_version(
                db=db,
                firmware_version=firmware_version,
                file_type=file_type,
                bucket_name=settings.GCS_BUCKET_NAME,
                range_start=range_start,
                range_end=range_end
            )
        else:
            range_start, range_end = None, None
    
    filename = f"{firmware.firmware_version}.{file_type if file_type != 'bootloader' else 'hex'}"
    
    if range_start is not None and range_end is not None:
        status_code = 206
        headers = {
            "Content-Disposition": f"attachment; filename={filename}",
            "Accept-Ranges": "bytes",
            "Content-Range": f"bytes {range_start}-{range_end}/{file_size}",
            "Content-Length": str(len(file_data)),
            "Cache-Control": "no-cache"
        }
    else:
        status_code = 200
        headers = {
            "Content-Disposition": f"attachment; filename={filename}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(file_size),
            "Cache-Control": "no-cache"
        }
    
    return Response(
        content=file_data,
        status_code=status_code,
        media_type="application/octet-stream",
        headers=headers
    )


@router.get("/{firmware_id}", response_model=FirmwareRead)
def get_firmware(
    firmware_id: str,
    db: Session = Depends(get_db)
):
    """
    Get specific firmware by ID.
    """
    try:
        firmware_uuid = uuid_pkg.UUID(firmware_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid firmware_id format. Must be UUID.")
    
    firmware = crud_firmware.get(db=db, id=firmware_uuid)
    if not firmware:
        raise HTTPException(status_code=404, detail="Firmware not found.")
    
    return firmware

@router.get("/{firmware_id}/download/{file_type}")
def download_firmware_file_by_id(
    request: Request,
    firmware_id: str,
    file_type: str,
    db: Session = Depends(get_db)
):
    """
    Download firmware file by firmware ID.
    
    Args:
        firmware_id: UUID of the firmware
        file_type: Type of file to download ('bin', 'hex', or 'bootloader')
    
    Supports HTTP Range requests for partial downloads.
    """
    
    try:
        firmware_uuid = uuid_pkg.UUID(firmware_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid firmware_id format. Must be UUID.")
    
    # Get firmware first to check file size
    firmware = crud_firmware.get(db=db, id=firmware_uuid)
    if not firmware:
        raise HTTPException(status_code=404, detail="Firmware not found.")
    
    # Parse Range header if present
    range_header = request.headers.get("range")
    
    # First call to get file size
    file_data, file_size, blob_path, _, _ = crud_firmware.download_firmware_file(
        db=db,
        firmware_id=firmware_uuid,
        file_type=file_type,
        bucket_name=settings.GCS_BUCKET_NAME
    )
    
    # Parse range after we know file size
    range_result = parse_range_header(range_header, file_size)
    
    if range_result:
        range_start, range_end = range_result
        # Download with range
        file_data, file_size, blob_path, range_start, range_end = crud_firmware.download_firmware_file(
            db=db,
            firmware_id=firmware_uuid,
            file_type=file_type,
            bucket_name=settings.GCS_BUCKET_NAME,
            range_start=range_start,
            range_end=range_end
        )
        
        # Prepare response for partial content
        status_code = 206
        headers = {
            "Content-Disposition": f"attachment; filename={firmware.firmware_version}.{file_type if file_type != 'bootloader' else 'hex'}",
            "Accept-Ranges": "bytes",
            "Content-Range": f"bytes {range_start}-{range_end}/{file_size}",
            "Content-Length": str(len(file_data)),
            "Cache-Control": "no-cache"
        }
    else:
        # Full file download
        status_code = 200
        headers = {
            "Content-Disposition": f"attachment; filename={firmware.firmware_version}.{file_type if file_type != 'bootloader' else 'hex'}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(file_size),
            "Cache-Control": "no-cache"
        }
    
    return Response(
        content=file_data,
        status_code=status_code,
        media_type="application/octet-stream",
        headers=headers
    )

@router.get("/{firmware_id}/devices", response_model=FirmwareDevicesResponse)
def list_firmware_devices(
    firmware_id: str,
    state: Literal["all", "installed", "pending", "available"] = Query(
        "all",
        description=(
            "installed: runs this version; pending: waiting to install it; all: either; "
            "available: the organisation's other devices, to give this version to"
        ),
    ),
    search: Optional[str] = Query(None, description="Matches device id, name, site, category or status"),
    network: Optional[str] = Query(
        None, description="Comma-separated sensor manufacturer(s) / network(s), e.g. airqo,airgradient"
    ),
    grid_id: Optional[str] = Query(None, description="Only devices whose site is in this grid"),
    cohort_id: Optional[str] = Query(None, description="Only devices in this cohort"),
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=500),
    db: Session = Depends(get_db),
    ctx: OrgContext = Depends(org_member),
):
    """
    Devices of the caller's organisation (``?group=``) that run this firmware
    or have been told to install it, with where each one stands and whether it
    has reported since yesterday. ``meta.counts`` covers the devices that run
    or wait for it, whatever ``state`` the page is narrowed to.
    ``state=available`` lists the organisation's other devices instead, to
    choose ones to give this version through PATCH /devices/firmware.
    """
    try:
        firmware_uuid = uuid_pkg.UUID(firmware_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid firmware_id format. Must be UUID.")
    firmware = crud_firmware.get(db=db, id=firmware_uuid)
    if not firmware:
        raise HTTPException(status_code=404, detail="Firmware not found.")

    page = device_service.list_firmware_devices(
        db,
        firmware.firmware_version,
        owned_device_ids=owned_device_select(db, ctx),
        state=state,
        search=search,
        skip=skip,
        limit=limit,
        network=network,
        grid_id=grid_id,
        cohort_id=cohort_id,
    )
    return {
        "success": True,
        "message": "Firmware devices fetched successfully",
        "firmware": {
            "id": firmware.id,
            "firmware_version": firmware.firmware_version,
            "firmware_type": firmware.firmware_type,
            "description": firmware.description,
            "created_at": firmware.created_at,
        },
        "meta": {k: page[k] for k in ("total", "skip", "limit", "counts")},
        "devices": page["devices"],
    }

@router.patch("/{firmware_id}", response_model=FirmwareRead)
def update_firmware(
    firmware_id: str,
    firmware_update: FirmwareUpdate,
    db: Session = Depends(get_db)
):
    """
    Update firmware metadata.
    """
    try:
        firmware_uuid = uuid_pkg.UUID(firmware_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid firmware_id format. Must be UUID.")
    
    firmware = crud_firmware.get(db=db, id=firmware_uuid)
    if not firmware:
        raise HTTPException(status_code=404, detail="Firmware not found.")
    
    updated_firmware = crud_firmware.update(
        db=db,
        db_obj=firmware,
        obj_in=firmware_update
    )
    
    logger.info(f"Updated firmware {firmware_id}")
    return updated_firmware
