from pydantic import BaseModel, ConfigDict


class RecordModel(BaseModel):
    """Base of the record models, which name the fields that the pipeline needs from a record."""

    # A provider adds fields without notice, so a record model accepts the fields that it leaves unnamed.
    model_config = ConfigDict(extra="allow")
