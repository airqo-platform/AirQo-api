"""Typed view of one network block in ``configuration.INTEGRATION_DETAILS``."""
from typing import Any, Dict, Mapping, Optional

from pydantic import BaseModel, ConfigDict, SecretStr, field_validator


class IntegrationConfig(BaseModel):
    """Settings of one network, with every field present and the credentials held as secrets."""

    model_config = ConfigDict(frozen=True)

    url: str = ""
    auth: Dict[str, SecretStr] = {}
    secret: Dict[str, SecretStr] = {}
    endpoints: Dict[str, str] = {}
    extras: Dict[str, Any] = {}

    @field_validator("url", mode="before")
    @classmethod
    def _unset_url_is_empty(cls, value: Any) -> str:
        return "" if value is None else str(value)

    @field_validator("auth", "secret", mode="before")
    @classmethod
    def _drop_unset_credentials(cls, value: Any) -> Dict[str, Any]:
        return {
            name: credential
            for name, credential in dict(value or {}).items()
            if credential is not None
        }

    def auth_plain(self) -> Dict[str, str]:
        """Return the ``auth`` values in clear text, for the request that needs them."""
        return {name: value.get_secret_value() for name, value in self.auth.items()}

    def secret_plain(self) -> Dict[str, str]:
        """Return the ``secret`` values in clear text, for the request that needs them."""
        return {name: value.get_secret_value() for name, value in self.secret.items()}

    @classmethod
    def from_mapping(cls, raw: Optional[Mapping[str, Any]]) -> "IntegrationConfig":
        """Build the settings from a raw network block and leave out the keys that the model does not hold."""
        raw = dict(raw or {})
        return cls(**{name: raw[name] for name in cls.model_fields if name in raw})
