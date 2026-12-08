import importlib
from typing import Any


class LazyAttr:
    """Stand in for one name of a module, and import the module at the first use of the name.

    A workflow file uses it for a class whose module loads heavy libraries, so that Airflow reads the file fast and a task loads the libraries when it runs.
    """

    def __init__(self, module_path: str, attr: str) -> None:
        self._module_path = module_path
        self._attr = attr

    def _resolve(self) -> Any:
        return getattr(importlib.import_module(self._module_path), self._attr)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._resolve(), name)

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        return self._resolve()(*args, **kwargs)

    def __repr__(self) -> str:
        return f"LazyAttr({self._module_path}.{self._attr})"
