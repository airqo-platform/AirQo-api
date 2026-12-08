"""Network-specific HTTP authentication helpers.

Usage::

    from airqo_etl_utils.utils.auth.headers import AuthHeaderBuilder
    from airqo_etl_utils.constants import DeviceNetwork

    headers, params = AuthHeaderBuilder.build(
        network=DeviceNetwork.AIRQO,
        integration=integration_config,
        headers={},
        params=request_params,
    )
"""

import urllib3
from typing import Any, Dict, Iterable, Optional, Tuple, Union
from urllib.parse import quote, quote_plus

from airqo_etl_utils.config_models import IntegrationConfig
from airqo_etl_utils.constants import DeviceNetwork


def redact_secrets(text: str, secrets: Iterable[Any]) -> str:
    """Replace each secret value in ``text`` with ``***``, so that a logged error message holds no credential.

    The error message of a failed request holds the request address, and some providers take their secret in the address.
    """
    for secret in secrets:
        if not secret:
            continue
        for form in {str(secret), quote(str(secret), safe=""), quote_plus(str(secret))}:
            text = text.replace(form, "***")
    return text


class AuthHeaderBuilder:
    """Builds network-specific authentication headers and query parameters.

    Each supported network has its own authentication scheme.  Call
    :meth:`build` as the single entry-point; it dispatches to the correct
    private handler based on the ``network`` argument.

    Supported networks
    ------------------
    * ``DeviceNetwork.AIRQO``  — API-key/token auth injected into headers and
      query parameters from ``integration["auth"]`` / ``integration["secret"]``.
    * ``DeviceNetwork.TAHMO``  — HTTP Basic Auth derived from
      ``integration["auth"]["api_key"]`` and ``integration["secret"]["secret"]``.
    * ``DeviceNetwork.METONE`` (AirNow) — the builder merges
      ``integration["auth"]`` into the query parameters.
    * ``DeviceNetwork.AIRGRADIENT`` — the builder adds the URL-quoted
      ``integration["secret"]["token"]`` as the ``token`` query parameter.
    * ``DeviceNetwork.PURPLEAIR`` — the builder merges ``integration["auth"]``
      (``X-API-Key``) into the request headers.

    Integration config shape (expected keys per network)
    ------------------------------------------------------
    AirQo::

        {
            "auth":   {"Authorization": "..."},   # merged into headers
            "secret": {"token": "..."},            # appended as query param
        }

    TAHMO::

        {
            "auth":   {"api_key": "..."},
            "secret": {"secret": "..."},
        }

    Met One (AirNow)::

        {
            "auth":   {"API_KEY": "..."},
        }

    AirGradient::

        {
            "secret": {"token": "..."},
        }

    PurpleAir::

        {
            "auth":   {"X-API-Key": "..."},
        }
    """

    @staticmethod
    def build(
        network: DeviceNetwork,
        integration: Union[Dict[str, Any], IntegrationConfig],
        headers: Dict[str, Any],
        params: Optional[Dict[str, Any]] = None,
    ) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
        """Return ``(headers, params)`` updated with auth credentials for ``network``.

        AirGradient reads its token from ``"secret"``. For every other network,
        a config that carries no ``"auth"`` key, or a network that the builder
        does not support, gives ``(headers, params)`` back unchanged.

        Args:
            network (DeviceNetwork): The target network whose auth scheme to apply.
            integration (Union[Dict[str, Any], IntegrationConfig]): The block of
                the network from ``configuration.INTEGRATION_DETAILS``, as the
                raw dict or as its typed ``IntegrationConfig``.
            headers (Dict[str, Any]): Existing headers dict to update in-place.
                Pass an empty dict ``{}`` if no prior headers exist.
            params (Optional[Dict[str, Any]]): Existing query-parameter dict to
                update in-place.  Some networks (e.g. AirQo) append a token here.
                Pass ``None`` or omit when issuing requests without query params.

        Returns:
            Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
                ``(headers, params)`` — both potentially mutated with auth data.
                ``params`` may be ``None`` if the network's scheme does not use
                query-parameter auth (e.g. TAHMO uses headers-only Basic Auth).
        """
        if isinstance(integration, IntegrationConfig):
            integration = {
                "auth": integration.auth_plain(),
                "secret": integration.secret_plain(),
            }

        # AirGradient holds its token under "secret" and has no "auth" block.
        if network == DeviceNetwork.AIRGRADIENT:
            return AuthHeaderBuilder._apply_airgradient_auth(
                integration, headers, params or {}
            )

        if not integration.get("auth"):
            return headers, params

        if network == DeviceNetwork.AIRQO:
            return AuthHeaderBuilder._apply_airqo_auth(
                integration, headers, params or {}
            )
        if network == DeviceNetwork.TAHMO:
            return AuthHeaderBuilder._apply_tahmo_auth(integration, headers)
        if network == DeviceNetwork.METONE:
            return AuthHeaderBuilder._apply_query_param_auth(
                integration, headers, params or {}
            )
        if network == DeviceNetwork.PURPLEAIR:
            return AuthHeaderBuilder._apply_header_auth(integration, headers, params)

        return headers, params

    # ------------------------------------------------------------------
    # Private per-network handlers
    # ------------------------------------------------------------------

    @staticmethod
    def _apply_airqo_auth(
        integration: Dict[str, Any],
        headers: Dict[str, Any],
        params: Dict[str, Any],
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        """Apply AirQo authentication to ``headers`` and ``params``.

        Merges all key-value pairs from ``integration["auth"]`` into ``headers``
        (typically an ``Authorization`` bearer token), then appends the API
        token from ``integration["secret"]["token"]`` as a ``"token"`` query
        parameter when present.

        Args:
            integration (Dict[str, Any]): AirQo integration config.
            headers (Dict[str, Any]): Request headers to update.
            params (Dict[str, Any]): Query parameters to update.

        Returns:
            Tuple[Dict[str, Any], Dict[str, Any]]: Updated ``(headers, params)``.
        """
        headers.update(integration.get("auth", {}))
        token = integration.get("secret", {}).get("token")
        if token:
            params["token"] = token
        return headers, params

    @staticmethod
    def _apply_tahmo_auth(
        integration: Dict[str, Any],
        headers: Dict[str, Any],
    ) -> Tuple[Dict[str, Any], None]:
        """Apply TAHMO HTTP Basic Auth to ``headers``.

        Constructs a ``Basic`` ``Authorization`` header from
        ``integration["auth"]["api_key"]`` and ``integration["secret"]["secret"]``
        using :func:`urllib3.make_headers`.  If either credential is missing
        the headers are returned unchanged.

        Args:
            integration (Dict[str, Any]): TAHMO integration config.
            headers (Dict[str, Any]): Request headers to update.

        Returns:
            Tuple[Dict[str, Any], None]: Updated ``headers`` and ``None`` (TAHMO
            does not use query-parameter auth).
        """
        api_key = integration.get("auth", {}).get("api_key")
        secret = integration.get("secret", {}).get("secret")
        if api_key and secret:
            headers.update(urllib3.make_headers(basic_auth=f"{api_key}:{secret}"))
        return headers, None

    @staticmethod
    def _apply_query_param_auth(
        integration: Dict[str, Any],
        headers: Dict[str, Any],
        params: Dict[str, Any],
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        """Merge ``integration["auth"]`` into the query parameters, as AirNow expects its ``API_KEY``."""
        params.update(integration.get("auth", {}))
        return headers, params

    @staticmethod
    def _apply_header_auth(
        integration: Dict[str, Any],
        headers: Dict[str, Any],
        params: Optional[Dict[str, Any]],
    ) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
        """Merge ``integration["auth"]`` into the request headers, as PurpleAir expects its ``X-API-Key``."""
        headers.update(integration.get("auth", {}))
        return headers, params

    @staticmethod
    def _apply_airgradient_auth(
        integration: Dict[str, Any],
        headers: Dict[str, Any],
        params: Dict[str, Any],
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        """Add the URL-quoted AirGradient token from ``integration["secret"]`` as the ``token`` query parameter."""
        params["token"] = quote(integration.get("secret", {}).get("token"), safe="-")
        return headers, params
